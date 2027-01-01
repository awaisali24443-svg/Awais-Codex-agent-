// BUGFIX3 07 — supervisor.js / boot.js / planner.js partition:
// window deadline + failure backoff, flush-failure surfacing, stop
// resurrection, tick overflow, async-submit drain when supervisor off,
// lease/archive fencing, planner shape/objective/deleted/claim guards,
// plan-note context reservation, ledger key uniqueness, boot validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../src/server/supervisor.js";
import { createPlanner, normalizePlan } from "../src/server/planner.js";
import { parsePort, startServer } from "../src/server/boot.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await sleep(25); }; // poll, not a fixed sleep: load delays must not flake
let seq = 0;
function fakeStore(missions = []) {
  const data = { missions: new Map(missions.map((m) => [m.id, m])), quotaLedger: new Map() };
  return {
    kind: "memory", degraded: false, data: { settings: {} }, flushError: null, flushes: 0,
    get: (c, id) => data[c]?.get(id),
    all: (c, f) => [...(data[c]?.values() || [])].filter(f || (() => true)),
    update: (c, id, patch) => { const cur = data[c]?.get(id); if (!cur) return null;
      Object.assign(cur, patch); return cur; },
    insert: (c, row) => { row.id = row.id || `row-${++seq}`; data[c].set(row.id, row); return row; },
    log: () => {}, save: () => {},
    refresh: async () => {},
    flush: async function () { this.flushes++; if (this.flushError) throw this.flushError; },
  };
}
const stalePlanning = (id, ageMs = 120_000) => ({ id, factory: "main-office", status: "queued",
  objective: "build it", context: "", createdAt: new Date(Date.now() - ageMs).toISOString(),
  submission: { state: "planning", at: new Date(Date.now() - ageMs).toISOString(), attempt: 0, maxAttempts: 2 } });
function supervisorCtx(store, planMission, env = {}) {
  const broadcasts = [];
  const sup = createSupervisor({ store, env, fetchImpl: async () => { throw new Error("no net"); },
    engine: { inFlight: new Set(), requeueMission: (id) => store.get("missions", id) },
    broadcast: (kind, payload) => broadcasts.push([kind, payload]),
    planMission, planningInFlight: new Set(),
    storageStatus: () => ({ ready: true, nextProbeAt: 0, error: null }),
    storageProbe: { inFlight: false, nextProbeAt: 0 },
    noteStorageError: () => {}, noteStorageOk: () => {} });
  return { sup, broadcasts };
}
const plannedVerify = (store) => async (mission) => {
  const m = store.update("missions", mission.id,
    { status: "verify", plan: { steps: [{ owner: "main-office" }] }, submission: { state: "planned" } });
  return { mission: m, plan: m.plan, replanned: true };
};

test("supervisor: ok:false candidate backs off instead of re-executing every tick", async () => {
  const store = fakeStore([stalePlanning("m1")]);
  let calls = 0;
  const { sup } = supervisorCtx(store, async (mission) => {
    calls++; return { mission, plan: null, error: "boom" }; });
  const r1 = await sup.supervisorTick();
  assert.equal(r1.ok, false); assert.equal(r1.result.reason, "planning_failed");
  const r2 = await sup.supervisorTick();
  assert.equal(calls, 1, "cooled-down candidate not re-executed");
  assert.equal(r2.reason, "failure_backoff"); assert.ok(r2.nextRetryAt > Date.now());
  sup.stopSupervisor();
});

test("supervisor: hung window times out, reports failure, next tick not starved", async () => {
  const store = fakeStore([stalePlanning("m1")]);
  const { sup } = supervisorCtx(store, () => new Promise(() => {}),
    { BEAST_SUPERVISOR_WINDOW_MS: "1000" });
  const t0 = Date.now();
  const r = await sup.supervisorTick();
  assert.equal(r.ok, false); assert.equal(r.result.reason, "window_timeout");
  assert.ok(Date.now() - t0 < 3000);
  const r2 = await sup.supervisorTick(); // cooldown, not another hung window
  assert.equal(r2.reason, "failure_backoff");
  sup.stopSupervisor();
});

test("supervisor: flush failure surfaces storage_wait and broadcasts no success", async () => {
  const store = fakeStore([stalePlanning("m1")]);
  const { sup, broadcasts } = supervisorCtx(store, plannedVerify(store));
  store.flushError = new Error("postgres down");
  const r = await sup.supervisorTick();
  assert.equal(r.ok, false); assert.equal(r.reason, "storage_wait");
  assert.equal(broadcasts.length, 0);
  sup.stopSupervisor();
});

test("supervisor: async-submit drain runs queued work even with BEAST_SUPERVISOR=off", async () => {
  const older = stalePlanning("old", 180_000), newer = stalePlanning("new", 120_000);
  const store = fakeStore([older, newer]);
  let calls = 0;
  const base = plannedVerify(store);
  const { sup } = supervisorCtx(store, async (m, o) => { calls++; return base(m, o); },
    { BEAST_SUPERVISOR: "off" });
  assert.equal(sup.supervisorEnabled(), false);
  assert.equal(sup.supervisorRunning(), false);
  await sup.supervisorTick(); // the single submit-kicked tick
  await waitFor(() => calls >= 2); // drain continuations (250ms apart)
  assert.equal(calls, 2, "both queued missions planned without a timer loop");
  assert.equal(store.get("missions", "old").status, "verify");
  sup.stopSupervisor();
});

test("supervisor: stopSupervisor during in-flight tick is not resurrected; huge tick ms clamped", async () => {
  const store = fakeStore([stalePlanning("m1")]);
  let calls = 0;
  const { sup } = supervisorCtx(store, async (mission) => {
    calls++; await sleep(60); return plannedVerify(store)(mission); },
    { BEAST_SUPERVISOR_TICK_MS: "999999999999" });
  sup.startSupervisor();
  assert.equal(sup.supervisorRunning(), true);
  await waitFor(() => calls >= 1); // tick in flight
  sup.stopSupervisor();
  assert.equal(sup.supervisorRunning(), false);
  await sleep(300);
  assert.equal(calls, 1, "no resurrected timer, no overflow busy-loop");
});

test("supervisor: archived mission never resurrected; planning-in-flight root not archived", async () => {
  const archived = { ...stalePlanning("arch"), status: "superseded", archivedAt: new Date().toISOString() };
  const store1 = fakeStore([archived]);
  let calls = 0;
  const { sup: sup1 } = supervisorCtx(store1, async () => { calls++; });
  const r = await sup1.executeMissionWindow("arch");
  assert.equal(r.reason, "nothing_due"); assert.equal(calls, 0);
  sup1.stopSupervisor();

  const now = Date.now();
  const old = { ...stalePlanning("old", 3_600_000), updatedAt: new Date(now - 3_600_000).toISOString() };
  const freshRoot = { id: "fresh", factory: "main-office", status: "running",
    createdAt: new Date(now).toISOString(), plan: { steps: [{}, {}, {}] },
    orchestration: { state: "done", steps: [] },
    lease: { owner: "w", claimedAt: now, heartbeatAt: now, expiresAt: now + 600_000 } };
  const store2 = fakeStore([old, freshRoot]);
  const ctx = { store: store2, env: {}, fetchImpl: async () => {},
    engine: { inFlight: new Set(), requeueMission: (id) => store2.get("missions", id) },
    broadcast: () => {}, planMission: async () => { throw new Error("must not plan"); },
    planningInFlight: new Set(["old"]),
    storageStatus: () => ({ ready: true, nextProbeAt: 0, error: null }),
    storageProbe: { inFlight: false, nextProbeAt: 0 },
    noteStorageError: () => {}, noteStorageOk: () => {} };
  const sup2 = createSupervisor(ctx);
  const tick = await sup2.supervisorTick({ now });
  assert.deepEqual(tick.archived, []);
  assert.equal(store2.get("missions", "old").archivedAt, undefined);
  sup2.stopSupervisor();
});

// ---- planner ----
function plannerCtx(store, env = {}, broadcast = () => {}) {
  return createPlanner({ store, env, fetchImpl: async () => { throw new Error("provider down"); },
    engine: new Engine(store), broadcast, publicMission: (m) => m, effectiveMock: () => true });
}
const insertMission = (store, patch = {}) => store.insert("missions",
  { factory: "main-office", title: "t", objective: "build a landing page", context: "",
    status: "queued", submission: { state: "planning", at: new Date().toISOString(), attempt: 0 }, ...patch });

test("planner: undefined objective, long context keeps plan summary + user text, liveThinking cleared", async () => {
  const store = new Store(null);
  const userText = "PLAN SUMMARY is a phrase the user wrote\n\n" + "x".repeat(30_000);
  const m = insertMission(store, { context: userText, liveThinking: { live: true, text: "…" } });
  const { planMission } = plannerCtx(store);
  const r = await planMission(m, { objective: undefined, context: userText });
  assert.equal(r.mission.submission.state, "planned");
  assert.equal(r.mission.liveThinking, null);
  assert.ok(r.mission.context.length <= 20_000);
  assert.match(r.mission.context, /PLAN SUMMARY \(planner:/);
  assert.match(r.mission.context, /phrase the user wrote/);
});

test("planner: deleted mission and fresh durable claim never spend", async () => {
  const store = new Store(null);
  const { planMission } = plannerCtx(store);
  const ghost = await planMission({ id: "ghost", objective: "x" }, { objective: "x" });
  assert.equal(ghost.deleted, true);
  const claimed = insertMission(store, { submission: { state: "planning",
    at: new Date().toISOString(), attempt: 1, maxAttempts: 2 } });
  const r = await planMission(claimed, { objective: claimed.objective });
  assert.equal(r.inFlight, true);
  assert.equal(store.get("missions", claimed.id).submission.attempt, 1, "claim not stolen/reset");
});

test("planner: unexpected throw after claim is retryable, not stranded fresh-planning", async () => {
  const store = new Store(null);
  const m = insertMission(store, { liveThinking: { live: true, text: "…" } });
  const { planMission } = plannerCtx(store, {}, () => { throw new Error("broadcast down"); });
  const r = await planMission(m, { objective: m.objective });
  assert.equal(r.retryable, true);
  const after = store.get("missions", m.id);
  assert.equal(after.liveThinking, null);
  assert.equal(after.submission.state, "planning");
  assert.ok(Date.now() - Date.parse(after.submission.at) > 65_000, "claim backdated for stale-replan");
});

test("planner: malformed plan normalized / falls back", () => {
  const fb = () => ({ steps: [{ owner: "main-office" }], summary: "fb",
    planner: { used: "deterministic", fallbacks: [] }, skills: [] });
  assert.equal(normalizePlan(null, fb).summary, "fb");
  assert.equal(normalizePlan({ steps: "nope" }, fb).summary, "fb");
  const ok = normalizePlan({ steps: [{ owner: "code" }, null], summary: 42 }, fb);
  assert.equal(ok.steps.length, 1); assert.equal(ok.summary, "");
  assert.equal(ok.planner.used, "hydrogen"); assert.deepEqual(ok.planner.fallbacks, []);
});

test("planner: ledger idempotency keys unique per attempt even when seq collides", async () => {
  const store = new Store(null);
  const m = insertMission(store);
  const planner = createPlanner({ store, env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: async () => { throw new Error("provider down"); },
    engine: new Engine(store), broadcast: () => {}, publicMission: (x) => x,
    effectiveMock: () => false });
  const r = await planner.planMission(m, { objective: m.objective });
  assert.equal(r.mission.submission.state, "planned", "deterministic fallback after provider failure");
  const rows = store.all("quotaLedger");
  assert.ok(rows.length >= 1);
  const keys = rows.map((row) => row.idempotencyKey);
  assert.equal(new Set(keys).size, keys.length, `unique keys: ${keys.join(",")}`);
  for (const k of keys) assert.match(k, /^quota:planner:.+:.+:.+/);
});

// ---- boot ----
test("boot: parsePort validates", () => {
  assert.equal(parsePort(undefined), 4173);
  assert.equal(parsePort("8080"), 8080);
  assert.equal(parsePort("0"), 0);
  assert.throws(() => parsePort("abc"), /invalid PORT/);
  assert.throws(() => parsePort("99999"), /invalid PORT/);
  assert.throws(() => parsePort("-1"), /invalid PORT/);
  assert.throws(() => parsePort("3.5"), /invalid PORT/);
});

test("boot: listen error is fatal-clear; shutdown stops supervisor and flushes", async () => {
  let exits = [], stopped = 0, flushed = 0;
  const fakeApp = () => {
    const handlers = {};
    return { server: { once: (ev, fn) => { handlers[ev] = fn; },
        listen: (port, cb) => { handlers.error?.(Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" })); },
        close: (cb) => cb(), address: () => ({ port: 0 }) },
      store: { flush: async () => { flushed++; } },
      startSupervisor: () => {}, stopSupervisor: () => { stopped++; } };
  };
  startServer({ env: { PORT: "4173" }, createAppImpl: fakeApp,
    exit: (c) => exits.push(c), signals: false });
  assert.deepEqual(exits, [1]); assert.equal(stopped, 1);

  exits = []; stopped = 0;
  const okApp = () => ({ server: { once: () => {}, listen: (port, cb) => cb(),
      close: (cb) => cb(), address: () => ({ port: 4173 }) },
    store: { flush: async () => { flushed++; } },
    startSupervisor: () => {}, stopSupervisor: () => { stopped++; } });
  const { shutdown } = startServer({ env: { PORT: "4173", NODE_ENV: "production", BEAST_MOCK: "1" },
    createAppImpl: okApp, exit: (c) => exits.push(c), signals: false });
  await shutdown("SIGTERM");
  assert.deepEqual(exits, [0]); assert.equal(stopped, 1); assert.equal(flushed, 1);
});
