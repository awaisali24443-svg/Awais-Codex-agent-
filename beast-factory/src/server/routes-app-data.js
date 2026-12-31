// Phase 12 app-data API. Public half runs BEFORE the auth gate but
// only answers while the app is explicitly published live (same rule
// as /app serving): POST a form record / GET sanitized recent records,
// scoped by the publish key in the URL. Owner half runs AFTER the
// gate: full list, status, delete for the Studio dashboard.
import { publishedArtifact, rootArtifact } from "../../modules/factories/deploy/publish.js";
import { lineageKey } from "../../modules/preview-deploy/backend.js";
import { createRecord, listRecords, collectionCounts, deleteRecord, setRecordStatus } from "../../modules/app-data/backend.js";
import { createRateLimiter } from "../../modules/security/backend.js";
import { httpStatusForError } from "./http-helpers.js";

const postLimit = createRateLimiter({ capacity: 10 }); // /min per IP+app
const getLimit = createRateLimiter({ capacity: 60 });
const PUB = /^\/api\/app\/([a-f0-9]{16})\/records\/([a-z][a-z0-9-]{1,30})$/;
const OWNER = /^\/api\/artifacts\/([\w-]+)\/records(?:\/([\w-]+))?$/;

export async function handleAppDataPublic(ctx, req, res, url, path) {
  const m = path.match(PUB);
  if (!m || !["GET", "POST"].includes(req.method)) return;
  const { store, json, body, clientIp, storageUnavailableBody, refreshStore } = ctx;
  const verdict = (req.method === "POST" ? postLimit : getLimit).take(`${clientIp(req)}:${m[1]}`);
  if (!verdict.ok) return json(res, 429, { error: "too many submissions — wait a minute and try again", retryAfterSec: verdict.retryAfterSec }, { "retry-after": String(verdict.retryAfterSec) });
  try { await refreshStore(); } catch (e) { return json(res, 503, storageUnavailableBody(e)); }
  if (!publishedArtifact(store, m[1])) return json(res, 404, { error: "app is not published" });
  try {
    if (req.method === "GET")
      return json(res, 200, { ok: true, collection: m[2], records: listRecords(store, m[1], m[2], { publicView: true }) });
    if (Number(req.headers["content-length"] || 0) > 16384) return json(res, 413, { error: "submission too large" });
    const { record, deduplicated } = createRecord(store, m[1], m[2], await body(req));
    return json(res, 201, { ok: true, id: record?.id || null, deduplicated: Boolean(deduplicated) });
  } catch (e) { return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) }); }
}

export async function handleAppDataOwner(ctx, req, res, url, path) {
  const m = path.match(OWNER);
  if (!m) return;
  const { store, json, body } = ctx;
  const a = store.get("artifacts", m[1]);
  if (!a) return json(res, 404, { error: "artifact not found" });
  // Records scope to the lineage root key, same key the public page uses.
  const key = lineageKey(rootArtifact(store, a));
  if (!m[2] && req.method === "GET")
    return json(res, 200, { ok: true, publishKey: key, counts: collectionCounts(store, key),
      records: listRecords(store, key, url.searchParams.get("collection") || null, { limit: 200 }) });
  if (m[2] && req.method === "DELETE")
    return deleteRecord(store, key, m[2]) ? json(res, 200, { ok: true, deleted: m[2] }) : json(res, 404, { error: "record not found" });
  if (m[2] && req.method === "PATCH") {
    try {
      const r = setRecordStatus(store, key, m[2], (await body(req)).status);
      return r ? json(res, 200, { ok: true, record: { id: r.id, status: r.status } }) : json(res, 404, { error: "record not found" });
    } catch (e) { return json(res, httpStatusForError(e), { error: e.message }); }
  }
  return json(res, 404, { error: "not found" });
}
