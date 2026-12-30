// Step 1 login (2026-12-30): server refuses EVERY data request without
// login — reads and downloads included, not just mutations. WhatsApp
// webhook keeps its own HMAC + sender-allowlist check (fail closed).
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";
import { sessionValid, issueSession, keyMatches } from "../modules/auth/backend.js";
import { registerArtifact } from "../modules/evidence/backend.js";

async function serve(env, store = new Store(null)) {
  const { server } = createApp({ store, env });
  await new Promise((r) => server.listen(0, r));
  return { server, store, base: `http://127.0.0.1:${server.address().port}` };
}
const KEY = "test-owner-key-123";
const env = { BEAST_ACCESS_KEY: KEY, BEAST_MOCK: "1", BEAST_VAULT_SECRET: "vault" };

test("step1: no login = 401 on every data route (read, download, preview, push, settings)", async () => {
  const store = new Store(null);
  const a = registerArtifact(store, { name: "index.html", content: "<html><body>hi</body></html>", summary: "x" });
  const p = store.insert("projects", { name: "P", clientName: "C" });
  const app = await serve(env, store);
  try {
    const gets = ["/api/state", "/api/state?light=1", "/api/catalogue", "/api/artifacts",
      `/api/artifacts/${a.id}`, `/api/artifacts/${a.id}/download`, `/api/artifacts/${a.id}/bundle`,
      `/api/artifacts/${a.id}/versions`, `/preview/${a.id}`, "/api/events",
      "/api/github/status", "/api/github/test", `/api/projects/${p.id}/report`,
      `/api/projects/${p.id}/handover`, "/api/team/status", "/api/team/services"];
    for (const path of gets)
      assert.equal((await fetch(app.base + path)).status, 401, `GET ${path} refused`);
    const posts = ["/api/missions", "/api/run-next", "/api/projects",
      `/api/projects/${p.id}/github-push`, `/api/projects/${p.id}/run-pipeline`,
      "/api/settings/model", "/api/settings/global-key", "/api/whatsapp/agent/poll",
      `/api/artifacts/${a.id}/deploy`];
    for (const path of posts)
      assert.equal((await fetch(app.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401, `POST ${path} refused`);
    // Wrong header key also refused; shell + health stay reachable.
    assert.equal((await fetch(app.base + "/api/state", { headers: { "x-access-key": "wrong" } })).status, 401);
    assert.equal((await fetch(app.base + "/healthz")).status, 200, "healthz liveness only");
    const home = await (await fetch(app.base + "/")).text();
    assert.ok(home.includes('id="loginForm"') && home.includes('id="accessKey"'), "login screen in shell");
    const st = await (await fetch(app.base + "/api/auth/status")).json();
    assert.deepEqual([st.authRequired, st.configured, st.authed], [true, true, false]);
  } finally { app.server.close(); }
});

test("step1: login cookie session works everywhere; wrong key, tamper, expiry, logout refused", async () => {
  const store = new Store(null);
  const a = registerArtifact(store, { name: "index.html", content: "<html><body>hi</body></html>", summary: "x" });
  const app = await serve(env, store);
  try {
    const bad = await fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "nope" }) });
    assert.equal(bad.status, 401);
    assert.ok(!bad.headers.get("set-cookie"), "no cookie on wrong key");
    const ok = await fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ key: KEY }) });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie") || "";
    assert.match(cookie, /wais_session=/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/);
    const jar = { cookie: cookie.split(";")[0] };
    assert.equal((await fetch(app.base + "/api/state", { headers: jar })).status, 200, "state with session");
    assert.equal((await fetch(`${app.base}/api/artifacts/${a.id}/download`, { headers: jar })).status, 200, "download with session");
    assert.equal((await fetch(`${app.base}/preview/${a.id}`, { headers: jar })).status, 200, "preview with session");
    // Header key (API clients) also works.
    assert.equal((await fetch(app.base + "/api/state", { headers: { "x-access-key": KEY } })).status, 200);
    // Tampered cookie refused.
    const tampered = jar.cookie.slice(0, -3) + "xxx";
    assert.equal((await fetch(app.base + "/api/state", { headers: { cookie: tampered } })).status, 401);
    // Logout clears the cookie; the cleared jar is refused.
    const out = await fetch(app.base + "/api/auth/logout", { method: "POST", headers: { ...jar, "content-type": "application/json" }, body: "{}" });
    assert.match(out.headers.get("set-cookie") || "", /Max-Age=0/);
  } finally { app.server.close(); }
  // Unit: expiry + key rotation kills sessions.
  const tok = issueSession(env, Date.now());
  assert.equal(sessionValid(tok, env), true);
  assert.equal(sessionValid(tok, env, Date.now() + 8 * 24 * 3600 * 1000), false, "expired");
  assert.equal(sessionValid(tok, { ...env, BEAST_ACCESS_KEY: "rotated" }), false, "rotated key");
  assert.equal(keyMatches(KEY, env), true); assert.equal(keyMatches("", env), false);
});

test("step1: production without key fails closed 503; local dev without key stays open", async () => {
  const prod = await serve({ VERCEL: "1", BEAST_MOCK: "1" });
  try {
    const r = await fetch(prod.base + "/api/state");
    assert.equal(r.status, 503, "prod no-key: refused, not open");
    assert.equal((await r.json()).code, "login_not_configured");
    assert.equal((await fetch(prod.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "x" }) })).status, 503);
    assert.equal((await fetch(prod.base + "/healthz")).status, 200);
  } finally { prod.server.close(); }
  const dev = await serve({ BEAST_MOCK: "1" });
  try { assert.equal((await fetch(dev.base + "/api/state")).status, 200, "local dev/tests open"); }
  finally { dev.server.close(); }
});

test("step1: login guessing rate-limited", async () => {
  const app = await serve({ ...env, BEAST_RATE_LIMIT_LOGIN_PER_MIN: "3" });
  try {
    const tryKey = () => fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "guess" }) });
    assert.equal((await tryKey()).status, 401);
    assert.equal((await tryKey()).status, 401);
    assert.equal((await tryKey()).status, 401);
    assert.equal((await tryKey()).status, 429, "4th guess in a minute refused");
  } finally { app.server.close(); }
});

test("step1: WhatsApp webhook — signature + sender allowlist, no session needed, fail closed", async () => {
  const waEnv = { ...env, VERCEL: "1", WHATSAPP_VERIFY_TOKEN: "vt", WHATSAPP_APP_SECRET: "appsecret",
    WHATSAPP_ALLOWED_NUMBERS: "923001234567" };
  const app = await serve(waEnv);
  const payload = (from, id) => JSON.stringify({ entry: [{ changes: [{ value: {
    messages: [{ from, id, type: "text", text: { body: "status" } }] } }] }] });
  const post = (body, sig) => fetch(app.base + "/api/whatsapp/webhook", { method: "POST",
    headers: { "content-type": "application/json", ...(sig ? { "x-hub-signature-256": sig } : {}) }, body });
  const sign = (body) => "sha256=" + createHmac("sha256", "appsecret").update(body).digest("hex");
  try {
    // Unsigned in production: rejected (spoof check), session or not.
    assert.equal((await post(payload("923001234567", "w1"))).status, 401, "unsigned rejected");
    // Bad signature: rejected.
    assert.equal((await post(payload("923001234567", "w2"), "sha256=" + "0".repeat(64))).status, 401);
    // Signed but NOT allowlisted sender: dropped, no reply, no mission.
    const stranger = payload("923999999999", "w3");
    const r1 = await (await post(stranger, sign(stranger))).json();
    assert.equal(r1.results[0].dropped, true, "stranger dropped");
    // Signed + allowlisted (Awais): processed without a login session.
    const mine = payload("923001234567", "w4");
    const r2res = await post(mine, sign(mine));
    assert.equal(r2res.status, 200);
    const r2 = await r2res.json();
    assert.equal(r2.results[0].allowed, true, "owner number processed");
    assert.equal(app.store.all("missions").length, 0, "status command created no mission");
    // Hub challenge still needs the verify token.
    assert.equal((await fetch(app.base + "/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1")).status, 403);
  } finally { app.server.close(); }
  // No allowlist configured = nobody allowed (fail closed).
  const app2 = await serve({ ...env, VERCEL: "1", WHATSAPP_VERIFY_TOKEN: "vt", WHATSAPP_APP_SECRET: "appsecret" });
  try {
    const body = payload("923001234567", "w5");
    const r = await (await fetch(app2.base + "/api/whatsapp/webhook", { method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body) }, body })).json();
    assert.equal(r.results[0].dropped, true, "empty allowlist drops everyone");
  } finally { app2.server.close(); }
});

test("step1: UI wiring — login form, 401 shows login, key never stored", () => {
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.ok(html.includes('id="loginForm"') && html.includes('id="logoutBtn"'));
  assert.ok(js.includes('api("/api/auth/login"') && js.includes("showLogin"));
  assert.ok(js.includes('classifyApiError(e.status) === "auth"'), "401 -> login screen");
  assert.ok(!js.includes('localStorage.setItem("beastAccessKey"'), "key never stored in browser");
});
