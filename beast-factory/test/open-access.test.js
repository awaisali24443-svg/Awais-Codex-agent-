// Step 1 login (2026-12-30, Awais order — reverses the 2026-12-28
// access-key removal): production refuses data without login; the
// shell shows the login screen first. Full gate proof: step1-login.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";

test("login-required: prod shell shows login, API refused without key, healthz liveness only", async () => {
  const { server } = createApp({ store: new Store(null),
    env: { VERCEL: "1", BEAST_MOCK: "1", BEAST_ACCESS_KEY: "owner-key" } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.ok(html.includes("Write your task — WAIS completes it."), "one-line what-it-is");
    for (const marker of ['id="login"', 'id="loginForm"', 'id="accessKey"', 'id="logoutBtn"'])
      assert.ok(html.includes(marker), `login marker: ${marker}`);
    assert.equal((await fetch(base + "/api/state")).status, 401, "API refused without login");
    assert.equal((await fetch(base + "/api/state", { headers: { "x-access-key": "stale" } })).status, 401, "wrong key refused");
    assert.equal((await fetch(base + "/api/state", { headers: { "x-access-key": "owner-key" } })).status, 200, "owner key works");
    assert.deepEqual(await (await fetch(base + "/healthz")).json(),
      { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "healthz liveness only");
    assert.match(home.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.equal(home.headers.get("x-frame-options"), "DENY");
  } finally { server.close(); }
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.ok(js.includes("showLogin") && js.includes('api("/api/auth/login"'), "login wiring in app.js");
  assert.ok(!js.includes('localStorage.setItem("beastAccessKey"'), "key never stored in browser");
});
