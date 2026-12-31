// Bugfix3 agent 3/12 — rate-limit.js + routes-mission-actions.js.
// H3 expensive-op guard misses model-spending routes; M5 spoofed
// x-wais-mission-id concurrency bypass; per-instance races/leaks where
// fixable; L10 mission-action status honesty.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Store } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";
import { createRateLimit } from "../src/server/rate-limit.js";
import { handleMissionActionRoutes } from "../src/server/routes-mission-actions.js";

const req = (ip = "1.2.3.4", headers = {}) =>
  ({ method: "POST", headers, socket: { remoteAddress: ip } });
const res = () => Object.assign(new EventEmitter(), {});

test("H3: expensiveOp classifies model-spending + mutating routes, default-deny", () => {
  const { expensiveOp } = createRateLimit({ env: {} });
  // Model-spending / mission-advancing -> run (edit was the H3 hole).
  for (const p of ["/api/run-next", "/api/artifacts/abc/edit",
    "/api/missions/m1/verify", "/api/missions/m1/requeue",
    "/api/missions/m1/poll", "/api/missions/m1/orchestration/approve",
    "/api/projects/p1/run-pipeline", "/api/projects/p1/change-requests",
    "/api/factories/code/run", "/api/factories/code/request-service",
    "/api/team/requests", "/api/team/requests/t1/execute"])
    assert.equal(expensiveOp("POST", p), "run", p);
  // External-write / publish state -> push.
  for (const p of ["/api/projects/p1/github-push", "/api/projects/p1/repo-edit",
    "/api/projects/p1/pr-review", "/api/artifacts/a1/deploy",
    "/api/artifacts/a1/rollback", "/api/artifacts/a1/regenerate",
    "/api/artifacts/a1/publish", "/api/artifacts/a1/unpublish",
    "/api/artifacts/a1/restore"])
    assert.equal(expensiveOp("POST", p), "push", p);
  assert.equal(expensiveOp("POST", "/api/missions"), "planner");
  assert.equal(expensiveOp("POST", "/api/whatsapp/agent/poll"), "waPoll");
  // Cheap mutations + unknown future mutating /api routes -> mutate,
  // never unguarded.
  for (const p of ["/api/projects", "/api/projects/p1/approve",
    "/api/team/requests/t1/accept", "/api/team/requests/t1/complete",
    "/api/team/requests/t1/block", "/api/artifacts/a1/editor",
    "/api/artifacts", "/api/missions/m1/voice-notes",
    "/api/settings/model", "/api/settings/global-key", "/api/skills/state",
    "/api/voice/command", "/api/auth/logout", "/api/some-future-route"])
    assert.equal(expensiveOp("POST", p), "mutate", p);
  assert.equal(expensiveOp("PATCH", "/api/artifacts/a1/records/r1"), "mutate");
  assert.equal(expensiveOp("DELETE", "/api/artifacts/a1/records/r1"), "mutate");
  // Exempt: own dedicated guard / must not throttle.
  assert.equal(expensiveOp("POST", "/api/auth/login"), null);
  assert.equal(expensiveOp("POST", "/api/whatsapp/webhook"), null);
  assert.equal(expensiveOp("POST", "/api/app/0123456789abcdef/records/leads"), null);
  // Reads and non-api paths are not guarded here.
  assert.equal(expensiveOp("GET", "/api/artifacts/a1/edit"), null);
  assert.equal(expensiveOp("GET", "/api/state"), null);
  assert.equal(expensiveOp("POST", "/"), null);
});

test("M5: in-flight registry strips spoofable missionId and planner mislabels", () => {
  const rate = createRateLimit({ env: {} });
  const ip = "9.9.9.9";
  // Exactly what routes-api-guard inserts when a client sends
  // x-wais-mission-id pointing at a done mission.
  rate.inFlightByIp.set(ip, new Set());
  rate.inFlightByIp.get(ip).add({ opGroup: "run", path: "/api/run-next",
    missionId: "done-mission-id", startedAt: Date.now() });
  const [entry] = [...rate.inFlightByIp.get(ip)];
  assert.equal(entry.missionId, null, "header-supplied missionId never stored");
  // Seeded plain Set/Map (other callers/tests) is wrapped + normalized too.
  rate.inFlightByIp.set("8.8.8.8", new Set([
    { opGroup: "planner", path: "/api/run-next", missionId: "done", startedAt: Date.now() },
    { opGroup: "planner", path: "/api/missions", missionId: "x", startedAt: Date.now() },
    { opGroup: "bogus", path: "/api/whatever", missionId: "y", startedAt: Date.now() },
  ]));
  const seeded = [...rate.inFlightByIp.get("8.8.8.8")];
  assert.deepEqual(seeded.map((e) => e.opGroup), ["mutate", "planner", "mutate"],
    "planner honoured only for POST /api/missions");
  assert.ok(seeded.every((e) => e.missionId === null));
  assert.ok(rate.inFlightByIp instanceof Map, "Map shape kept for existing callers");
});

test("guardExpensive: standalone rate + concurrency, release, no double charge", () => {
  const rate = createRateLimit({ env: {
    BEAST_RATE_LIMIT_RUN_PER_MIN: "2", BEAST_RATE_LIMIT_MAX_CONCURRENT: "1" } });
  const sent = [];
  const json = (r, code, obj, headers) => sent.push({ code, obj, headers });
  const path = "/api/artifacts/a1/edit"; // derives group "run"
  const r1 = req(), res1 = res();
  const g1 = rate.guardExpensive(r1, res1, { path, json });
  assert.equal(g1.ok, true); assert.equal(g1.group, "run");
  assert.equal(g1.alreadyGuarded, false);
  // Same req again: same verdict, no second token/slot.
  const again = rate.guardExpensive(r1, res1, { path, json });
  assert.equal(again.ok, true); assert.equal(again.alreadyGuarded, true);
  // Different req while slot held: concurrency 429, token not consumed.
  const g2 = rate.guardExpensive(req(), res(), { path, json });
  assert.equal(g2.ok, false); assert.equal(g2.retryAfterSec, 5);
  assert.equal(sent.at(-1).code, 429);
  assert.equal(sent.at(-1).headers["retry-after"], "5");
  // Release frees the slot; second token then succeeds, third is rate-429.
  g1.release(); g1.release(); // idempotent
  const g3 = rate.guardExpensive(req(), res(), { path, json });
  assert.equal(g3.ok, true, "concurrency denial did not burn a token");
  g3.release();
  const g4 = rate.guardExpensive(req(), res(), { path, json });
  assert.equal(g4.ok, false);
  assert.match(g4.error, /rate limit: run operations are capped at 2\/min/);
  assert.ok(g4.retryAfterSec >= 1);
  // Unknown explicit group is a programmer error, not a silent pass.
  assert.throws(() => rate.guardExpensive(req(), res(), { path, group: "nope" }), TypeError);
  // Unguarded route passes through.
  assert.equal(rate.guardExpensive({ method: "GET", headers: {}, socket: {} },
    res(), { path: "/api/state" }).group, null);
});

test("guardExpensive: adopts api-guard entry instead of double-charging", () => {
  const rate = createRateLimit({ env: {
    BEAST_RATE_LIMIT_RUN_PER_MIN: "1", BEAST_RATE_LIMIT_MAX_CONCURRENT: "1" } });
  const ip = "1.2.3.4", path = "/api/artifacts/a1/edit";
  // Simulate routes-api-guard: token taken + entry registered (with a
  // spoofed header missionId, which the registry strips).
  assert.equal(rate.limiters.run.take(ip).ok, true);
  rate.inFlightByIp.set(ip, new Set());
  rate.inFlightByIp.get(ip).add({ opGroup: "run", path,
    missionId: "done-mission", startedAt: Date.now() });
  // Handler guard: bucket empty + cap full, but this request already
  // paid both — must adopt, not 429.
  const g = rate.guardExpensive(req(ip), res(), { path, json: () => assert.fail("no 429") });
  assert.equal(g.ok, true); assert.equal(g.alreadyGuarded, true);
  g.release(); // no-op: api-guard owns release on finish/close
  assert.equal([...rate.inFlightByIp.get(ip)].length, 1, "adopted entry not freed early");
  // A genuinely new request (no api-guard entry) is still capped.
  const g2 = rate.guardExpensive(req(ip), res(), { path });
  assert.equal(g2.ok, false);
});

test("per-instance leak fix: expired in-flight entries are pruned, slot reclaimed", () => {
  const rate = createRateLimit({ env: {
    BEAST_RATE_LIMIT_MAX_CONCURRENT: "1", BEAST_RATE_LIMIT_INFLIGHT_TTL_MS: "1000" } });
  const ip = "1.2.3.4";
  rate.inFlightByIp.set(ip, new Set([{ opGroup: "run", path: "/api/run-next",
    missionId: null, startedAt: Date.now() - 60_000 }])); // leaked/frozen request
  assert.equal([...rate.inFlightByIp.get(ip)].length, 0, "expired entry pruned on access");
  const g = rate.guardExpensive(req(ip), res(), { path: "/api/artifacts/a1/edit" });
  assert.equal(g.ok, true, "slot reclaimed after TTL");
  g.release();
  // Env clamps: absurd capacities cannot disable buckets.
  const clamped = createRateLimit({ env: { BEAST_RATE_LIMIT_RUN_PER_MIN: "999999999" } });
  assert.equal(clamped.limiters.run.capacity, 10_000);
  assert.equal(createRateLimit().limiters.run.capacity, 30, "no ctx/env is safe");
});

async function serve(env, store = new Store(null), fetchImpl) {
  const app = createApp({ store, env, fetchImpl });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`,
    close: () => { app.stopSupervisor?.(); app.server.close(); } };
}
const H = { "x-access-key": "k", "content-type": "application/json" };
const post = (base, path, body = {}, headers = H) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

test("H3+M5 integration: artifact edit is rate-limited; spoofed header cannot bypass concurrency", async () => {
  const store = new Store(null);
  const a = store.insert("artifacts", { name: "index.html", version: 1,
    content: "<h1>hi</h1>", summary: "v1" });
  const done = store.insert("missions", { title: "old", status: "done" });
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1",
    BEAST_RATE_LIMIT_RUN_PER_MIN: "2" }, store);
  try {
    for (let i = 0; i < 2; i++) {
      const r = await post(app.base, `/api/artifacts/${a.id}/edit`,
        { prompt: `change ${i}`, idempotencyKey: `bf3-${i}` });
      assert.equal(r.status, 201, `edit ${i} allowed`);
      await r.json();
    }
    const denied = await post(app.base, `/api/artifacts/${a.id}/edit`,
      { prompt: "change 3", idempotencyKey: "bf3-3" },
      { ...H, "x-wais-mission-id": done.id });
    assert.equal(denied.status, 429, "edit bucket binds (was unguarded)");
    assert.ok(Number(denied.headers.get("retry-after")) >= 1);
    await denied.json();
  } finally { app.close(); }

  // Concurrency: one slow wa-poll occupies the only slot; an edit (and a
  // run-next) carrying x-wais-mission-id: <done mission> must still 429.
  const slowFetch = async () => {
    await new Promise((r) => setTimeout(r, 400));
    return { ok: true, status: 200, json: async () => ({ updates: [] }) };
  };
  const app2 = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1",
    BEAST_RATE_LIMIT_MAX_CONCURRENT: "1",
    WHATSAPP_AGENT_API_KEY: "agent-key-fake-123456" }, store, slowFetch);
  try {
    const occupying = post(app2.base, "/api/whatsapp/agent/poll", { timeoutSec: 0 });
    await new Promise((r) => setTimeout(r, 80));
    const spoof = { ...H, "x-wais-mission-id": done.id };
    const edit = await post(app2.base, `/api/artifacts/${a.id}/edit`,
      { prompt: "sneak", idempotencyKey: "bf3-spoof" }, spoof);
    assert.equal(edit.status, 429, "spoofed done-mission header does not free a slot");
    await edit.json();
    const runNext = await post(app2.base, "/api/run-next", {}, spoof);
    assert.equal(runNext.status, 429);
    await runNext.json();
    assert.equal((await occupying).status, 200);
  } finally { app2.close(); }
});

test("H3 integration: previously unguarded mutations now hit the mutate bucket", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1",
    BEAST_RATE_LIMIT_MUTATE_PER_MIN: "2" });
  try {
    for (let i = 0; i < 2; i++) {
      const r = await post(app.base, "/api/settings/voice",
        { scope: "global", voice: {} });
      assert.equal(r.status, 200, `settings save ${i} allowed`);
      await r.json();
    }
    const denied = await post(app.base, "/api/settings/voice",
      { scope: "global", voice: {} });
    assert.equal(denied.status, 429);
    assert.match((await denied.json()).error, /rate limit: mutate/);
  } finally { app.close(); }
});

// Direct-handler harness for mission actions (real rate-limit ctx).
function actionHarness({ store = new Store(null), env = {}, flush } = {}) {
  if (flush) store.flush = flush;
  const rate = createRateLimit({ env: {} });
  const ctx = { store, env, fetchImpl: undefined,
    engine: { store, verifyMission: (id, o) => ({ id, ...o }),
      requeueMission: (id, o) => ({ id, ...o }) },
    broadcast: () => {}, publicMission: (m) => m && ({ id: m.id, status: m.status }),
    secHeaders: () => ({}),
    json: async (r, code, obj, headers = {}) => { r.code = code; r.obj = obj; r.headers = headers; },
    body: async (r) => r._body || {}, ...rate };
  const call = async (method, path, body = {}) => {
    const r = { method, headers: {}, socket: { remoteAddress: "1.2.3.4" }, _body: body };
    const out = Object.assign(new EventEmitter(), {});
    await handleMissionActionRoutes(ctx, r, out, new URL(path, "http://x"), path);
    out.emit("finish"); // real responses release the guard slot here
    return out;
  };
  return { store, ctx, call };
}

test("L10: orchestration approve 404 vs 409, flush failure is honest 503", async () => {
  const { store, call } = actionHarness();
  const root = store.insert("missions", { title: "orch", status: "running",
    orchestration: { state: "running", steps: [
      { n: 1, status: "done", requiresApproval: true },
      { n: 2, status: "pending", requiresApproval: true, approved: false },
    ] } });
  assert.equal((await call("POST", "/api/missions/nope/orchestration/approve",
    { step: 2, decision: "approve" })).code, 404, "missing mission");
  assert.equal((await call("POST", `/api/missions/${root.id}/orchestration/approve`,
    { step: 99, decision: "approve" })).code, 404, "missing step");
  const conflict = await call("POST", `/api/missions/${root.id}/orchestration/approve`,
    { step: 1, decision: "approve" });
  assert.equal(conflict.code, 409, "already-done step is a conflict, not 404");
  assert.match(conflict.obj.error, /already done/);
  const ok = await call("POST", `/api/missions/${root.id}/orchestration/approve`,
    { step: 2, decision: "approve" });
  assert.equal(ok.code, 200);

  const failing = actionHarness({ flush: async () => { throw new Error("pg down"); } });
  const root2 = failing.store.insert("missions", { title: "orch", status: "running",
    orchestration: { state: "awaiting_approval", steps: [
      { n: 1, status: "pending", requiresApproval: true, approved: false }] } });
  const r = await failing.call("POST", `/api/missions/${root2.id}/orchestration/approve`,
    { step: 1, decision: "approve" });
  assert.equal(r.code, 503, "flush failure not swallowed into 200");
  assert.equal(r.obj.code, "storage_flush_failed");
});

test("mission actions: verify/requeue 404 + validation, files key 503, 405s", async () => {
  const { store, call } = actionHarness();
  const m = store.insert("missions", { title: "m", status: "verify",
    antigravity: { environmentId: "env-1", interactionId: "i-1" } });
  assert.equal((await call("POST", "/api/missions/nope/verify", { pass: true })).code, 404);
  assert.equal((await call("POST", `/api/missions/${m.id}/verify`, {})).code, 400);
  assert.equal((await call("POST", `/api/missions/${m.id}/verify`, { pass: true })).code, 200);
  assert.equal((await call("POST", "/api/missions/nope/requeue", {})).code, 404);
  assert.equal((await call("POST", `/api/missions/${m.id}/requeue`,
    { modelId: 42 })).code, 400);
  assert.equal((await call("POST", `/api/missions/${m.id}/requeue`,
    { workerRepair: "yes" })).code, 400);
  assert.equal((await call("POST", `/api/missions/${m.id}/requeue`, {})).code, 200);
  // No GEMINI_API_KEY in env and none stored -> 503, not 400 (L10).
  const files = await call("GET", `/api/missions/${m.id}/files`);
  assert.equal(files.code, 503);
  assert.equal(files.obj.code, "key_not_configured");
  const wrong = await call("GET", `/api/missions/${m.id}/verify`);
  assert.equal(wrong.code, 405); assert.equal(wrong.headers.allow, "POST");
  const wrong2 = await call("POST", `/api/missions/${m.id}/files`);
  assert.equal(wrong2.code, 405); assert.equal(wrong2.headers.allow, "GET");
});
