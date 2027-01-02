// Integration-4: heartbeatIdempotency wired into long-running paths,
// pauseLease explicit nextResumeStartedAt stamp, supervisor tick adopts
// ensureStudioProjectsForFinishedRoots (removed from GET /api/state).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { backoffDue, BACKOFF_CAP_MS } from "../modules/supervisor/backend.js";
import { createSupervisor } from "../src/server/supervisor.js";
import {
  claimIdempotency, confirmIdempotency, completeIdempotency,
  withIdempotencyHeartbeat, IDEMPOTENCY_PENDING_STALE_MS as STALE,
  IDEMPOTENCY_HEARTBEAT_MS,
} from "../modules/reliability/backend.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const row = (store, id) => store.data.idempotencyKeys.find((r) => r.id === id);
const backdate = (store, id, msAgo) => {
  const r = row(store, id);
  r.createdAt = new Date(Date.now() - msAgo).toISOString();
  r.confirmedAt = r.createdAt;
  return r;
};

test("heartbeat interval is well inside the stale window", () => {
  assert.ok(IDEMPOTENCY_HEARTBEAT_MS > 0 && IDEMPOTENCY_HEARTBEAT_MS * 2 < STALE);
});

test("withIdempotencyHeartbeat renews a claim that would otherwise go stale mid-run", async () => {
  const store = new Store(null);
  const a = claimIdempotency(store, { key: "k", scope: "run-next", payload: {} });
  await confirmIdempotency(store, a);
  backdate(store, a.record.id, STALE - 40); // 40ms from reclaimable
  const out = await withIdempotencyHeartbeat(store, a, async () => { await sleep(120); return "done"; },
    { intervalMs: 15 });
  assert.equal(out, "done");
  // Still ours: a competitor cannot reclaim after the long run.
  assert.throws(() => claimIdempotency(store, { key: "k", scope: "run-next", payload: {} }),
    (e) => e.code === "idempotency_in_flight");
  assert.ok(Date.parse(row(store, a.record.id).confirmedAt) > Date.now() - 1000);
});

test("ownership lost mid-run (reclaimer completed) throws instead of returning success", async () => {
  const store = new Store(null);
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  await confirmIdempotency(store, a);
  await assert.rejects(
    withIdempotencyHeartbeat(store, a, async () => {
      backdate(store, a.record.id, STALE + 1000); // hung past window
      const b = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
      await confirmIdempotency(store, b);
      completeIdempotency(store, b.record, { ok: "B" });
      await sleep(60); // let a beat observe the loss
      return "A";
    }, { intervalMs: 15 }),
    (e) => e.code === "idempotency_ownership_lost" && e.statusCode === 409);
});

test("transient storage_wait beat is not fatal; keyless claim passes through", async () => {
  const store = new Store(null);
  const a = claimIdempotency(store, { key: "k", scope: "run", payload: {} });
  await confirmIdempotency(store, a);
  store.degraded = true; // beats now fail storage_wait
  const out = await withIdempotencyHeartbeat(store, a, async () => { await sleep(50); return 42; },
    { intervalMs: 15 });
  assert.equal(out, 42);
  store.degraded = false;
  assert.equal(await withIdempotencyHeartbeat(store, { record: null }, async () => "free"), "free");
  assert.equal(await withIdempotencyHeartbeat(store, null, async () => "free2"), "free2");
});

test("long-running routes are wired through the heartbeat wrapper", () => {
  const src = (f) => readFileSync(new URL(`../src/server/${f}`, import.meta.url), "utf8");
  const count = (f) => (src(f).match(/withIdempotencyHeartbeat\(store,/g) || []).length;
  assert.equal(count("routes-missions.js"), 2, "runOrchestration + runNext");
  assert.equal(count("routes-projects.js"), 4, "pipeline + github-push + repo-edit + pr-review");
  assert.equal(count("routes-factories-team.js"), 3, "factory route + team execute x2");
  assert.equal(count("routes-artifacts.js"), 1, "deploy/rollback");
});

test("pauseLease stamps explicit nextResumeStartedAt (awaiting_approval pause)", async () => {
  const store = new Store(null);
  const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "main-office", title: "deploy site", objective: "Build and deploy website" });
  store.update("missions", mission.id, { plan: { goal: "g", summary: "s", checks: [], risks: [], skills: [], steps: [
    { title: "Build page", owner: "code", detail: "build index", check: "page exists" },
    { title: "Deploy to production", owner: "deploy", detail: "publish", check: "live" },
  ] }, submission: { state: "planned" } });
  const before = Date.now();
  const r = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.state, "awaiting_approval", r.detail);
  const m = store.get("missions", mission.id);
  const startedAt = Date.parse(m.orchestration.nextResumeStartedAt);
  const resumeAt = Date.parse(m.orchestration.nextResumeAt);
  assert.ok(Number.isFinite(startedAt), "nextResumeStartedAt stamped");
  assert.ok(startedAt >= before - 1000 && startedAt <= Date.now() + 1000);
  assert.ok(startedAt <= resumeAt, "anchor never after resume time");
  assert.equal(m.orchestration.nextResumeReason, "awaiting_approval");
  assert.ok(m.lease.expiresAt < Date.now(), "lease shortened/expired for immediate resume");
});

test("backoffDue: explicit stamp is authoritative over later updatedAt bumps", () => {
  const now = Date.now();
  const m = { status: "running", updatedAt: new Date(now).toISOString(), // unrelated later write
    lease: { heartbeatAt: now },
    orchestration: { nextResumeAt: new Date(now + 3600_000).toISOString(),
      nextResumeStartedAt: new Date(now - BACKOFF_CAP_MS - 1000).toISOString() } };
  assert.equal(backoffDue(m, now, { stuck: true }), true, "cap elapsed since explicit stamp");
  // Fresh explicit stamp is honoured even if inferred anchors are old.
  m.orchestration.nextResumeStartedAt = new Date(now - 1000).toISOString();
  m.updatedAt = new Date(now - 3600_000).toISOString(); m.lease.heartbeatAt = now - 3600_000;
  assert.equal(backoffDue(m, now, { stuck: true }), false);
  // Corrupt/future explicit stamp falls back to inferred anchors (fail safe).
  m.orchestration.nextResumeStartedAt = new Date(now + 60_000).toISOString();
  assert.equal(backoffDue(m, now, { stuck: true }), true, "old inferred anchors still apply");
});

// --- supervisor tick studio-project heal ---
let seq = 0;
function fakeStore(missions = []) {
  const data = { missions: new Map(missions.map((m) => [m.id, m])),
    projects: new Map(), artifacts: new Map(), quotaLedger: new Map() };
  return {
    kind: "memory", degraded: false, data: { settings: {} }, flushes: 0,
    get: (c, id) => data[c]?.get(id),
    all: (c, f) => [...(data[c]?.values() || [])].filter(f || (() => true)),
    update: (c, id, patch) => { const cur = data[c]?.get(id); if (!cur) return null;
      Object.assign(cur, patch); return cur; },
    insert: (c, rowIn) => { rowIn.id = rowIn.id || `row-${++seq}`; data[c].set(rowIn.id, rowIn); return rowIn; },
    log: () => {}, save: () => {}, refresh: async () => {},
    flush: async function () { this.flushes++; },
    _data: data,
  };
}
function supervisorCtx(store) {
  const broadcasts = [];
  const sup = createSupervisor({ store, env: {}, fetchImpl: async () => { throw new Error("no net"); },
    engine: { inFlight: new Set(), requeueMission: (id) => store.get("missions", id) },
    broadcast: (kind, payload) => broadcasts.push([kind, payload]),
    planMission: async () => { throw new Error("must not plan"); }, planningInFlight: new Set(),
    storageStatus: () => ({ ready: true, nextProbeAt: 0, error: null }),
    storageProbe: { inFlight: false, nextProbeAt: 0 },
    noteStorageError: () => {}, noteStorageOk: () => {} });
  return { sup, broadcasts };
}
const finishedRoot = (id) => ({ id, factory: "main-office", status: "verify", title: "Studio task",
  objective: "build it", evidence: { summary: "done" }, projectId: null,
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  updatedAt: new Date(Date.now() - 60_000).toISOString() });

test("supervisor tick heals studio projects for finished roots, idempotently", async () => {
  const store = fakeStore([finishedRoot("root1")]);
  const { sup, broadcasts } = supervisorCtx(store);
  const r = await sup.supervisorTick();
  assert.equal(r.ok, true);
  assert.equal(r.studioProjects.length, 1);
  const project = store.get("projects", r.studioProjects[0]);
  assert.equal(project.kind, "studio");
  assert.equal(project.rootMissionId, "root1");
  assert.equal(store.get("missions", "root1").projectId, null,
    "root stays a board card; project links via rootMissionId");
  assert.ok(store.flushes >= 1, "heal flushed even with no candidate");
  assert.ok(broadcasts.some(([, p]) => p.reason === "studio_projects_linked"));
  const r2 = await sup.supervisorTick();
  assert.deepEqual(r2.studioProjects, [], "second tick is a no-op");
  assert.equal(store.all("projects").length, 1, "no duplicate project");
  sup.stopSupervisor();
});

test("supervisor tick does not heal on degraded storage", async () => {
  const store = fakeStore([finishedRoot("root1")]);
  store.degraded = true;
  const { sup } = supervisorCtx(store);
  const r = await sup.supervisorTick();
  assert.equal(r.reason, "storage_wait");
  assert.equal(store.all("projects").length, 0);
  assert.equal(store.get("missions", "root1").projectId, null);
  sup.stopSupervisor();
});
