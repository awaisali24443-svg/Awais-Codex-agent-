import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine, runningWorkCount, recoveryEligible } from "../modules/missions/backend.js";
import { archiveStaleRoots, selectSupervisorCandidate } from "../modules/supervisor/backend.js";
import { pollAntigravityMission, sandboxStale } from "../modules/workers/backend.js";

const env = { GEMINI_API_KEY: "test-key-not-real" };

function rootWithChild(engine, store, { title, createdAgoMs, childPatch = {}, rootPatch = {} }) {
  const now = Date.now();
  const at = new Date(now - createdAgoMs).toISOString();
  const { mission: root } = engine.createMission({ factory: "main-office", title, objective: "build" });
  const { mission: child } = engine.createMission({ factory: "code", title: `${title} step`, objective: "build",
    parentMissionId: root.id, rootMissionId: root.id });
  Object.assign(store.get("missions", root.id), { createdAt: at, updatedAt: at });
  Object.assign(store.get("missions", child.id), { createdAt: at, updatedAt: at });
  store.update("missions", root.id, { status: "running", statusAt: at,
    plan: { steps: [{ n: 1, owner: "code", title: "Build" }] },
    orchestration: { state: "running", steps: [{ n: 1, owner: "code", status: "running" }] },
    lease: { owner: "main-office:orchestrator:old", token: "t", claimedAt: now - createdAgoMs,
      heartbeatAt: now - createdAgoMs, expiresAt: now - 1000 }, ...rootPatch });
  store.update("missions", child.id, { status: "running", statusAt: at, ...childPatch });
  return { root: store.get("missions", root.id), child: store.get("missions", child.id) };
}

test("archive: lease-dead old root with future nextResumeAt archives once fresh root exists", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const { root: old } = rootWithChild(engine, store, { title: "old chai", createdAgoMs: 32 * 60000,
    rootPatch: { orchestration: { state: "running", nextResumeAt: new Date(now + 3600000).toISOString(),
      steps: [{ n: 1, owner: "code", status: "running" }] } },
    childPatch: { lease: { owner: "w", token: "t", claimedAt: now - 180000, heartbeatAt: now - 180000, expiresAt: now - 1000 },
      antigravity: { interactionId: "int-old", status: "running", polls: 45,
        lastPolledAt: new Date(now - 180000).toISOString() } } });
  const { mission: fresh } = engine.createMission({ factory: "main-office", title: "fresh chai", objective: "build fresh" });
  const archived = archiveStaleRoots(store, { now });
  assert.deepEqual(archived, [old.id], "future wait stamp must not fake activity");
  assert.equal(store.get("missions", old.id).status, "superseded");
  assert.ok(store.get("missions", old.id).archivedAt);
  assert.equal(store.get("missions", fresh.id).status, "queued");
});

test("supervisor: fresh root beats older stale-sandbox roots", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  rootWithChild(engine, store, { title: "old sandbox", createdAgoMs: 3600000,
    childPatch: { lease: { owner: "w", token: "t", claimedAt: now - 300000, heartbeatAt: now - 300000, expiresAt: now - 1000 },
      antigravity: { interactionId: "int-old", status: "running", polls: 45,
        lastPolledAt: new Date(now - 300000).toISOString() } } });
  const { root: fresh } = rootWithChild(engine, store, { title: "fresh chai", createdAgoMs: 60000,
    childPatch: { status: "queued", lease: null } });
  const cand = selectSupervisorCandidate(store.all("missions"), { now });
  assert.equal(cand.mission.id, fresh.id, "fresh step claim must not starve behind old sandbox polls");
});

test("claim cap: actively-polled sandbox leases do not block fresh step-3 child", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  for (let i = 0; i < 3; i++) {
    const { mission } = engine.createMission({ factory: "code", title: `old sandbox ${i}`, objective: "build" });
    store.update("missions", mission.id, { status: "running",
      lease: { owner: "poller", token: "t", claimedAt: now, heartbeatAt: now, expiresAt: now + 600000 },
      antigravity: { interactionId: `int-${i}`, status: "running", polls: 45,
        lastPolledAt: new Date(now).toISOString() } });
  }
  assert.equal(runningWorkCount(store.all("missions"), now), 0,
    "sandbox polling is not model work and must not fill the cap");
  const { mission: freshChild } = engine.createMission({ factory: "design", title: "Step 3", objective: "design" });
  const claimed = engine.claimMission(freshChild.id, "main-office:orch-3");
  assert.ok(claimed, "fresh child claims despite 3 old sandbox polls");
  assert.equal(claimed.status, "running");
});

test("sandbox stale: 45 checks with no progress times out into provider fallback", async () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const { mission } = engine.createMission({ factory: "code", title: "stuck sandbox", objective: "build", modelId: "antigravity" });
  const started = new Date(now - 15 * 60000).toISOString();
  store.update("missions", mission.id, { status: "running", requestCount: 1,
    requests: [{ n: 1, at: started, modelId: "antigravity" }],
    lease: { owner: "w", token: "t", claimedAt: now - 900000, heartbeatAt: now - 900000, expiresAt: now - 1000 },
    antigravity: { interactionId: "int-stuck", environmentId: "env-1", status: "running",
      stepsCount: 2, stepTypes: {}, polls: 45, startedAt: started, lastProgressAt: started,
      lastPolledAt: new Date(now - 60000).toISOString() } });
  assert.equal(sandboxStale(store.get("missions", mission.id), now, env)?.reason, "no_progress");
  const fetchImpl = async () => ({ ok: true, status: 200,
    json: async () => ({ id: "int-stuck", environment_id: "env-1", status: "running",
      steps: [{ type: "code_execution" }, { type: "code_execution" }] }) });
  const r = await pollAntigravityMission(engine, mission.id, { env, fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "sandbox_stale_timeout");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "blocked");
  assert.equal(m.providerFailure.kind, "timeout");
  assert.match(m.blockedReason, /stale timeout/);
  assert.equal(recoveryEligible(m), true, "bounded ladder can rotate to text fallback, no manual Reclaim");
  const rq = engine.requeueMission(m.id);
  assert.equal(rq.antigravity, null, "fallback starts clean, dead interaction not re-polled");
});

test("sandbox stale: recent progress is not abandoned", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const { mission } = engine.createMission({ factory: "code", title: "progressing", objective: "build", modelId: "antigravity" });
  store.update("missions", mission.id, { status: "running", requestCount: 1,
    antigravity: { interactionId: "int-ok", status: "running", stepsCount: 5, polls: 45,
      startedAt: new Date(now - 15 * 60000).toISOString(),
      lastProgressAt: new Date(now - 60000).toISOString(),
      lastPolledAt: new Date(now).toISOString() } });
  assert.equal(sandboxStale(store.get("missions", mission.id), now, env), null);
});
