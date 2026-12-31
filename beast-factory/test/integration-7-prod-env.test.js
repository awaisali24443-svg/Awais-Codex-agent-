// integration-7: single fail-closed isProductionEnv. The old
// transitions.js check (VERCEL==="1" || NODE_ENV==="production") missed
// Render/Railway/Fly/... and NODE_ENV typos in app.js ctx.isProd,
// workers mock gate, boot log, whatsapp defence-in-depth and
// routes-missions async-submit; only the auth-gate scrub backstopped
// HTTP. Now src/config.js owns the one definition, transitions
// re-exports it, and the standalone boilerplate mirrors its semantics.
import test from "node:test";
import assert from "node:assert/strict";
import { isProductionEnv, detectProductionEnv, mockAllowed } from "../src/config.js";
import { isProductionEnv as fromTransitions } from "../modules/missions/transitions.js";
import { isProductionEnv as fromMissionsBackend, Engine } from "../modules/missions/backend.js";
import { isProductionEnv as boilerplateProd, startupWarnings } from "../boilerplate/server.js";
import { Store } from "../modules/storage/backend.js";
import { runNext } from "../modules/workers/backend.js";
import { createApp } from "../src/server.js";

const PROD = [
  { VERCEL: "1" }, { VERCEL_ENV: "production" }, { RENDER: "true" },
  { RENDER_EXTERNAL_URL: "https://x.onrender.com" },
  { RAILWAY_ENVIRONMENT: "production" }, { RAILWAY_PROJECT_ID: "p" },
  { FLY_APP_NAME: "a" }, { DYNO: "web.1" }, { NETLIFY: "true" },
  { AWS_LAMBDA_FUNCTION_NAME: "f" }, { K_SERVICE: "s" },
  { NODE_ENV: "production" }, { NODE_ENV: " Production " },
  { NODE_ENV: "prod" }, { NODE_ENV: "produciton" }, { NODE_ENV: "staging" },
  { RENDER: "true", NODE_ENV: "development", BEAST_MOCK: "1" },
  { NODE_ENV: "production", BEAST_MOCK: "1" },
];
const NOT_PROD = [
  {}, { NODE_ENV: "development" }, { NODE_ENV: "test" },
  { BEAST_MOCK: "1" }, { BEAST_LOCAL_DEV: "1" },
  { RENDER: "false" }, { VERCEL: "0" },
];

test("integration-7 unit: one helper, fail-closed matrix, re-exports identical", () => {
  assert.equal(fromTransitions, isProductionEnv, "transitions re-exports the canonical fn");
  assert.equal(fromMissionsBackend, isProductionEnv, "missions backend re-exports the canonical fn");
  for (const env of PROD) {
    assert.equal(isProductionEnv(env), true, JSON.stringify(env));
    assert.equal(isProductionEnv(env), detectProductionEnv(env).hardProd, JSON.stringify(env));
    assert.equal(boilerplateProd(env), true, `boilerplate parity ${JSON.stringify(env)}`);
  }
  for (const env of NOT_PROD) {
    assert.equal(isProductionEnv(env), false, JSON.stringify(env));
    assert.equal(boilerplateProd(env), false, `boilerplate parity ${JSON.stringify(env)}`);
  }
  // Unknown env is not hard-prod (request paths fail closed via
  // effectiveProduction); mock flag is explicit-local, so mockAllowed
  // and isProductionEnv can never both be true.
  assert.equal(detectProductionEnv({}).unknown, true);
  for (const env of [...PROD, ...NOT_PROD])
    assert.ok(!(mockAllowed({ ...env, BEAST_MOCK: "1" }) && isProductionEnv({ ...env, BEAST_MOCK: "1" })), JSON.stringify(env));
  assert.equal(mockAllowed({ BEAST_MOCK: " 1 " }), true, "mock flag trimmed");
  assert.equal(mockAllowed({ BEAST_MOCK: "1", NODE_ENV: "prod" }), false, "typo refuses mock");
});

test("integration-7 workers: BEAST_MOCK refused on Render / typo'd NODE_ENV (was allowed)", async () => {
  for (const env of [{ BEAST_MOCK: "1", RENDER: "true" }, { BEAST_MOCK: "1", NODE_ENV: "prod" }]) {
    const store = new Store(null); const engine = new Engine(store);
    const { mission } = engine.createMission({ factory: "research", title: "R", objective: "x" });
    const r = await runNext(engine, { factory: "research", env, sleepImpl: async () => {} });
    assert.equal(r.ok, false, JSON.stringify(env));
    assert.match(store.get("missions", mission.id).blockedReason, /BEAST_MOCK is refused in production/);
  }
});

async function serve(env, store = new Store(null)) {
  const app = createApp({ store, env });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`, close: () => app.server.close() };
}

test("integration-7 app: ctx.isProd gates (mock state, unsigned webhook) agree on hosted env", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", RENDER: "true", BEAST_MOCK: "1", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" });
  try {
    const st = await (await fetch(app.base + "/api/state", { headers: { "x-access-key": "k" } })).json();
    assert.equal(st.settings.mock, false, "effectiveMock refused on Render");
    const hook = await fetch(app.base + "/api/whatsapp/webhook", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(hook.status, 503);
    assert.match((await hook.json()).error, /refused in production/);
  } finally { app.close(); }
  // Local dev unchanged: mock on, unsigned local webhook honoured.
  const dev = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" });
  try {
    const st = await (await fetch(dev.base + "/api/state", { headers: { "x-access-key": "k" } })).json();
    assert.equal(st.settings.mock, true);
    const hook = await fetch(dev.base + "/api/whatsapp/webhook", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry: [] }) });
    assert.equal(hook.status, 200);
  } finally { dev.close(); }
});

test("integration-7 routes-missions: hosted deploy async-acks (was Railway/NODE_ENV only)", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", RENDER: "true" });
  try {
    const r = await fetch(app.base + "/api/missions", {
      method: "POST",
      headers: { "x-access-key": "k", "content-type": "application/json" },
      body: JSON.stringify({ factory: "code", title: "Async", objective: "build it" }) });
    assert.equal(r.status, 202, "Render long-lived deploy acks + supervisor plans");
    assert.equal((await r.json()).accepted, true);
  } finally { app.close(); }
});

test("integration-7 boilerplate: hosted/typo env warns + counts as production", () => {
  for (const env of [{ RENDER: "true" }, { NODE_ENV: "prod" }, { RAILWAY_PROJECT_ID: "p" }])
    assert.match(startupWarnings({ APP_ACCESS_KEY: "x".repeat(20), ...env }).join("\n"),
      /production environment detected/, JSON.stringify(env));
  assert.doesNotMatch(startupWarnings({ APP_ACCESS_KEY: "x".repeat(20), NODE_ENV: "development" }).join("\n"),
    /production environment detected/);
});
