// bugfix3-10: production detection fail-closed (bugs-5 C1). Render/
// Railway/typo'd NODE_ENV/unknown public host without BEAST_ACCESS_KEY
// must refuse data (503), never serve open; mock + unsigned-webhook dev
// flags refused consistently; explicit local dev (localhost /
// BEAST_MOCK / NODE_ENV=development|test) stays open.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";
import { detectProductionEnv, effectiveProduction, isLocalDevRequest, mockAllowed, unsignedWebhookAllowed } from "../src/config.js";

async function serve(env) {
  const { server } = createApp({ store: new Store(null), env });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}
const rawGet = (port, path, headers) => new Promise((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
    let body = ""; res.on("data", (c) => body += c); res.on("end", () => resolve({ status: res.statusCode, body }));
  });
  req.on("error", reject); req.end();
});

test("bugfix3-10 unit: hosted/typo detection, explicit local, unknown", () => {
  for (const env of [{ RENDER: "true" }, { RENDER_EXTERNAL_URL: "https://x.onrender.com" },
    { RAILWAY_ENVIRONMENT: "production" }, { RAILWAY_PROJECT_ID: "p" }, { VERCEL: "1" },
    { NODE_ENV: "production" }, { NODE_ENV: " Production " }, { NODE_ENV: "prod" },
    { NODE_ENV: "produciton" }, { NODE_ENV: "staging" },
    { RENDER: "true", NODE_ENV: "development", BEAST_MOCK: "1" }])
    assert.equal(detectProductionEnv(env).hardProd, true, JSON.stringify(env));
  for (const env of [{ NODE_ENV: "development" }, { NODE_ENV: "test" }, { BEAST_MOCK: "1" }, { BEAST_LOCAL_DEV: "1" }]) {
    const d = detectProductionEnv(env);
    assert.deepEqual([d.hardProd, d.unknown], [false, false], JSON.stringify(env));
  }
  assert.equal(detectProductionEnv({}).unknown, true);
  assert.equal(detectProductionEnv({ RENDER: "false" }).unknown, true, "false-y hosted value is not a signal");
  // Unknown env: localhost open, public/proxied closed.
  const local = { headers: { host: "127.0.0.1:3000" }, socket: { remoteAddress: "127.0.0.1" } };
  const pub = { headers: { host: "app.example.com" }, socket: { remoteAddress: "203.0.113.9" } };
  const spoof = { headers: { host: "localhost" }, socket: { remoteAddress: "203.0.113.9" } };
  const proxied = { headers: { host: "localhost", "x-forwarded-for": "203.0.113.9" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(isLocalDevRequest(local), true);
  assert.equal(isLocalDevRequest(pub), false);
  assert.equal(isLocalDevRequest(spoof), false, "Host spoof from public IP is not local");
  assert.equal(isLocalDevRequest(proxied), false, "forwarded headers defeat localhost");
  assert.equal(effectiveProduction({}, local).prodLike, false);
  assert.equal(effectiveProduction({}, pub).prodLike, true);
  assert.equal(effectiveProduction({ BEAST_MOCK: "1" }, pub).prodLike, false, "explicit mock flag = explicit local");
  assert.equal(effectiveProduction({ RENDER: "true", BEAST_MOCK: "1" }, local).prodLike, true, "hosted overrides mock");
  assert.equal(mockAllowed({ BEAST_MOCK: "1" }), true);
  assert.equal(mockAllowed({ BEAST_MOCK: "1", RAILWAY_PROJECT_ID: "p" }), false);
  assert.equal(unsignedWebhookAllowed({ WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" }, local), true);
  assert.equal(unsignedWebhookAllowed({ WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" }, pub), false);
  assert.equal(unsignedWebhookAllowed({ WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1", RENDER: "true" }, local), false);
});

test("bugfix3-10: hosted/typo env without access key fails closed 503 (even on localhost, even with mock)", async () => {
  for (const env of [{ RENDER: "true" }, { RAILWAY_ENVIRONMENT: "production" },
    { RAILWAY_PROJECT_ID: "p", BEAST_MOCK: "1" }, { NODE_ENV: "prod" },
    { NODE_ENV: "Production" }, { RENDER: "true", NODE_ENV: "development", BEAST_MOCK: "1" }]) {
    const app = await serve({ ...env });
    try {
      const r = await fetch(app.base + "/api/state");
      assert.equal(r.status, 503, JSON.stringify(env));
      assert.equal((await r.json()).code, "login_not_configured");
      const st = await (await fetch(app.base + "/api/auth/status")).json();
      assert.deepEqual([st.authRequired, st.configured, st.authed], [true, false, false], JSON.stringify(env));
      assert.equal((await fetch(app.base + "/healthz")).status, 200, "liveness stays up");
    } finally { app.server.close(); }
  }
});

test("bugfix3-10: unknown env — public host/proxy closed, localhost + explicit local open", async () => {
  const app = await serve({});
  try {
    assert.equal((await fetch(app.base + "/api/state")).status, 200, "localhost unknown env = local dev");
    assert.equal((await rawGet(app.port, "/api/state", { host: "app.example.com" })).status, 503, "public Host, no key = closed");
    assert.equal((await rawGet(app.port, "/api/state", { host: "localhost", "x-forwarded-for": "203.0.113.9" })).status, 503, "proxied = closed");
  } finally { app.server.close(); }
  for (const env of [{ BEAST_MOCK: "1" }, { NODE_ENV: "development" }, { NODE_ENV: "test" }, { BEAST_LOCAL_DEV: "1" }]) {
    const a = await serve({ ...env });
    try { assert.equal((await fetch(a.base + "/api/state")).status, 200, JSON.stringify(env)); }
    finally { a.server.close(); }
  }
});

test("bugfix3-10: hosted with key — 401 without, 200 with; mock/demo/unsigned flags scrubbed", async () => {
  const env = { RENDER: "true", BEAST_ACCESS_KEY: "owner-key", BEAST_MOCK: "1",
    WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1", BEAST_ALLOW_DEMO_FLAGS: "1" };
  const app = await serve(env);
  try {
    assert.equal((await fetch(app.base + "/api/state")).status, 401);
    const ok = await fetch(app.base + "/api/state", { headers: { "x-access-key": "owner-key" } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).settings.mock, false, "mock refused in production");
    assert.equal(env.BEAST_MOCK, undefined, "dev flags scrubbed from env");
    assert.equal(env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK, undefined);
    assert.equal(env.BEAST_ALLOW_DEMO_FLAGS, undefined);
    const hook = await fetch(app.base + "/api/whatsapp/webhook", { method: "POST",
      headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(hook.status, 503, "unsigned webhook refused in production");
    assert.match((await hook.json()).error, /refused in production/);
  } finally { app.server.close(); }
});

test("bugfix3-10: unsigned webhook flag still works for explicit local dev only", async () => {
  const local = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" });
  try {
    const r = await fetch(local.base + "/api/whatsapp/webhook", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ entry: [] }) });
    assert.equal(r.status, 200, "localhost unsigned dev webhook preserved");
  } finally { local.server.close(); }
  // Same flag, unknown env, public Host: refused before the route.
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" });
  try {
    const r = await new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: app.port, path: "/api/whatsapp/webhook", method: "POST",
        headers: { host: "app.example.com", "content-type": "application/json" } }, (res) => {
        let b = ""; res.on("data", (c) => b += c); res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      req.on("error", reject); req.end("{}");
    });
    assert.equal(r.status, 503, "public unsigned webhook refused");
  } finally { app.server.close(); }
});

test("bugfix3-10: render.yaml pins NODE_ENV=production", () => {
  const yaml = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
  assert.match(yaml, /- key: NODE_ENV\s*\n\s*value: "production"/);
});
