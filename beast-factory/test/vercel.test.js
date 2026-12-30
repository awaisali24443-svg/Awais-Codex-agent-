// Vercel adaptation: api/index.js exports the same handler, rewrites pass
// the original path as ?__path=, store defaults to /tmp (ephemeral), SSE
// replays then closes instead of hanging the function.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";

const TMP_STORE = "/tmp/beast-factory-vercel-test-store.json";
rmSync(TMP_STORE, { force: true });
process.env.VERCEL = "1";
process.env.BEAST_ACCESS_KEY = "test-access";
process.env.BEAST_MOCK = "1";
process.env.BEAST_DATA = TMP_STORE;

const { default: vercelHandler, normalizeUrl } = await import("../api/index.js");
const { createApp, defaultDataPath, isServerless } = await import("../src/server.js");
const { Store } = await import("../src/db.js");

function invoke(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = url; req.method = method; req.headers = headers;
    const chunks = [];
    const res = {
      status: null, headers: null, writableEnded: false,
      writeHead(code, hdrs) { this.status = code; this.headers = hdrs; },
      write(c) { chunks.push(String(c)); },
      end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; resolve({ status: this.status, headers: this.headers, body: chunks.join("") }); },
    };
    vercelHandler(req, res);
  });
}

test("vercel: rewrite __path normalization preserves other query params", () => {
  assert.equal(normalizeUrl("/api/index.js?__path=/healthz"), "/healthz");
  assert.equal(normalizeUrl("/api/index.js?__path=/api/events&offset=3"), "/api/events?offset=3");
  assert.equal(normalizeUrl("/api/state"), "/api/state");
});

test("vercel: handler /healthz + /api/state login required in-process", async () => {
  const health = await invoke("/api/index.js?__path=/healthz", { headers: { "x-access-key": "test-access" } });
  assert.equal(health.status, 200);
  const h = JSON.parse(health.body);
  assert.deepEqual(h, { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "healthz liveness only");

  const open = await invoke("/api/index.js?__path=/api/state");
  assert.equal(open.status, 401, "login required: no key refused");

  const ok = await invoke("/api/index.js?__path=/api/state", { headers: { "x-access-key": "test-access" } });
  assert.equal(ok.status, 200);
  const state = JSON.parse(ok.body);
  assert.equal(state.factories.length, 10);
  assert.equal(state.skills.length, 118);
  assert.equal(state.settings.perFactoryKeysActive, false);
});

test("vercel: SSE replays then closes (no hanging function)", async () => {
  const r = await invoke("/api/index.js?__path=/api/events&offset=0", { headers: { "x-access-key": "test-access" } });
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/event-stream/);
  assert.match(r.body, /event: done/);
  assert.match(r.body, /"mode":"replay"/);
});

test("vercel: /tmp store default on serverless, BEAST_DATA overrides, local default unchanged", () => {
  assert.equal(isServerless({ VERCEL: "1" }), true);
  assert.equal(isServerless({}), false);
  assert.equal(defaultDataPath({ VERCEL: "1" }), "/tmp/beast-factory-store.json");
  assert.equal(defaultDataPath({ VERCEL: "1", BEAST_DATA: "/tmp/custom.json" }), "/tmp/custom.json");
  assert.match(defaultDataPath({}), /data\/store\.json$/);
  const app = createApp({ env: { VERCEL: "1", BEAST_ACCESS_KEY: "x" } });
  assert.equal(app.store.path, "/tmp/beast-factory-store.json");
  assert.equal(typeof app.handler, "function");
  const local = createApp({ store: new Store(null), env: {} });
  assert.equal(typeof local.handler, "function");
});
