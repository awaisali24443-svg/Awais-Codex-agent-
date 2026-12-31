// Golden boilerplate server: shared access key + per-tenant tokens,
// tenant record create/list with isolation, static placeholder page.
// What this is NOT (see README): no roles, no dashboard UI, no installable
// PWA (manifest only, no service worker/icons). Tenants/tokens/records
// persist to a JSON file (BOILERPLATE_DATA_FILE; default
// ./boilerplate-data.json when run as main, "off" = in-memory, lost on
// restart) — single instance only, multiple instances diverge. Tenant
// management can require a separate APP_ADMIN_KEY, creation is
// rate-limited per IP, and tokens can be rotated/revoked and tenants
// deleted. Billing is a labelled stub.
// Hardened: hash-compare auth (no length/prefix timing leak), hashed
// tenant tokens, failed-auth throttling keyed by IP+target with a
// progressive delay (correct credentials are never locked out, so a
// shared NAT/proxy IP cannot be used to DoS legitimate users), tenant /
// record-count / record-byte caps, paginated record listing, 1MB body
// cap, JSON validation, security headers (CSP, Permissions-Policy,
// COOP/CORP; HSTS only on requests that actually arrived over HTTPS),
// cache-control no-store. This listener is plain HTTP: access keys and
// tenant tokens are cleartext unless it sits behind a TLS-terminating
// proxy (TRUST_PROXY=1); in production non-loopback plain-HTTP API
// requests are refused unless ALLOW_PLAIN_HTTP=1. Self-contained on
// purpose (copied per client build) — no imports from the main app.
import { createServer } from "node:http";
import { timingSafeEqual, randomUUID, randomBytes, createHash } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
export const MAX_TENANTS = 100;
export const MAX_RECORDS_PER_TENANT = 1000;
// Count caps alone do not bound memory (100 tenants x 1000 records x
// 1MB bodies ~= 100GB), so records are also byte-capped: one record and
// one tenant's total stored records. Worst case for the whole instance
// is MAX_TENANTS * MAX_TENANT_BYTES (500MiB at the defaults).
export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_TENANT_BYTES = 5 * 1024 * 1024;
export const MAX_BODY = 1024 * 1024; // 1MB request-body cap
export const MAX_TENANT_CREATES_PER_HOUR = 10; // per IP, creation DoS cap
export const AUTH_FAIL_LIMIT = 10; // failures per window before 429s
export const AUTH_FAIL_WINDOW_MS = 300_000;
const AUTH_FAIL_AGGREGATE_LIMIT = 50; // per-target, across all IPs
const MAX_AUTH_BUCKETS = 10_000;
// Progressive delay applied to *failed* auth responses past the limit:
// 50ms doubling to a 1s cap. Successes are never delayed or blocked.
export const authFailDelayMs = (count) =>
  count <= AUTH_FAIL_LIMIT ? 0 : Math.min(1000, 50 * 2 ** (count - AUTH_FAIL_LIMIT - 1));
const hashEq = (given, required) => {
  const a = createHash("sha256").update(String(given || "")).digest();
  const b = createHash("sha256").update(String(required || "")).digest();
  return timingSafeEqual(a, b);
};
// Production detection, FAIL-CLOSED — mirrors src/config.js
// isProductionEnv/detectProductionEnv semantics. Duplicated (not
// imported) because this file is self-contained per client build:
// hosted-platform signal, NODE_ENV=production, or any unrecognised
// NODE_ENV (typo/staging) = production; development/test/unset = not.
// Keep the hosted-key list in sync with HOSTED_ENV_KEYS in config.js.
const HOSTED_ENV_KEYS = ["VERCEL","VERCEL_ENV","VERCEL_URL","RENDER",
  "RENDER_EXTERNAL_URL","RENDER_EXTERNAL_HOSTNAME","RENDER_SERVICE_ID",
  "RAILWAY_ENVIRONMENT","RAILWAY_ENVIRONMENT_NAME","RAILWAY_PROJECT_ID",
  "RAILWAY_SERVICE_ID","RAILWAY_PUBLIC_DOMAIN","FLY_APP_NAME",
  "HEROKU_APP_NAME","DYNO","NETLIFY","AWS_LAMBDA_FUNCTION_NAME",
  "K_SERVICE","DENO_DEPLOYMENT_ID"];
export const isProductionEnv = (env = process.env) => {
  const val = (k) => String(env?.[k] ?? "").trim();
  if (HOSTED_ENV_KEYS.some((k) => val(k) !== "" && val(k) !== "0" && val(k).toLowerCase() !== "false")) return true;
  const nodeEnv = val("NODE_ENV").toLowerCase();
  return nodeEnv !== "" && !["development", "test"].includes(nodeEnv);
};
const isLoopback = (addr) => {
  const a = String(addr || "").replace(/^::ffff:/, "");
  return a === "127.0.0.1" || a === "::1" || a === "localhost";
};
// A request counts as HTTPS only if the socket itself is encrypted or a
// trusted proxy says so. NODE_ENV=production alone proves nothing about
// the wire, so it no longer turns on HSTS (or counts as "secure").
export const isSecureRequest = (req, env = process.env) =>
  Boolean(req.socket?.encrypted)
  || (env.TRUST_PROXY === "1"
    && String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
const secHeaders = (req, env) => ({
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "permissions-policy": "microphone=(self), camera=(), geolocation=(), payment=()",
  "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
  ...(isSecureRequest(req, env) ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
});
// Loud, honest startup warnings: plain HTTP, weak/missing key, and the
// in-memory store. Returned (not just logged) so tests can assert them.
export function startupWarnings(env = process.env) {
  const w = ["listening on plain HTTP — APP_ACCESS_KEY and tenant tokens travel in cleartext unless this sits behind a TLS-terminating proxy (then set TRUST_PROXY=1 and firewall direct access to this port)"];
  if (!env.APP_ACCESS_KEY) w.push("APP_ACCESS_KEY is not set — every API request will 401; set a long random key, e.g. `openssl rand -hex 32`");
  else if (String(env.APP_ACCESS_KEY).length < 16) w.push("APP_ACCESS_KEY is shorter than 16 characters — use a long random key, e.g. `openssl rand -hex 32`");
  if (isProductionEnv(env) && env.ALLOW_PLAIN_HTTP !== "1")
    w.push("production environment detected: non-loopback plain-HTTP API requests will be refused (set ALLOW_PLAIN_HTTP=1 only if you accept cleartext keys, e.g. TLS is terminated on this same host)");
  if (!env.BOILERPLATE_DATA_FILE || env.BOILERPLATE_DATA_FILE === "off" || env.BOILERPLATE_DATA_FILE === "none")
    w.push("persistence is OFF (BOILERPLATE_DATA_FILE unset/off) — tenants/records/tokens are in-memory only and a restart loses them; set BOILERPLATE_DATA_FILE to a path on a persistent volume");
  if (!env.APP_ADMIN_KEY)
    w.push("APP_ADMIN_KEY is not set — anyone with the access key can create/delete tenants and rotate/revoke tokens; set a separate long random admin key");
  else if (String(env.APP_ADMIN_KEY).length < 16) w.push("APP_ADMIN_KEY is shorter than 16 characters — use a long random key, e.g. `openssl rand -hex 32`");
  return w;
}
export function createBoilerplateServer({ env = process.env, tenants = new Map(), limits = {}, dataFile } = {}) {
  const storeFile = dataFile === undefined ? (env.BOILERPLATE_DATA_FILE || null) : dataFile;
  const persistEnabled = Boolean(storeFile) && storeFile !== "off" && storeFile !== "none";
  if (persistEnabled && tenants.size === 0) {
    let raw = null;
    try { raw = readFileSync(storeFile, "utf8"); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    if (raw) {
      // Fail safe: a corrupt store stops startup, never silently starts
      // empty and overwrites the only copy of issued tenants/tokens.
      let parsed; try { parsed = JSON.parse(raw); } catch { parsed = null; }
      const ok = parsed && Array.isArray(parsed.tenants) && parsed.tenants.every(([id, t]) =>
        typeof id === "string" && t && typeof t === "object" && Array.isArray(t.records)
        && (typeof t.tokenHash === "string" || t.tokenHash === null));
      if (!ok) throw new Error(`boilerplate data file ${storeFile} is corrupt — refusing to start empty and overwrite it; fix or move it aside`);
      for (const [id, t] of parsed.tenants)
        tenants.set(id, { name: String(t.name || "tenant"), records: t.records, tokenHash: t.tokenHash });
    }
  }
  // Atomic replace (tmp + rename), 0600: the file holds token hashes.
  // False on failure so callers roll back instead of diverging from disk.
  const persist = () => {
    if (!persistEnabled) return true;
    try {
      mkdirSync(dirname(resolve(storeFile)), { recursive: true });
      writeFileSync(storeFile + ".tmp", JSON.stringify({ tenants: [...tenants] }), { mode: 0o600 });
      renameSync(storeFile + ".tmp", storeFile);
      return true;
    } catch (e) { console.error("boilerplate: persist failed:", e.message); return false; }
  };
  const maxTenants = limits.maxTenants ?? MAX_TENANTS;
  const maxRecords = limits.maxRecordsPerTenant ?? MAX_RECORDS_PER_TENANT;
  const maxRecordBytes = limits.maxRecordBytes ?? MAX_RECORD_BYTES;
  const maxTenantBytes = limits.maxTenantBytes ?? MAX_TENANT_BYTES;
  const failDelay = limits.authFailDelayMs ?? authFailDelayMs;
  const json = (req, res, code, o, extra = {}) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...secHeaders(req, env), ...extra });
    res.end(JSON.stringify(o));
  };
  // Failed-auth throttling, keyed by IP + target (the shared access key,
  // or one tenant id) plus a per-target aggregate across IPs. Credentials
  // are checked FIRST and a correct credential always succeeds: failures
  // only throttle further failures (429 + progressive delay). That keeps
  // guessing slow without letting an attacker on a shared NAT/proxy IP
  // lock legitimate users out, and guessing tenant A's token does not
  // throttle tenant B. A success does NOT clear the bucket (otherwise
  // interleaving one success resets the counter forever); buckets decay
  // when their window expires. x-forwarded-for is only read behind a
  // trusted proxy (TRUST_PROXY=1), last hop only — with TRUST_PROXY=1
  // this port must not be directly reachable or IPs are spoofable.
  const authFails = new Map();
  const clientIp = (req) => {
    const raw = env.TRUST_PROXY === "1" ? (req.headers["x-forwarded-for"] || req.socket?.remoteAddress) : req.socket?.remoteAddress;
    const hops = String(raw || "unknown").split(",").map((x) => x.trim()).filter(Boolean);
    return hops[hops.length - 1] || "unknown";
  };
  const bucketFor = (key, now) => {
    let rec = authFails.get(key);
    if (rec && now - rec.windowStart > AUTH_FAIL_WINDOW_MS) { authFails.delete(key); rec = undefined; }
    if (!rec) {
      if (authFails.size >= MAX_AUTH_BUCKETS) {
        // Evict expired buckets only — never a live one, or IP rotation
        // could flush an attacker's own throttle. If every bucket is
        // live, skip tracking this one; the per-target aggregate bucket
        // still counts the failure.
        for (const [k, v] of authFails) if (now - v.windowStart > AUTH_FAIL_WINDOW_MS) authFails.delete(k);
        if (authFails.size >= MAX_AUTH_BUCKETS) return null;
      }
      rec = { count: 0, windowStart: now };
      authFails.set(key, rec);
    }
    return rec;
  };
  // Record one failure against IP+target and the target aggregate;
  // returns {throttled, retryAfterSec, delayMs} for the failure reply.
  const noteFail = (req, target) => {
    const now = Date.now();
    const perIp = bucketFor(`${clientIp(req)}|${target}`, now);
    const aggregate = bucketFor(`*|${target}`, now);
    if (perIp) perIp.count++;
    if (aggregate) aggregate.count++;
    const over = (rec, limit) => rec && rec.count > limit;
    const throttled = over(perIp, AUTH_FAIL_LIMIT) || over(aggregate, AUTH_FAIL_AGGREGATE_LIMIT);
    const expiry = Math.max(perIp?.windowStart || 0, aggregate?.windowStart || 0) + AUTH_FAIL_WINDOW_MS;
    return {
      throttled,
      retryAfterSec: throttled ? Math.max(1, Math.ceil((expiry - now) / 1000)) : 0,
      delayMs: failDelay(perIp?.count || 0),
    };
  };
  const failReply = async (req, res, code, error, target) => {
    const { throttled, retryAfterSec, delayMs } = noteFail(req, target);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (throttled)
      return json(req, res, 429, { error: "too many failed auth attempts — slow down and retry later", retryAfterSec }, { "retry-after": String(retryAfterSec) });
    return json(req, res, code, { error });
  };
  const authed = (req) => Boolean(env.APP_ACCESS_KEY) && hashEq(req.headers["x-access-key"], env.APP_ACCESS_KEY);
  async function readJson(req, res) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > MAX_BODY) { json(req, res, 413, { error: "body too large (1MB cap)" }); return null; } chunks.push(c); }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text) return {};
    try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("object required"); return v; }
    catch { json(req, res, 400, { error: "invalid JSON body" }); return null; }
  }
  // Stored byte total for a tenant; computed once for injected/legacy
  // tenant objects that have no running total yet.
  const tenantBytes = (t) => {
    if (typeof t.bytes !== "number")
      t.bytes = t.records.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r) || ""), 0);
    return t.bytes;
  };
  // Tenant management needs the admin key when one is configured; the
  // shared access key alone must not create/delete tenants or rotate /
  // revoke tokens. Failures throttle like other bad auth.
  const adminGate = async (req, res) => {
    if (!env.APP_ADMIN_KEY || hashEq(req.headers["x-admin-key"], env.APP_ADMIN_KEY)) return true;
    await failReply(req, res, 403, "admin key required (x-admin-key) for tenant management", "admin-key");
    return false;
  };
  const createLimit = limits.tenantCreatesPerHour
    ?? (Number(env.BOILERPLATE_TENANT_CREATE_PER_HOUR) > 0
      ? Math.floor(Number(env.BOILERPLATE_TENANT_CREATE_PER_HOUR)) : MAX_TENANT_CREATES_PER_HOUR);
  const tenantCreates = new Map(); // ip -> [timestamps]
  // 0 = creation may proceed (recorded); else Retry-After seconds. Caps
  // how fast a leaked access/admin key can fill the tenant cap.
  const tenantCreateRetryAfter = (req) => {
    const now = Date.now(), ip = clientIp(req);
    const hits = (tenantCreates.get(ip) || []).filter((t) => now - t < 3_600_000);
    if (hits.length >= createLimit) { tenantCreates.set(ip, hits); return Math.max(1, Math.ceil((hits[0] + 3_600_000 - now) / 1000)); }
    hits.push(now); tenantCreates.set(ip, hits);
    if (tenantCreates.size > 1000) for (const k of tenantCreates.keys()) { if (k !== ip) { tenantCreates.delete(k); break; } }
    return 0;
  };
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (url.pathname === "/healthz") return json(req, res, 200, { ok: true });
      if (url.pathname === "/manifest.webmanifest") return json(req, res, 200, { name: "Client SaaS", display: "standalone", start_url: "/", background_color: "#0d0f12", theme_color: "#f5a623" });
      if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...secHeaders(req, env) }); return res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Client SaaS</title><link rel="manifest" href="/manifest.webmanifest"><body style="font-family:system-ui;background:#0d0f12;color:#f2f4f7;padding:20px"><h1>Client SaaS</h1><p>Golden boilerplate placeholder page — no dashboard yet. Client features are built as missions on top.</p></body></html>`); }
      // Cleartext-key enforcement: in production (or with REQUIRE_HTTPS=1)
      // refuse API calls that arrive over plain HTTP from off-host, where
      // the access key / tenant token would be sniffable. Loopback is
      // exempt (local dev, or a TLS proxy on the same host).
      const requireHttps = env.REQUIRE_HTTPS === "1" || (isProductionEnv(env) && env.ALLOW_PLAIN_HTTP !== "1");
      if (requireHttps && !isSecureRequest(req, env) && !isLoopback(clientIp(req)))
        return json(req, res, 403, { error: "HTTPS required — refusing API credentials over plain HTTP; deploy behind a TLS-terminating proxy (TRUST_PROXY=1) or set ALLOW_PLAIN_HTTP=1 to accept cleartext keys" });
      if (!authed(req)) return failReply(req, res, 401, "access key required", "access-key");
      const tenantId = req.headers["x-tenant-id"];
      // Per-tenant token (issued once at creation, stored hashed): the
      // shared access key alone must NOT let a caller pick any tenant.
      // Hash-compare both sides; a bad token counts toward throttling
      // for that tenant only.
      const tenantOk = () => { const t = tenants.get(tenantId); if (!t?.tokenHash) return false;
        const h = createHash("sha256").update(String(req.headers["x-tenant-token"] || "")).digest();
        const want = Buffer.from(t.tokenHash, "hex"); return h.length === want.length && timingSafeEqual(h, want); };
      const tenantGate = async () => {
        if (tenantId && tenantOk()) return true;
        await failReply(req, res, 403, "unknown tenant or bad tenant token", `tenant:${tenantId || "none"}`);
        return false;
      };
      if (url.pathname === "/api/billing/status") return json(req, res, 200, { configured: false, note: "billing stub — configure a real provider, never fake payments" });
      if (url.pathname === "/api/records" && req.method === "GET") {
        if (!(await tenantGate())) return;
        const all = tenants.get(tenantId).records;
        const clamp = (v, dflt, max) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : dflt; };
        const limit = clamp(url.searchParams.get("limit"), 100, maxRecords);
        const offset = clamp(url.searchParams.get("offset"), 0, Number.MAX_SAFE_INTEGER);
        return json(req, res, 200, { records: all.slice(offset, offset + limit), total: all.length, limit, offset });
      }
      if (url.pathname === "/api/records" && req.method === "POST") {
        if (!(await tenantGate())) return;
        const body = await readJson(req, res); if (body === null) return;
        const t = tenants.get(tenantId);
        if (t.records.length >= maxRecords)
          return json(req, res, 429, { error: `record cap reached (${maxRecords} per tenant) — archive/delete before adding more` });
        const { id: _x, tenantId: _y, ...safe } = body; const record = { ...safe, id: randomUUID(), tenantId, createdAt: new Date().toISOString() };
        const recordBytes = Buffer.byteLength(JSON.stringify(record));
        if (recordBytes > maxRecordBytes)
          return json(req, res, 413, { error: `record too large (${recordBytes} bytes; ${maxRecordBytes}-byte per-record cap)` });
        if (tenantBytes(t) + recordBytes > maxTenantBytes)
          return json(req, res, 429, { error: `tenant byte cap reached (${maxTenantBytes} bytes of stored records per tenant) — archive/delete before adding more` });
        t.records.push(record); t.bytes += recordBytes;
        if (!persist()) { t.records.pop(); t.bytes -= recordBytes; return json(req, res, 500, { error: "could not persist record — not saved" }); }
        return json(req, res, 201, { record });
      }
      if (url.pathname === "/api/tenants" && req.method === "POST") {
        if (!(await adminGate(req, res))) return;
        const body = await readJson(req, res); if (body === null) return;
        const retryAfterSec = tenantCreateRetryAfter(req);
        if (retryAfterSec) return json(req, res, 429, { error: `tenant creation rate limit (${createLimit}/hour per IP)`, retryAfterSec }, { "retry-after": String(retryAfterSec) });
        if (tenants.size >= maxTenants)
          return json(req, res, 429, { error: `tenant cap reached (${maxTenants}) — delete a tenant (DELETE /api/tenants/:id) to free a slot` });
        const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "tenant";
        const id = randomUUID(); const token = randomBytes(24).toString("hex");
        tenants.set(id, { name, records: [], bytes: 0, tokenHash: createHash("sha256").update(token).digest("hex") });
        if (!persist()) { tenants.delete(id); return json(req, res, 500, { error: "could not persist tenant — not created" }); }
        return json(req, res, 201, { tenantId: id, name, tenantToken: token, note: "save this token now; only its hash is stored" });
      }
      // Admin-only token lifecycle + tenant deletion (frees cap slots,
      // kills a leaked token). Rotate also re-issues after a revoke.
      const tm = url.pathname.match(/^\/api\/tenants\/([^/]+)(\/(?:rotate|revoke)-token)?$/);
      if (tm && ((req.method === "DELETE" && !tm[2]) || (req.method === "POST" && tm[2]))) {
        if (!(await adminGate(req, res))) return;
        const t = tenants.get(tm[1]);
        if (!t) return json(req, res, 404, { error: "unknown tenant" });
        if (req.method === "DELETE") {
          tenants.delete(tm[1]);
          if (!persist()) { tenants.set(tm[1], t); return json(req, res, 500, { error: "could not persist deletion — tenant kept" }); }
          return json(req, res, 200, { deleted: true, tenantId: tm[1] });
        }
        const oldHash = t.tokenHash;
        if (tm[2] === "/revoke-token") {
          t.tokenHash = null;
          if (!persist()) { t.tokenHash = oldHash; return json(req, res, 500, { error: "could not persist revocation — token still valid" }); }
          return json(req, res, 200, { revoked: true, tenantId: tm[1], note: "records kept; rotate-token re-issues a token" });
        }
        const token = randomBytes(24).toString("hex");
        t.tokenHash = createHash("sha256").update(token).digest("hex");
        if (!persist()) { t.tokenHash = oldHash; return json(req, res, 500, { error: "could not persist rotation — old token still valid" }); }
        return json(req, res, 200, { tenantId: tm[1], tenantToken: token, note: "save this token now; the previous token no longer works" });
      }
      return json(req, res, 404, { error: "not found" });
    } catch { if (!res.headersSent) return json(req, res, 500, { error: "internal error" }); res.destroy(); }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 4180);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error(`invalid PORT: ${process.env.PORT}`); process.exit(1); }
  // Persist by default when actually deployed; BOILERPLATE_DATA_FILE=off
  // opts into ephemeral in-memory (tenants/tokens lost on restart).
  const dataFile = process.env.BOILERPLATE_DATA_FILE
    ?? fileURLToPath(new URL("./boilerplate-data.json", import.meta.url));
  for (const w of startupWarnings({ ...process.env, BOILERPLATE_DATA_FILE: dataFile })) console.warn(`warning: ${w}`);
  createBoilerplateServer({ dataFile }).listen(port, () => console.log(`client-saas boilerplate up on port ${port} (persistence: ${dataFile === "off" || dataFile === "none" ? "OFF, in-memory" : dataFile})`));
}
