// Golden boilerplate server: auth, multi-tenant isolation, admin, PWA shell.
import { createServer } from "node:http";
import { timingSafeEqual, randomUUID } from "node:crypto";
const tenants = new Map(); // tenantId -> {name, records:[]}
const json = (res, code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
const authed = (req) => {
  const required = process.env.APP_ACCESS_KEY;
  if (!required) return false;
  const given = req.headers["x-access-key"] || "";
  return given.length === required.length && timingSafeEqual(Buffer.from(given), Buffer.from(required));
};
createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/healthz") return json(res, 200, { ok: true });
  if (url.pathname === "/manifest.webmanifest") return json(res, 200, { name: "Client SaaS", display: "standalone", start_url: "/", background_color: "#0d0f12", theme_color: "#f5a623" });
  if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Client SaaS</title><link rel="manifest" href="/manifest.webmanifest"><body style="font-family:system-ui;background:#0d0f12;color:#f2f4f7;padding:20px"><h1>Client SaaS</h1><p>Golden boilerplate dashboard shell. Client features are built as missions on top.</p></body>`); }
  if (!authed(req)) return json(res, 401, { error: "access key required" });
  const tenantId = req.headers["x-tenant-id"];
  if (url.pathname === "/api/billing/status") return json(res, 200, { configured: false, note: "billing stub — configure a real provider, never fake payments" });
  if (url.pathname === "/api/records" && req.method === "GET") {
    if (!tenantId || !tenants.has(tenantId)) return json(res, 403, { error: "unknown tenant" });
    return json(res, 200, { records: tenants.get(tenantId).records });
  }
  if (url.pathname === "/api/tenants" && req.method === "POST") {
    let b = ""; for await (const c of req) b += c;
    const { name } = JSON.parse(b || "{}");
    const id = randomUUID(); tenants.set(id, { name: name || "tenant", records: [] });
    return json(res, 201, { tenantId: id });
  }
  return json(res, 404, { error: "not found" });
}).listen(Number(process.env.PORT || 4180), () => console.log("client-saas boilerplate up"));
