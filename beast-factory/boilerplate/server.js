// Golden boilerplate server: auth, multi-tenant isolation, admin, PWA shell.
// Hardened (Helium AI Studio review 2026-12-26): timing-safe auth with
// byte-length check, 1MB body cap, JSON validation, security headers,
// tenant records create/read with isolation. Billing stays honestly stubbed.
import { createServer } from "node:http";
import { timingSafeEqual, randomUUID, randomBytes, createHash } from "node:crypto";
const tenants = new Map(); // tenantId -> {name, records:[]}
const SEC = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" };
const json = (res, code, o) => { res.writeHead(code, { "content-type": "application/json", ...SEC }); res.end(JSON.stringify(o)); };
const authed = (req) => {
  const required = process.env.APP_ACCESS_KEY;
  if (!required) return false;
  const a = Buffer.from(String(req.headers["x-access-key"] || "")), b = Buffer.from(String(required));
  return a.length === b.length && timingSafeEqual(a, b); // byte length: timingSafeEqual throws on mismatch
};
const MAX_BODY = 1024 * 1024; // 1MB cap
async function readJson(req, res) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > MAX_BODY) { json(res, 413, { error: "body too large (1MB cap)" }); return null; } chunks.push(c); }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("object required"); return v; }
  catch { json(res, 400, { error: "invalid JSON body" }); return null; }
}
export function createBoilerplateServer() {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (url.pathname === "/healthz") return json(res, 200, { ok: true });
      if (url.pathname === "/manifest.webmanifest") return json(res, 200, { name: "Client SaaS", display: "standalone", start_url: "/", background_color: "#0d0f12", theme_color: "#f5a623" });
      if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html", ...SEC }); return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Client SaaS</title><link rel="manifest" href="/manifest.webmanifest"><body style="font-family:system-ui;background:#0d0f12;color:#f2f4f7;padding:20px"><h1>Client SaaS</h1><p>Golden boilerplate dashboard shell. Client features are built as missions on top.</p></body>`); }
      if (!authed(req)) return json(res, 401, { error: "access key required" });
      const tenantId = req.headers["x-tenant-id"];
      // Per-tenant token (issued once at creation, stored hashed): the
      // shared access key alone must NOT let a caller pick any tenant.
      const tenantOk = () => { const t = tenants.get(tenantId); if (!t?.tokenHash) return false;
        const h = createHash("sha256").update(String(req.headers["x-tenant-token"] || "")).digest();
        const want = Buffer.from(t.tokenHash, "hex"); return h.length === want.length && timingSafeEqual(h, want); };
      if (url.pathname === "/api/billing/status") return json(res, 200, { configured: false, note: "billing stub — configure a real provider, never fake payments" });
      if (url.pathname === "/api/records" && req.method === "GET") {
        if (!tenantId || !tenantOk()) return json(res, 403, { error: "unknown tenant or bad tenant token" });
        return json(res, 200, { records: tenants.get(tenantId).records });
      }
      if (url.pathname === "/api/records" && req.method === "POST") {
        if (!tenantId || !tenantOk()) return json(res, 403, { error: "unknown tenant or bad tenant token" });
        const body = await readJson(req, res); if (body === null) return;
        const { id: _x, tenantId: _y, ...safe } = body; const record = { ...safe, id: randomUUID(), tenantId, createdAt: new Date().toISOString() };
        tenants.get(tenantId).records.push(record);
        return json(res, 201, { record });
      }
      if (url.pathname === "/api/tenants" && req.method === "POST") {
        const body = await readJson(req, res); if (body === null) return;
        const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "tenant";
        const id = randomUUID(); const token = randomBytes(24).toString("hex");
        tenants.set(id, { name, records: [], tokenHash: createHash("sha256").update(token).digest("hex") });
        return json(res, 201, { tenantId: id, name, tenantToken: token, note: "save this token now; only its hash is stored" });
      }
      return json(res, 404, { error: "not found" });
    } catch { return json(res, 500, { error: "internal error" }); }
  });
}
if (import.meta.url === `file://${process.argv[1]}`)
  createBoilerplateServer().listen(Number(process.env.PORT || 4180), () => console.log("client-saas boilerplate up"));
