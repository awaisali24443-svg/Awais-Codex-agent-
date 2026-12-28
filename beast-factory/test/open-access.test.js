// Open access (2026-12-28, Awais order after risk warning): access key
// removed completely — home/API work with no key, no sign-in markup.
// Rate limits, gates, WhatsApp signature, secret redaction stay.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";

test("open-access: home + API work with no key; no sign-in markup; stranger first screen", async () => {
  const { server } = createApp({ store: new Store(null), env: { VERCEL: "1", BEAST_MOCK: "1" } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.ok(html.includes("Write your task — WAIS completes it."), "one-line what-it-is");
    assert.ok(html.includes("starter-chip"), "starter chips immediately visible");
    for (const gone of ['id="login"', "Welcome back", 'id="accessKey"', "Access key", "nothing is sent anywhere else", 'id="logoutBtn"'])
      assert.ok(!html.includes(gone), `no sign-in markup: ${gone}`);
    const state = await fetch(base + "/api/state");
    assert.equal(state.status, 200, "API open with no key");
    assert.equal((await state.json()).factories.length, 10);
    assert.deepEqual(await (await fetch(base + "/healthz")).json(),
      { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "healthz liveness only");
    // Wrong/stale key header is simply ignored, never a lockout.
    assert.equal((await fetch(base + "/api/state", { headers: { "x-access-key": "stale" } })).status, 200);
    // Security headers stay.
    assert.match(home.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.equal(home.headers.get("x-frame-options"), "DENY");
  } finally { server.close(); }
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  for (const gone of ["pendingAccessKey", "loginForm", "showLogin", "x-access-key"])
    assert.ok(!js.includes(gone), `no ${gone} in app.js`);
});
