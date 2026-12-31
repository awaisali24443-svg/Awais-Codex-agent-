// BUGFIX3 01 — CSRF/Origin/Content-Type (bug #19, cacheable authed JSON #31).
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";
import { csrfOriginOk, isJsonContentType } from "../src/server/http-helpers.js";

async function serve(env = { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }) {
  const app = createApp({ store: new Store(null), env });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`, close: () => app.server.close() };
}
const req = (method, headers) => ({ method, headers: { host: "studio.example", ...headers } });

test("csrfOriginOk: origin/referer/sec-fetch matrix", () => {
  assert.equal(csrfOriginOk(req("GET", { origin: "https://evil.example" })), true, "reads unaffected");
  assert.equal(csrfOriginOk(req("POST", {})), true, "headerless non-browser client allowed");
  assert.equal(csrfOriginOk(req("POST", { origin: "https://studio.example" })), true);
  assert.equal(csrfOriginOk(req("POST", { origin: "https://evil.example" })), false);
  assert.equal(csrfOriginOk(req("POST", { origin: "https://sub.studio.example" })), false, "same-site subdomain refused");
  assert.equal(csrfOriginOk(req("POST", { origin: "null" })), false, "opaque origin refused");
  assert.equal(csrfOriginOk(req("DELETE", { origin: "https://evil.example" })), false);
  assert.equal(csrfOriginOk(req("PATCH", { referer: "https://evil.example/x" })), false, "referer fallback");
  assert.equal(csrfOriginOk(req("POST", { referer: "https://studio.example/x" })), true);
  assert.equal(csrfOriginOk(req("POST", { "sec-fetch-site": "cross-site" })), false);
  assert.equal(csrfOriginOk(req("POST", { "sec-fetch-site": "same-site" })), false);
  assert.equal(csrfOriginOk(req("POST", { "sec-fetch-site": "same-origin", origin: "https://studio.example" })), true);
  // Behind a trusted proxy, forwarded host/proto define our origin.
  const proxied = req("POST", { origin: "https://app.example", "x-forwarded-host": "app.example", "x-forwarded-proto": "https" });
  assert.equal(csrfOriginOk(proxied, { BEAST_TRUST_PROXY: "1" }), true);
  assert.equal(csrfOriginOk(proxied, {}), false, "forwarded host ignored without trust-proxy");
  const downgraded = req("POST", { origin: "http://app.example", "x-forwarded-host": "app.example", "x-forwarded-proto": "https" });
  assert.equal(csrfOriginOk(downgraded, { BEAST_TRUST_PROXY: "1" }), false, "scheme downgrade refused");
});

test("isJsonContentType: only json media types", () => {
  assert.equal(isJsonContentType(req("POST", { "content-type": "application/json" })), true);
  assert.equal(isJsonContentType(req("POST", { "content-type": "application/json; charset=utf-8" })), true);
  assert.equal(isJsonContentType(req("POST", { "content-type": "application/vnd.x+json" })), true);
  assert.equal(isJsonContentType(req("POST", { "content-type": "text/plain" })), false);
  assert.equal(isJsonContentType(req("POST", { "content-type": "application/x-www-form-urlencoded" })), false);
  assert.equal(isJsonContentType(req("POST", {})), false);
});

test("cookie-auth mutations: cross-origin refused, same-origin/headerless work", async () => {
  const app = await serve();
  try {
    const login = await fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json", origin: app.base }, body: JSON.stringify({ key: "k" }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const post = (path, headers = {}, body = "{}") => fetch(app.base + path,
      { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body });

    const evil = await post("/api/run-next", { origin: "https://evil.example" });
    assert.equal(evil.status, 403); assert.equal((await evil.json()).code, "csrf_origin_mismatch");
    assert.equal((await post("/api/run-next", { origin: app.base })).status, 200, "same-origin ok");
    assert.equal((await post("/api/run-next")).status, 200, "no Origin (API client) ok");
    assert.equal((await post("/api/run-next", { "sec-fetch-site": "same-site" })).status, 403);
    assert.equal((await post("/api/settings/global-key/clear", { origin: "null" })).status, 403);
    const del = await fetch(app.base + "/api/artifacts/nope/records/nope",
      { method: "DELETE", headers: { cookie, origin: "https://evil.example" } });
    assert.equal(del.status, 403, "DELETE covered too");
    // Login/logout are mutations as well.
    const evilLogin = await fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" }, body: JSON.stringify({ key: "k" }) });
    assert.equal(evilLogin.status, 403, "login CSRF refused");
    assert.equal((await post("/api/auth/logout", { origin: "https://evil.example" })).status, 403, "logout CSRF refused");
    // Exemptions: WhatsApp webhook (HMAC) and public app-data records
    // (sandboxed opaque origin) must not die on the Origin check.
    const wa = await fetch(app.base + "/api/whatsapp/webhook", { method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" });
    assert.notEqual((await wa.json().catch(() => ({}))).code, "csrf_origin_mismatch");
    const pub = await fetch(app.base + "/api/app/0123456789abcdef/records/orders", { method: "POST",
      headers: { "content-type": "application/json", origin: "null" }, body: JSON.stringify({ data: { name: "x" } }) });
    assert.equal(pub.status, 404, "public submission reaches its handler (app not published)");
    // Cross-origin GET still works (reads are not CSRF surface here).
    const state = await fetch(app.base + "/api/state?light=1", { headers: { cookie, origin: "https://evil.example" } });
    assert.equal(state.status, 200);
  } finally { app.close(); }
});

test("body(): non-JSON content type with a body is 415, empty body still ok", async () => {
  const app = await serve();
  try {
    const H = { "x-access-key": "k" };
    const plain = await fetch(app.base + "/api/run-next", { method: "POST",
      headers: { ...H, "content-type": "text/plain" }, body: "{}" });
    assert.equal(plain.status, 415);
    const form = await fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" }, body: "key=k" });
    assert.equal(form.status, 415, "login body must be JSON too");
    const charset = await fetch(app.base + "/api/run-next", { method: "POST",
      headers: { ...H, "content-type": "application/json; charset=utf-8" }, body: "{}" });
    assert.equal(charset.status, 200);
    const empty = await fetch(app.base + "/api/auth/logout", { method: "POST" });
    assert.equal(empty.status, 200, "bodyless POST preserved");
  } finally { app.close(); }
});

test("authed JSON cache headers: private/no-store, catalogue never public, 304 too", async () => {
  const app = await serve();
  try {
    const H = { "x-access-key": "k" };
    const state = await fetch(app.base + "/api/state?light=1", { headers: H });
    assert.equal(state.status, 200);
    assert.equal(state.headers.get("cache-control"), "private, no-store");
    const etag = state.headers.get("etag"); assert.ok(etag);
    await state.text();
    const again = await fetch(app.base + "/api/state?light=1", { headers: { ...H, "if-none-match": etag } });
    assert.equal(again.status, 304);
    assert.equal(again.headers.get("cache-control"), "private, no-store", "304 not cacheable either");
    const cat = await fetch(app.base + "/api/catalogue", { headers: H });
    assert.equal(cat.status, 200);
    const cc = cat.headers.get("cache-control") || "";
    assert.ok(!/\bpublic\b/.test(cc), `catalogue not public: ${cc}`);
    assert.match(cc, /\bprivate\b/);
    await cat.text();
  } finally { app.close(); }
});
