// Bugfix3 12/12 remaining-src partition: unauthenticated Postgres
// refresh forcing (M6/M20), pending idempotency on failure (M8/M9),
// quota/planning races (execute lock + idempotent team transitions),
// publish host poisoning (M11), plus the partition's L1/L2/L5-L8 items.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

process.env.BEAST_DATA = "/tmp/beast-factory-bugfix3-12-store.json";
process.env.BEAST_MOCK = "1";
process.env.BEAST_ACCESS_KEY = "k";

const { requestOrigin } = await import("../src/server/routes-publish.js");
const { createStorageHealth } = await import("../src/server/storage-health.js");
const { normalizeUrl } = await import("../api/index.js");
const { createApp } = await import("../src/server.js");
const { Store } = await import("../src/db.js");

const req = (headers, encrypted = false) => ({ headers, socket: { encrypted } });

test("12: requestOrigin ignores forwarded host/proto without trust proxy (M11)", () => {
  const spoof = { host: "real.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" };
  assert.equal(requestOrigin(req(spoof), {}), "http://real.example");
  assert.equal(requestOrigin(req(spoof), { BEAST_TRUST_PROXY: "1" }), "https://evil.example",
    "trusted proxy: forwarded values honoured");
  assert.equal(requestOrigin(req(spoof), { VERCEL: "1" }), "https://evil.example");
  // Proto allowlist + host syntax: no javascript:, no userinfo/path/CRLF.
  assert.equal(requestOrigin(req({ host: "real.example", "x-forwarded-proto": "javascript" }),
    { BEAST_TRUST_PROXY: "1" }), "http://real.example");
  assert.equal(requestOrigin(req({ host: "evil.example@real.example" }), {}), "");
  assert.equal(requestOrigin(req({ host: "real.example/path" }), {}), "");
  assert.equal(requestOrigin(req({ host: "real.example\r\nx-inject: 1" }), {}), "");
  assert.equal(requestOrigin(req({ host: "real.example:99999" }), {}), "");
  assert.equal(requestOrigin(req({ host: "localhost:3000" }), {}), "http://localhost:3000");
  assert.equal(requestOrigin(req({ host: "[::1]:3000" }), {}), "http://[::1]:3000");
  // Pinned origin + host allowlist beat any request header.
  assert.equal(requestOrigin(req(spoof), { BEAST_PUBLIC_ORIGIN: "https://app.example/" }),
    "https://app.example");
  assert.equal(requestOrigin(req({ host: "evil.example" }), { BEAST_ALLOWED_HOSTS: "app.example" }), "");
  assert.equal(requestOrigin(req({ host: "app.example:8443" }), { BEAST_ALLOWED_HOSTS: "app.example" }),
    "http://app.example:8443");
});

test("12: normalizeUrl validates __path (L1)", () => {
  assert.equal(normalizeUrl("/api/index.js?__path=/healthz"), "/healthz");
  assert.equal(normalizeUrl("/api/index.js?__path=/api/events&offset=3"), "/api/events?offset=3");
  assert.equal(normalizeUrl("/api/index.js?__path=//evil.example/x"), "/");
  assert.equal(normalizeUrl("/api/index.js?__path=https://evil.example/x"), "/");
  assert.equal(normalizeUrl("/api/index.js?__path=/api/state%3Foffset%3D9"), "/api/state?offset=9");
  assert.equal(normalizeUrl("/api/index.js?__path=/a?x=1&x=2"), "/a?x=2", "outer params win, no duplicate ?");
  assert.equal(normalizeUrl(""), "/");
  assert.equal(normalizeUrl("/api/state"), "/api/state");
});

function fakePgStore(over = {}) {
  return { kind: "postgres", degraded: false, loaded: true, lastRefreshAt: Date.now(),
    refreshes: 0,
    async refresh() { this.refreshes++; await new Promise((r) => setTimeout(r, 15)); },
    async ready() {}, ...over };
}

test("12: refreshStore single-flight + public maxAge window (M6)", async () => {
  const store = fakePgStore();
  const h = createStorageHealth({ store, env: {} });
  await Promise.all(Array.from({ length: 8 }, () => h.refreshStore()));
  assert.equal(store.refreshes, 1, "concurrent refreshes share one Postgres round-trip");
  await h.refreshStore({ maxAgeMs: 4000 });
  assert.equal(store.refreshes, 1, "public caller reuses just-completed refresh");
  await h.refreshStore();
  assert.equal(store.refreshes, 2, "authenticated caller always refreshes");
});

test("12: storage failure counting is per-outage, not per-request (M20)", () => {
  const store = fakePgStore({ loaded: false });
  const h = createStorageHealth({ store, env: {} });
  const e = new Error("connect timeout");
  for (let i = 0; i < 10; i++) h.noteStorageError(e);
  for (let i = 0; i < 10; i++) h.noteStorageError(new Error("connect timeout"));
  assert.equal(h.storageProbe.failures, 1, "flood of same failure counts once");
  h.storageUnavailableBody(e); h.storageUnavailableBody(e);
  assert.equal(h.storageProbe.failures, 1);
});

test("12: hanging probe times out into backoff, inFlight clears (M20)", async () => {
  const store = fakePgStore({ loaded: false, ready: () => new Promise(() => {}) });
  const h = createStorageHealth({ store, env: { BEAST_STORAGE_PROBE_TIMEOUT_MS: "40" } });
  assert.ok(h.storageProbe.inFlight, "probe kicked at startup");
  await h.storageProbe.inFlight;
  assert.equal(h.storageProbe.inFlight, null, "dead probe does not pin inFlight");
  assert.equal(h.storageProbe.failures, 1);
  assert.match(h.storageProbe.lastError, /timed out/);
  assert.ok(h.storageProbe.nextProbeAt > Date.now(), "backoff armed");
});

function invoke(app, url, { method = "GET", body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const r = new EventEmitter(); r.url = url; r.method = method;
    r.headers = { "x-access-key": "k", "content-type": "application/json", ...headers }; r.socket = {};
    const chunks = [];
    const res = new EventEmitter();
    Object.assign(res, { status: null, headers: null, writableEnded: false,
      writeHead(code, hdrs) { this.status = code; this.headers = hdrs; },
      write(c) { chunks.push(String(c)); },
      end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; this.emit("finish");
        resolve({ status: this.status, headers: this.headers, body: chunks.join("") }); } });
    app.handler(r, res);
    setImmediate(() => { if (body) r.emit("data", Buffer.from(JSON.stringify(body))); r.emit("end"); });
  });
}
const freshApp = () => createApp({ store: new Store(null),
  env: { BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k" } });

test("12: public shell method gate + no storage error leak (L5/L6)", async () => {
  const app = freshApp();
  assert.equal((await invoke(app, "/healthz", { method: "POST", body: {} })).status, 405);
  assert.equal((await invoke(app, "/", { method: "POST", body: {} })).status, 405);
  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body),
    { ok: true, service: "beast-factory", skillRegistryLoaded: 25 });
});

test("12: team create whitelist + idempotency replay/fail-retry (H2/M8)", async () => {
  const app = freshApp();
  const parent = app.engine.createMission({ factory: "code", title: "P", objective: "ship" }).mission;
  const payload = { missionId: parent.id, serviceId: "research.verify-facts",
    need: "Is the claim true?", id: "spoofed", status: "done", trigger: "auto-evidence-validation",
    quota: { requests: 99 }, childMissionId: "spoofed", idempotencyKey: "team-key-1" };
  const first = await invoke(app, "/api/team/requests", { method: "POST", body: payload });
  assert.equal(first.status, 201, first.body);
  const created = JSON.parse(first.body).request;
  assert.notEqual(created.id, "spoofed");
  assert.equal(created.status, "requested", "server-owned status, not caller-supplied");
  assert.equal(created.trigger, "manual", "autonomous trigger marker not spoofable");
  assert.equal(created.childMissionId, null);
  const replay = await invoke(app, "/api/team/requests", { method: "POST", body: payload });
  assert.equal(replay.status, 201);
  assert.equal(JSON.parse(replay.body).request.id, created.id, "same key replays, no duplicate");
  assert.equal(app.store.all("serviceRequests").length, 1);
  // Failure path: claim must be failed, not left pending — same key retries.
  const bad = { missionId: parent.id, serviceId: "nope.nope", need: "x", idempotencyKey: "team-key-2" };
  const fail1 = await invoke(app, "/api/team/requests", { method: "POST", body: bad });
  assert.ok(fail1.status >= 400, fail1.body);
  const rec = app.store.all("idempotencyKeys", (r) => r.key === "team-key-2")[0];
  assert.equal(rec.status, "failed", "failed claim is marked failed, never pending");
  const good = { ...bad, serviceId: "qa.test-plan", need: "plan" };
  // Same key + different payload after failure re-claims (failed records
  // do not block); it must not 409 in-flight.
  const retry = await invoke(app, "/api/team/requests", { method: "POST", body: good });
  assert.equal(retry.status, 201, retry.body);
});

test("12: team transitions idempotent, wrong method 405, timeline 404 (L7/L8)", async () => {
  const app = freshApp();
  const parent = app.engine.createMission({ factory: "code", title: "P", objective: "ship" }).mission;
  const created = JSON.parse((await invoke(app, "/api/team/requests", { method: "POST",
    body: { missionId: parent.id, serviceId: "research.verify-facts", need: "check" } })).body).request;
  const a1 = await invoke(app, `/api/team/requests/${created.id}/accept`, { method: "POST", body: {} });
  assert.equal(a1.status, 200, a1.body);
  const a2 = await invoke(app, `/api/team/requests/${created.id}/accept`, { method: "POST", body: {} });
  assert.equal(a2.status, 200, "repeat accept is idempotent, not 409");
  assert.equal(JSON.parse(a2.body).request.status, "accepted");
  const c1 = await invoke(app, `/api/team/requests/${created.id}/complete`,
    { method: "POST", body: { summary: "done", status: "requested" } });
  assert.equal(c1.status, 200, c1.body);
  const c2 = await invoke(app, `/api/team/requests/${created.id}/complete`,
    { method: "POST", body: { summary: "again" } });
  assert.equal(c2.status, 200);
  assert.equal(JSON.parse(c2.body).request.response.summary, "done", "first completion stands");
  assert.equal((await invoke(app, "/api/team/requests", { method: "DELETE" })).status, 405);
  assert.equal((await invoke(app, `/api/team/requests/${created.id}/accept`)).status, 405);
  assert.equal((await invoke(app, "/api/missions/nope-123/timeline")).status, 404);
});

test("12: create+execute idempotent — retry does not double-spend quota", async () => {
  const app = freshApp();
  const parent = app.engine.createMission({ factory: "code", title: "P", objective: "ship" }).mission;
  const payload = { missionId: parent.id, serviceId: "research.verify-facts",
    need: "Verify the launch date", execute: true, idempotencyKey: "exec-key-1" };
  const first = await invoke(app, "/api/team/requests", { method: "POST", body: payload });
  assert.equal(first.status, 201, first.body);
  const missionsAfterFirst = app.store.all("missions").length;
  const second = await invoke(app, "/api/team/requests", { method: "POST", body: payload });
  assert.equal(second.status, 201, second.body);
  assert.equal(app.store.all("serviceRequests").length, 1, "no duplicate request");
  assert.equal(app.store.all("missions").length, missionsAfterFirst, "no duplicate child mission/quota");
});
