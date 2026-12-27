// Golden boilerplate server: auth, multi-tenant isolation, admin, PWA shell.
// Hardened (Helium AI Studio review 2026-12-26 + hardening cycle 2
// 2026-12-27): hash-compare auth (no length/prefix timing leak), failed-
// auth lockout (10 fails/5min -> 5min lock, access key AND tenant token),
// tenant/record caps, 1MB body cap, JSON validation, security headers
// (CSP, Permissions-Policy, COOP/CORP, HSTS on https/prod), cache-control
// no-store, tenant records create/read with isolation. Self-contained on
// purpose (copied per client build) — no imports from the main app.
// Billing stays honestly stubbed; tenants in-memory (persist per client).
import { createServer } from "node:http";
import { timingSafeEqual, randomUUID, randomBytes, createHash } from "node:crypto";
export const MAX_TENANTS = 100;
export const MAX_RECORDS_PER_TENANT = 1000;
const hashEq = (given, required) => {
  const a = createHash("sha256").update(String(given || "")).digest();
  const b = createHash("sha256").update(String(required || "")).digest();
  return timingSafeEqual(a, b);
};
const secHeaders = (req, env) => {
  const trustProxy = env.TRUST_PROXY === "1";
  const https = env.NODE_ENV === "production"
    || (trustProxy && String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
  return { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
    "permissions-policy": "microphone=(self), camera=(), geolocation=(), payment=()",
    "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
    ...(https ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" };
};
const MAX_BODY = 1024 * 1024; // 1MB cap
export function createBoilerplateServer({ env = process.env, tenants = new Map() } = {}) {
  const json = (req, res, code, o, extra = {}) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...secHeaders(req, env), ...extra });
    res.end(JSON.stringify(o));
  };
  // Per-IP failed-auth lockout, mirroring the main app: x-forwarded-for
  // only behind a trusted proxy (TRUST_PROXY=1), last hop only.
  const authFails = new Map();
  const clientIp = (req) => {
    const raw = env.TRUST_PROXY === "1" ? (req.headers["x-forwarded-for"] || req.socket?.remoteAddress) : req.socket?.remoteAddress;
    const hops = String(raw || "unknown").split(",").map((x) => x.trim()).filter(Boolean);
    return hops[hops.length - 1] || "unknown";
  };
  const locked = (req) => (authFails.get(clientIp(req))?.lockedUntil || 0) > Date.now();
  const noteFail = (req) => {
    const ip = clientIp(req), now = Date.now();
    const rec = authFails.get(ip) || { count: 0, windowStart: now, lockedUntil: 0 };
    if (now - rec.windowStart > 300_000) { rec.count = 0; rec.windowStart = now; }
    if (++rec.count >= 10) rec.lockedUntil = now + 300_000;
    authFails.set(ip, rec);
    if (authFails.size > 1000) authFails.delete(authFails.keys().next().value);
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
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (url.pathname === "/healthz") return json(req, res, 200, { ok: true });
      if (url.pathname === "/manifest.webmanifest") return json(req, res, 200, { name: "Client SaaS", display: "standalone", start_url: "/", background_color: "#0d0f12", theme_color: "#f5a623" });
      if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store", ...secHeaders(req, env) }); return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Client SaaS</title><link rel="manifest" href="/manifest.webmanifest"><body style="font-family:system-ui;background:#0d0f12;color:#f2f4f7;padding:20px"><h1>Client SaaS</h1><p>Golden boilerplate dashboard shell. Client features are built as missions on top.</p></body>`); }
      if (locked(req)) return json(req, res, 429, { error: "too many failed auth attempts — locked for 5 minutes", retryAfterSec: 300 }, { "retry-after": "300" });
      if (!authed(req)) { noteFail(req); return json(req, res, 401, { error: "access key required" }); }
      const tenantId = req.headers["x-tenant-id"];
      // Per-tenant token (issued once at creation, stored hashed): the
      // shared access key alone must NOT let a caller pick any tenant.
      // Hash-compare both sides; a bad token counts toward the lockout.
      const tenantOk = () => { const t = tenants.get(tenantId); if (!t?.tokenHash) return false;
        const h = createHash("sha256").update(String(req.headers["x-tenant-token"] || "")).digest();
        const want = Buffer.from(t.tokenHash, "hex"); return h.length === want.length && timingSafeEqual(h, want); };
      const tenantGate = () => {
        if (tenantId && tenantOk()) { authFails.delete(clientIp(req)); return true; }
        noteFail(req);
        json(req, res, locked(req) ? 429 : 403, { error: locked(req) ? "too many failed auth attempts — locked for 5 minutes" : "unknown tenant or bad tenant token" });
        return false;
      };
      if (url.pathname === "/api/billing/status") return json(req, res, 200, { configured: false, note: "billing stub — configure a real provider, never fake payments" });
      if (url.pathname === "/api/records" && req.method === "GET") {
        if (!tenantGate()) return;
        return json(req, res, 200, { records: tenants.get(tenantId).records });
      }
      if (url.pathname === "/api/records" && req.method === "POST") {
        if (!tenantGate()) return;
        const body = await readJson(req, res); if (body === null) return;
        const t = tenants.get(tenantId);
        if (t.records.length >= MAX_RECORDS_PER_TENANT)
          return json(req, res, 429, { error: `record cap reached (${MAX_RECORDS_PER_TENANT} per tenant) — archive/delete before adding more` });
        const { id: _x, tenantId: _y, ...safe } = body; const record = { ...safe, id: randomUUID(), tenantId, createdAt: new Date().toISOString() };
        t.records.push(record);
        return json(req, res, 201, { record });
      }
      if (url.pathname === "/api/tenants" && req.method === "POST") {
        const body = await readJson(req, res); if (body === null) return;
        if (tenants.size >= MAX_TENANTS)
          return json(req, res, 429, { error: `tenant cap reached (${MAX_TENANTS}) — this boilerplate instance is full` });
        const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "tenant";
        const id = randomUUID(); const token = randomBytes(24).toString("hex");
        tenants.set(id, { name, records: [], tokenHash: createHash("sha256").update(token).digest("hex") });
        return json(req, res, 201, { tenantId: id, name, tenantToken: token, note: "save this token now; only its hash is stored" });
      }
      return json(req, res, 404, { error: "not found" });
    } catch { return json(req, res, 500, { error: "internal error" }); }
  });
}
if (import.meta.url === `file://${process.argv[1]}`)
  createBoilerplateServer().listen(Number(process.env.PORT || 4180), () => console.log("client-saas boilerplate up"));
