// Phase 12 app-data API. Public half runs BEFORE the auth gate but
// only answers while the app is explicitly published live (same rule
// as /app serving): POST a form record / GET sanitized recent records,
// scoped by the publish key in the URL. Owner half runs AFTER the
// gate: full list, status, delete for the Studio dashboard.
//
// Bugfix3-09 (M6/M7/L7):
// - Public refresh is single-flight coalesced, and public GETs reuse a
//   refresh younger than 1s, so an unauthenticated flood cannot force
//   a full Postgres refresh per hit (POSTs always refresh — publish
//   state and dedupe must be current — but concurrent POSTs share one).
// - The 16KB submission cap is enforced on the ACTUAL parsed body,
//   not just the content-length header (chunked bodies bypassed it;
//   body()'s global cap is 4.5MB).
// - Public GET records get a second sensitive-field denylist on top
//   of the module's sanitizePublic, a smaller page (50), and
//   `private, no-store` so form records are never shared-cached.
//   (Public GET itself is a designed feature — generated order/
//   appointment list pages read it — so it is hardened, not removed.)
// - Method mismatches answer 405 + Allow instead of falling through
//   to a misleading 404; unexpected errors return a generic message
//   instead of raw e.message to unauthenticated callers.
import { publishedArtifact, rootArtifact } from "../../modules/factories/deploy/publish.js";
import { lineageKey } from "../../modules/preview-deploy/backend.js";
import { createRecord, listRecords, collectionCounts, deleteRecord, setRecordStatus } from "../../modules/app-data/backend.js";
import { createRateLimiter } from "../../modules/security/backend.js";
import { httpStatusForError } from "./http-helpers.js";

const postLimit = createRateLimiter({ capacity: 10 }); // /min per IP+app
const getLimit = createRateLimiter({ capacity: 60 });
const PUB = /^\/api\/app\/([a-f0-9]{16})\/records\/([a-z][a-z0-9-]{1,30})$/;
const OWNER = /^\/api\/artifacts\/([\w-]+)\/records(?:\/([\w-]+))?$/;
const NO_STORE = { "cache-control": "private, no-store" };
const MAX_SUBMISSION_BYTES = 16384;
const PUBLIC_GET_LIMIT = 50;
const REFRESH_TTL_MS = 1000;
// Second denylist layer for public records (module strips phone/email/
// address/token/cnic/nic; these are the other fields a form might
// collect that a public list page must never echo back).
const EXTRA_PRIVATE_RE = /dob|birth|card|cvv|cvc|iban|account|salary|income|gps|latitude|longitude|location|passport|licen[cs]e|pin\b|otp/i;

const publicRecord = (r) => ({
  ...r,
  data: Object.fromEntries(Object.entries(r?.data || {})
    .filter(([k]) => !EXTRA_PRIVATE_RE.test(k))),
});

// Per-store refresh coalescing (WeakMap so test apps don't share state).
const refreshState = new WeakMap();
async function refreshCoalesced(store, refreshStore, { ttlMs = 0 } = {}) {
  let s = refreshState.get(store);
  if (!s) { s = { inFlight: null, lastAt: 0 }; refreshState.set(store, s); }
  if (s.inFlight) return s.inFlight;
  if (ttlMs > 0 && Date.now() - s.lastAt < ttlMs) return;
  s.inFlight = (async () => { await refreshStore(); s.lastAt = Date.now(); })()
    .finally(() => { s.inFlight = null; });
  return s.inFlight;
}

// Visitor-safe errors only: deliberate 4xx messages pass, anything
// else is generic (raw e.message can carry storage/internal detail).
function safeError(e) {
  const status = httpStatusForError(e);
  if (status >= 400 && status < 500)
    return { status, body: { error: e.message, ...(e.code ? { code: e.code } : {}) } };
  return { status: status >= 500 ? status : 500, body: { error: "internal error" } };
}

export async function handleAppDataPublic(ctx, req, res, url, path) {
  const m = path.match(PUB);
  if (!m) return;
  const { store, json, body, clientIp, storageUnavailableBody, refreshStore } = ctx;
  if (!["GET", "POST"].includes(req.method))
    return json(res, 405, { error: "method not allowed" }, { ...NO_STORE, allow: "GET, POST" });
  const verdict = (req.method === "POST" ? postLimit : getLimit).take(`${clientIp(req)}:${m[1]}`);
  if (!verdict.ok) return json(res, 429, { error: "too many submissions — wait a minute and try again", retryAfterSec: verdict.retryAfterSec }, { ...NO_STORE, "retry-after": String(verdict.retryAfterSec) });
  try {
    await refreshCoalesced(store, refreshStore, { ttlMs: req.method === "GET" ? REFRESH_TTL_MS : 0 });
  } catch (e) { return json(res, 503, storageUnavailableBody(e), NO_STORE); }
  if (!publishedArtifact(store, m[1])) return json(res, 404, { error: "app is not published" }, NO_STORE);
  try {
    if (req.method === "GET")
      return json(res, 200, { ok: true, collection: m[2],
        records: listRecords(store, m[1], m[2], { publicView: true, limit: PUBLIC_GET_LIMIT }).map(publicRecord) }, NO_STORE);
    // Generated pages always send JSON; anything else is not a form
    // submission (also blocks text/plain cross-site form posts).
    const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (ctype && ctype !== "application/json")
      return json(res, 415, { error: "submission must be application/json" }, NO_STORE);
    if (Number(req.headers["content-length"] || 0) > MAX_SUBMISSION_BYTES)
      return json(res, 413, { error: "submission too large" }, NO_STORE);
    const parsed = await body(req);
    // Actual-bytes cap: chunked/lying content-length cannot bypass it.
    if (Buffer.byteLength(JSON.stringify(parsed)) > MAX_SUBMISSION_BYTES)
      return json(res, 413, { error: "submission too large" }, NO_STORE);
    const { record, deduplicated } = createRecord(store, m[1], m[2], parsed);
    return json(res, 201, { ok: true, id: record?.id || null, deduplicated: Boolean(deduplicated) }, NO_STORE);
  } catch (e) { const s = safeError(e); return json(res, s.status, s.body, NO_STORE); }
}

export async function handleAppDataOwner(ctx, req, res, url, path) {
  const m = path.match(OWNER);
  if (!m) return;
  const { store, json, body } = ctx;
  const allow = m[2] ? "PATCH, DELETE" : "GET";
  const methodOk = m[2] ? ["PATCH", "DELETE"].includes(req.method) : req.method === "GET";
  if (!methodOk)
    return json(res, 405, { error: "method not allowed" }, { ...NO_STORE, allow });
  const a = store.get("artifacts", m[1]);
  if (!a) return json(res, 404, { error: "artifact not found" }, NO_STORE);
  // Records scope to the lineage root key, same key the public page uses.
  const key = lineageKey(rootArtifact(store, a));
  if (!m[2] && req.method === "GET") {
    const rawLimit = Math.floor(Number(url.searchParams.get("limit")));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 200;
    return json(res, 200, { ok: true, publishKey: key, counts: collectionCounts(store, key),
      records: listRecords(store, key, url.searchParams.get("collection") || null, { limit }) }, NO_STORE);
  }
  if (m[2] && req.method === "DELETE")
    return deleteRecord(store, key, m[2])
      ? json(res, 200, { ok: true, deleted: m[2] }, NO_STORE)
      : json(res, 404, { error: "record not found" }, NO_STORE);
  if (m[2] && req.method === "PATCH") {
    try {
      const r = setRecordStatus(store, key, m[2], (await body(req)).status);
      return r ? json(res, 200, { ok: true, record: { id: r.id, status: r.status } }, NO_STORE)
        : json(res, 404, { error: "record not found" }, NO_STORE);
    } catch (e) { const s = safeError(e); return json(res, s.status, s.body, NO_STORE); }
  }
  return json(res, 405, { error: "method not allowed" }, { ...NO_STORE, allow });
}
