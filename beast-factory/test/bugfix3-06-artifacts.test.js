// Bugfix3 agent 6/12 — routes-artifacts.js partition.
// H7 >60k edit truncation, H3 edit rate/concurrency guard, M8 idempotency
// failure paths, M10 download/bundle headers, M11 forwarded-origin trust,
// L7 method mismatch, L11 bounded version lists.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";
import { handleArtifactRoutes, safeRequestOrigin, ARTIFACT_EDIT_CONTEXT_LIMIT } from "../src/server/routes-artifacts.js";
import { createRateLimit } from "../src/server/rate-limit.js";

const HTML = (inner = "<h1>hi</h1>") => `<!doctype html><html><head><title>t</title></head><body>${inner}</body></html>`;

async function serve(env, store = new Store(null), fetchImpl) {
  const app = createApp({ store, env, fetchImpl });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`, close: () => app.server.close() };
}
const H = { "x-access-key": "k", "content-type": "application/json" };
const post = (base, path, body = {}, headers = H) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

// Direct-handler harness: real Store + real rate-limit exports, fake
// engine/json/body so guard and failure paths are observable.
function harness({ engine, env = {}, rateEnv = {}, expensiveOp } = {}) {
  const store = new Store(null);
  const rate = createRateLimit({ env: rateEnv });
  const ctx = {
    store, env, fetchImpl: undefined,
    engine: engine || {
      createMission: (m) => ({ mission: { id: "m-edit-1", ...m }, deduplicated: false }),
      confirmMissionDedupe: async () => null,
    },
    broadcast: () => {},
    publicMission: (m) => ({ id: m.id, title: m.title }),
    secHeaders: () => ({}),
    json: async (res, code, obj, headers = {}) => { res.code = code; res.obj = obj; res.headers = headers; },
    body: async (req) => req._body || {},
    ...rate,
    ...(expensiveOp ? { expensiveOp } : {}),
  };
  const call = async (method, path, { body = {}, headers = {} } = {}) => {
    const req = { method, headers, socket: { remoteAddress: "1.2.3.4" }, _body: body };
    const res = { on() {}, writeHead(code, hdrs) { this.code = code; this.headers = hdrs; }, end(b) { this.body = b; } };
    await handleArtifactRoutes(ctx, req, res, new URL(path, "http://x"), new URL(path, "http://x").pathname);
    return res;
  };
  return { store, ctx, call, rate };
}

test("H7: edit over 60k chars is refused 413, no mission, no idempotency claim; exactly 60k sends the full body incl. tail", async () => {
  const seen = [];
  const { store, call } = harness({ engine: {
    createMission: (m) => { seen.push(m); return { mission: { id: "m1", ...m }, deduplicated: false }; },
    confirmMissionDedupe: async () => null,
  } });
  const big = store.insert("artifacts", { name: "index.html", version: 1,
    content: HTML("x".repeat(ARTIFACT_EDIT_CONTEXT_LIMIT)), summary: "big" });
  assert.ok(big.content.length > ARTIFACT_EDIT_CONTEXT_LIMIT);
  const denied = await call("POST", `/api/artifacts/${big.id}/edit`,
    { body: { prompt: "make it blue", idempotencyKey: "big-1" } });
  assert.equal(denied.code, 413);
  assert.equal(denied.obj.code, "artifact_too_large_for_edit");
  assert.equal(denied.obj.limit, ARTIFACT_EDIT_CONTEXT_LIMIT);
  assert.equal(denied.obj.contentLength, big.content.length);
  assert.match(denied.obj.error, /refusing to edit from truncated context/);
  assert.equal(seen.length, 0, "no model mission created from truncated input");
  assert.equal((store.data.idempotencyKeys || []).length, 0, "no wedged idempotency claim");

  // Boundary: exactly at the cap the COMPLETE body (tail included) is sent.
  const tail = "<!--TAIL-MARKER-->";
  const filler = "y".repeat(ARTIFACT_EDIT_CONTEXT_LIMIT - HTML(tail).length);
  const exact = store.insert("artifacts", { name: "exact.html", version: 1,
    content: HTML(filler + tail), summary: "exact" });
  assert.equal(exact.content.length, ARTIFACT_EDIT_CONTEXT_LIMIT);
  const ok = await call("POST", `/api/artifacts/${exact.id}/edit`,
    { body: { prompt: "tweak", idempotencyKey: "exact-1" } });
  assert.equal(ok.code, 201);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].context.includes(exact.content), "context carries the verbatim complete body");
  assert.ok(seen[0].context.endsWith(tail + "</body></html>"), "tail present, nothing truncated");
  assert.doesNotMatch(seen[0].context, /truncated/);
});

test("H3: POST edit is rate-limited per client (429 + Retry-After after cap)", async () => {
  const store = new Store(null);
  const a = store.insert("artifacts", { name: "index.html", version: 1, content: HTML(), summary: "v1" });
  // Cap both buckets: edit is guarded in-route via "run" today; if
  // rate-limit.js classifies it into another group, the cap still binds.
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1",
    BEAST_RATE_LIMIT_RUN_PER_MIN: "2", BEAST_RATE_LIMIT_PUSH_PER_MIN: "2" }, store);
  try {
    for (let i = 0; i < 2; i++) {
      const r = await post(app.base, `/api/artifacts/${a.id}/edit`,
        { prompt: `change ${i}`, idempotencyKey: `rate-${i}` });
      assert.equal(r.status, 201, `edit ${i} allowed`);
      await r.json();
    }
    const denied = await post(app.base, `/api/artifacts/${a.id}/edit`,
      { prompt: "change 3", idempotencyKey: "rate-3" });
    assert.equal(denied.status, 429);
    assert.ok(Number(denied.headers.get("retry-after")) >= 1, "Retry-After header present");
    const j = await denied.json();
    assert.match(j.error, /rate limit/);
    assert.ok(j.retryAfterSec >= 1);
  } finally { app.close(); }
});

test("H3: edit concurrency cap — full in-flight set gets 429 before any model work; api-guard-classified edit is not double-charged", async () => {
  let created = 0;
  const engine = { createMission: (m) => { created++; return { mission: { id: "m1", ...m }, deduplicated: false }; },
    confirmMissionDedupe: async () => null };
  const { store, ctx, call } = harness({ engine, rateEnv: { BEAST_RATE_LIMIT_MAX_CONCURRENT: "2" } });
  const a = store.insert("artifacts", { name: "index.html", version: 1, content: HTML(), summary: "v1" });
  const ip = "1.2.3.4"; // harness socket address; clientIpFor uses it (no proxy trust)
  ctx.inFlightByIp.set(ip, new Set([
    { opGroup: "run", path: "/api/run-next", missionId: null, startedAt: Date.now() },
    { opGroup: "push", path: "/api/artifacts/x/deploy", missionId: null, startedAt: Date.now() },
    { opGroup: "planner", path: "/api/missions", missionId: null, startedAt: Date.now() }, // cheap, must not count
  ]));
  const denied = await call("POST", `/api/artifacts/${a.id}/edit`, { body: { prompt: "x" } });
  assert.equal(denied.code, 429);
  assert.match(denied.obj.error, /already running/);
  assert.equal(denied.headers["retry-after"], "5");
  assert.equal(created, 0, "no mission created while concurrency-capped");

  // rate-limit.js now classifies edit as "run", so routes-api-guard
  // charges it before this handler and registers an in-flight entry for
  // the same path+group. The in-route guard must adopt that entry, not
  // double-charge (the set is at the cap of 1, so a second charge would
  // deny on concurrency).
  const h2 = harness({ engine, rateEnv: { BEAST_RATE_LIMIT_MAX_CONCURRENT: "1" } });
  const a2 = h2.store.insert("artifacts", { name: "index.html", version: 1, content: HTML(), summary: "v1" });
  h2.ctx.inFlightByIp.set(ip, new Set([{ opGroup: "run", path: `/api/artifacts/${a2.id}/edit`, missionId: null, startedAt: Date.now() }]));
  const ok = await h2.call("POST", `/api/artifacts/${a2.id}/edit`, { body: { prompt: "x" } });
  assert.equal(ok.code, 201, "already-guarded edit proceeds, not double-charged");
});

test("M8: edit/regenerate failure fails the idempotency claim — same key retries instead of wedging pending", async () => {
  let fail = true;
  const engine = {
    createMission: (m) => { if (fail) throw new Error("engine exploded"); return { mission: { id: "m-retry", ...m }, deduplicated: false }; },
    confirmMissionDedupe: async () => null,
  };
  const { store, call } = harness({ engine });
  const a = store.insert("artifacts", { name: "index.html", version: 1, content: HTML(), summary: "v1" });
  const first = await call("POST", `/api/artifacts/${a.id}/edit`,
    { body: { prompt: "x", idempotencyKey: "edit-retry" } });
  assert.equal(first.code, 500);
  const rec = store.all("idempotencyKeys", (r) => r.key === "edit-retry")[0];
  assert.equal(rec.status, "failed", "claim failed, not left pending");
  fail = false;
  const retry = await call("POST", `/api/artifacts/${a.id}/edit`,
    { body: { prompt: "x", idempotencyKey: "edit-retry" } });
  assert.equal(retry.code, 201, "same-key retry re-runs after failure");

  // Regenerate: same contract.
  fail = true;
  const stub = store.insert("artifacts", { name: "stub.html", version: 1, content: "", summary: "only", summaryOnly: true });
  const r1 = await call("POST", `/api/artifacts/${stub.id}/regenerate`, { body: { idempotencyKey: "regen-retry" } });
  assert.equal(r1.code, 500);
  assert.equal(store.all("idempotencyKeys", (r) => r.key === "regen-retry")[0].status, "failed");
  fail = false;
  const r2 = await call("POST", `/api/artifacts/${stub.id}/regenerate`, { body: { idempotencyKey: "regen-retry" } });
  assert.equal(r2.code, 201);
});

test("M8: deploy GitHub owner-lookup 502 fails the claim — same key can retry", async () => {
  const store = new Store(null);
  const a = store.insert("artifacts", { name: "index.html", version: 1, content: HTML(), summary: "v1" });
  const fetchImpl = async () => ({ ok: false, status: 401,
    headers: { get: () => null },
    json: async () => ({ message: "Bad credentials" }), text: async () => "Bad credentials" });
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", GITHUB_TOKEN: "ghp-fake-for-test" }, store, fetchImpl);
  try {
    for (let i = 0; i < 2; i++) {
      const r = await post(app.base, `/api/artifacts/${a.id}/deploy`,
        { approved: true, idempotencyKey: "deploy-retry" });
      assert.equal(r.status, 502, `attempt ${i}: owner lookup fails honestly, never 409-wedged`);
      await r.json();
    }
    const recs = store.all("idempotencyKeys", (r) => r.key === "deploy-retry");
    assert.ok(recs.length >= 1 && recs.every((r) => r.status === "failed"), "no pending claim left behind");
  } finally { app.close(); }
});

test("L7: method mismatch is 405 with Allow, not artifact-detail 200", async () => {
  const { store, call } = harness();
  const a = store.insert("artifacts", { name: "index.html", version: 1, content: HTML(), summary: "v1" });
  for (const [method, sub, allow] of [["GET", "edit", "POST"], ["GET", "publish", "POST"],
      ["GET", "regenerate", "POST"], ["POST", "download", "GET"], ["POST", "versions", "GET"],
      ["DELETE", null, "GET"], ["PUT", "edit", "POST"]]) {
    const res = await call(method, `/api/artifacts/${a.id}${sub ? "/" + sub : ""}`);
    assert.equal(res.code, 405, `${method} ${sub || "detail"}`);
    assert.equal(res.headers.allow, allow);
  }
  const ok = await call("GET", `/api/artifacts/${a.id}`);
  assert.equal(ok.code, 200, "detail GET still works");
});

test("M10: download headers sanitized, sha omitted when absent/invalid; bundle length is actual zip bytes", async () => {
  const { store, call } = harness();
  const evil = store.insert("artifacts", { name: 'a"b\r\nSet-Cookie: x.html', version: 1, content: HTML(), summary: "v1" });
  assert.equal(evil.sha256, undefined, "legacy artifact without sha");
  const dl = await call("GET", `/api/artifacts/${evil.id}/download`);
  assert.equal(dl.code, 200);
  assert.doesNotMatch(dl.headers["content-disposition"], /\r|\n/, "no CRLF header injection (name is inert filename text)");
  assert.match(dl.headers["content-disposition"], /^attachment; filename="[\w.-]+"$/);
  assert.equal(dl.headers["x-artifact-sha256"], undefined, "no undefined sha header (writeHead would throw)");
  assert.equal(dl.headers["content-length"], Buffer.byteLength(HTML()));

  const hashed = store.insert("artifacts", { name: "ok.html", version: 1, content: HTML(), summary: "v1",
    sha256: "a".repeat(64) });
  const dl2 = await call("GET", `/api/artifacts/${hashed.id}/download`);
  assert.equal(dl2.headers["x-artifact-sha256"], "a".repeat(64), "valid sha still sent");

  const bundle = await call("GET", `/api/artifacts/${hashed.id}/bundle`);
  assert.equal(bundle.code, 200);
  assert.equal(bundle.headers["content-length"], bundle.body.length, "length from actual bytes");
  assert.match(bundle.headers["content-disposition"], /^attachment; filename="wais-export-[\w-]+\.zip"$/);
});

test("M11: forwarded host/proto ignored without proxy trust, honored with it, invalid host refused", () => {
  const req = { headers: { host: "real.example:8443", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" },
    socket: {} };
  assert.equal(safeRequestOrigin(req, {}), "http://real.example:8443", "spoofed forwarded headers ignored");
  assert.equal(safeRequestOrigin(req, { BEAST_TRUST_PROXY: "1" }), "https://evil.example",
    "behind a trusted proxy the forwarded origin is the platform's");
  assert.equal(safeRequestOrigin({ headers: { host: 'bad host"><script>' }, socket: {} }, {}), "");
  assert.equal(safeRequestOrigin({ headers: {}, socket: {} }, {}), "");
});

test("L11: versions list is bounded with total/truncated; limit pages the most recent", async () => {
  const { store, call } = harness();
  let last;
  for (let v = 1; v <= 3; v++)
    last = store.insert("artifacts", { name: "index.html", version: v, missionId: "m-lineage",
      content: HTML(`<h1>v${v}</h1>`), summary: `v${v}` });
  const page = await call("GET", `/api/artifacts/${last.id}/versions?limit=2`);
  assert.equal(page.code, 200);
  assert.equal(page.obj.versions.length, 2);
  assert.equal(page.obj.versionsTotal, 3);
  assert.equal(page.obj.versionsTruncated, true);
  assert.equal(page.obj.versions.at(-1).id, last.id, "most recent versions kept");
  const all = await call("GET", `/api/artifacts/${last.id}/versions`);
  assert.equal(all.obj.versions.length, 3);
  assert.equal(all.obj.versionsTruncated, false);
});
