import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDag, readySteps, handoffContext, runOrchestration, ORCH_CAPS } from "./backend.js";
import { findDagCycle, assertAcyclicDag } from "./dag.js";
import { runStep, CLAIM_WAIT_MAX } from "./step-runner.js";
import { Store } from "../storage/backend.js";
import { Engine } from "../missions/backend.js";
import { runMission } from "../workers/backend.js";
import { deterministicPlan } from "../planner/backend.js";
import { FACTORIES } from "../factories/registry.js";

const tmp = () => new Store(`/tmp/wais-orch-${Date.now()}-${Math.random()}.json`);
const plan = (steps) => ({ goal: "g", summary: "s", steps, checks: [], risks: [], skills: [] });
const step = (owner, title, extra = {}) => ({ title, owner, detail: `do ${title}`, check: `${title} done`, ...extra });

test("dag: sequential default, parallel research+design, qa gate appended", () => {
  const steps = buildDag(plan([
    step("main-office", "Scope"), step("research", "Research market"),
    step("design", "Design layout"), step("code", "Build app"), step("main-office", "Report"),
  ]), "build app");
  assert.deepEqual(steps[1].dependsOn, [1]);
  assert.deepEqual(steps[2].dependsOn, [1]); // parallel with research
  assert.deepEqual(steps[3].dependsOn, [3]);
  const qa = steps.at(-1);
  assert.equal(qa.owner, "qa"); assert.equal(qa.gate, "qa");
  assert.ok(qa.dependsOn.includes(4));
});

test("dag: explicit dependsOn wins, security gate for sensitive", () => {
  const steps = buildDag(plan([
    step("code", "Build login", { dependsOn: [] }), step("qa", "Verify", { dependsOn: [1] }),
  ]), "build login with password auth");
  assert.deepEqual(steps[0].dependsOn, []);
  assert.equal(steps.at(-1).owner, "security");
});

test("handoff carries dependency evidence only", () => {
  const steps = buildDag(plan([step("research", "Research"), step("code", "Build")]));
  steps[0].status = "done"; steps[0].summary = "market facts"; steps[0].artifacts = ["notes.md"];
  const ctx = handoffContext({ objective: "build shop" }, steps[1], steps);
  assert.match(ctx, /HANDOFF FROM PREVIOUS AGENTS/);
  assert.match(ctx, /market facts/);
  assert.match(ctx, /Do ONLY your step/);
});

async function rootWithPlan(engine, store, objective) {
  const { mission } = engine.createMission({ factory: "main-office", title: objective.slice(0, 80), objective });
  const p = deterministicPlan({ objective, factories: FACTORIES, skills: [] });
  store.update("missions", mission.id, { plan: p, submission: { state: "planned" } });
  return store.get("missions", mission.id);
}

test("e2e mock: big build task dispatched to agents, qa cross-check, evidence aggregated", async () => {
  const store = tmp(); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store, "Build a landing page website for a tailoring shop with modern design and WhatsApp order");
  const r = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.state, "done");
  const after = store.get("missions", root.id);
  assert.equal(after.status, "verify");
  assert.ok(after.orchestration.steps.length >= 5);
  assert.ok(after.orchestration.steps.every((s) => s.status === "done"));
  const owners = new Set(after.orchestration.steps.map((s) => s.owner));
  assert.ok(owners.has("code") && owners.has("qa"));
  const children = store.all("missions", (m) => m.parentMissionId === root.id);
  assert.ok(children.length >= 4); // main-office steps deterministic, no model child
  assert.ok(children.some((c) => /HANDOFF/.test(c.context)));
  // Bodies live in registry under root (preview/download); evidence
  // artifacts are strings+refs — objects rendered "[object Object]".
  assert.ok(after.evidence.artifacts.every((a) => typeof a === "string"));
  assert.ok(store.all("artifacts", (a) => a.missionId === root.id)
    .some((a) => a.name === "index.html" && /<h1[\s>]/.test(a.content || "")));
  const events = store.all("missionEvents", (e) => e.missionId === root.id);
  assert.ok(events.some((e) => e.type === "orchestration_done"));
  assert.ok(events.some((e) => e.type === "orchestration_step_dispatched"));
});

test("repair capped: failing step retries then visible block, done steps kept on resume", async () => {
  const store = tmp(); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store, "Research and compare budget phones with sources");
  let calls = 0;
  const failing = async (eng, claimed) => {
    calls++;
    if (claimed.factory === "research") { eng.blockMission(claimed.id, "boom defect"); return { ok: false, reason: "blocked", detail: "boom defect" }; }
    return runMission(eng, claimed, { env: { BEAST_MOCK: "1" } });
  };
  const r = await runOrchestration(engine, root.id, { runMission: failing, env: { BEAST_MOCK: "1" } });
  assert.equal(r.ok, false); assert.equal(r.state, "blocked");
  assert.match(r.detail, /failed after 3 attempt/);
  assert.match(r.detail, /boom defect/);
  const after = store.get("missions", root.id);
  assert.equal(after.status, "blocked");
  assert.ok(after.orchestration.steps[0].status === "done"); // scope kept
  // Resume with working runner: done step not rerun, orchestration completes.
  const r2 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail);
  assert.equal(store.get("missions", root.id).orchestration.steps[0].attempts, 1);
});

test("deadline pause is resumable, not silent failure", async () => {
  const store = tmp(); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store, "Build a dashboard app for clinic appointments");
  let t = Date.now();
  const r = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" },
    deadlineMs: 5000, nowMs: () => (t += 100000) });
  assert.equal(r.state, "running"); assert.equal(r.reason, "deadline_pause");
  const r2 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail);
});

test("caps exported sane", () => {
  assert.ok(ORCH_CAPS.maxParallel <= 3 && ORCH_CAPS.repairCap === 2);
  assert.equal(readySteps(buildDag(plan([step("code", "Build")]))).length, 1);
});

// ---- DAG cycle / step-runner deadlock regressions ---------------------------

test("dag: brief step before scope does not cycle (research -> scope -> code)", () => {
  // Regression: research was rewired onto the later scope step while
  // scope was rewired onto research — a 1<->2 cycle, readySteps empty,
  // orchestration deadlocked before dispatching anything.
  const steps = buildDag(plan([
    step("research", "Research market"), step("main-office", "Scope"),
    step("code", "Build app"), step("main-office", "Report"),
  ]), "build app");
  assert.equal(findDagCycle(steps), null);
  assert.deepEqual(steps[0].dependsOn, []); // not rewired forward onto scope
  assert.deepEqual(steps[1].dependsOn, [1]);
  assert.deepEqual(readySteps(steps).map((s) => s.n), [1]);
  // Progress guarantee: repeatedly completing ready steps drains the DAG.
  let guard = 0;
  while (!steps.every((s) => s.status === "done") && guard++ < 20) {
    const ready = readySteps(steps);
    assert.ok(ready.length, "some step is always ready until all are done");
    for (const s of ready) s.status = "done";
  }
  assert.ok(steps.every((s) => s.status === "done"));
});

test("dag: cyclic graph is detected with a clear named error", () => {
  const cyclic = [
    { n: 1, owner: "research", title: "Research market", dependsOn: [2], status: "pending" },
    { n: 2, owner: "main-office", title: "Scope", dependsOn: [1], status: "pending" },
    { n: 3, owner: "code", title: "Build app", dependsOn: [2], status: "pending" },
  ];
  assert.deepEqual(findDagCycle(cyclic), [1, 2, 1]);
  assert.throws(() => assertAcyclicDag(cyclic), (e) =>
    e.code === "dag_cycle" && /DAG cycle detected/.test(e.message)
    && /step 1 \(research/.test(e.message) && /step 2 \(main-office/.test(e.message)
    && /deadlock/.test(e.message));
  // Self-dependency is a cycle too; an acyclic graph passes through.
  assert.deepEqual(findDagCycle([{ n: 1, owner: "code", title: "Build", dependsOn: [1] }]), [1, 1]);
  const fine = buildDag(plan([step("research", "Research"), step("code", "Build")]));
  assert.equal(findDagCycle(fine), null);
  assert.equal(assertAcyclicDag(fine), fine);
});

test("dag: explicit dependsOn survives gate/report rewiring; fractional deps dropped", () => {
  const steps = buildDag(plan([
    step("code", "Build app", { dependsOn: [] }),
    step("design", "Design layout", { dependsOn: [1, 1.5, 99] }),
    step("qa", "Verify build", { dependsOn: [1] }),
    step("main-office", "Report", { dependsOn: [1] }),
  ]), "build app");
  assert.deepEqual(steps[1].dependsOn, [1]); // 1.5 names no step, 99 is forward
  assert.deepEqual(steps[2].dependsOn, [1]); // gate not rewired onto design (2)
  assert.deepEqual(steps[3].dependsOn, [1]); // report not rewired onto all prior
  assert.equal(findDagCycle(steps), null);
});

function stepHarness(childPatch = {}, stepPatch = {}) {
  const store = new Store(null); const engine = new Engine(store);
  const { mission: root } = engine.createMission(
    { factory: "main-office", title: "root", objective: "research phones" });
  const { mission: child } = engine.createMission(
    { factory: "research", title: "Step 1: Research", objective: "research",
      parentMissionId: root.id, rootMissionId: root.id });
  if (Object.keys(childPatch).length) store.update("missions", child.id, childPatch);
  const steps = buildDag(plan([step("research", "Research options")]), "research phones");
  const st = steps[0];
  Object.assign(st, { attempts: 1, resumeChildId: child.id, childMissionId: child.id }, stepPatch);
  const orch = { steps, skillsLoaded: [], leases: [], modelCalls: 0, repairs: 0, spans: [], checkpoints: [] };
  const events = [];
  const opts = (runMission) => ({ runMission, env: {},
    event: (type, detail) => events.push({ type, ...detail }), save: () => {} });
  return { store, engine, root, child, st, orch, events, opts };
}

test("step-runner: resumed blocked non-recovery child repairs then fails, never claim_wait", async () => {
  // Regression: blocked child is not recovery-eligible, claimMission
  // returned null every window, step claim_wait-looped forever.
  const { store, engine, root, st, orch, events, opts } = stepHarness(
    { status: "blocked", blockedReason: "boom defect", requestCount: 1, providerFailure: null });
  let calls = 0;
  const failing = async (eng, claimed) => {
    calls++;
    store.update("missions", claimed.id,
      { status: "blocked", blockedReason: "boom defect", lease: null });
    return { ok: false, reason: "blocked", detail: "boom defect" };
  };
  const r = await runStep(engine, root, orch, st, opts(failing));
  assert.notEqual(r?.reason, "claim_wait");
  assert.equal(st.status, "failed"); // capped repair path terminated visibly
  assert.match(st.error, /boom defect/);
  assert.equal(calls, 2); // resumed child not re-run; two fresh repair children
  assert.ok(events.some((e) => e.type === "orchestration_step_resume_terminal"));
});

test("step-runner: requeue throw is surfaced and routed to provider wait, not swallowed", async () => {
  const { engine, root, st, orch, opts } = stepHarness(
    { status: "blocked", blockedReason: "model request failed: Gemini API 503 high demand",
      requestCount: 2, providerFailure: { kind: "503" }, nextRetryAt: null });
  engine.requeueMission = () => { throw new Error("requeue exploded"); };
  let calls = 0;
  const r = await runStep(engine, root, orch, st,
    opts(async () => { calls++; return { ok: true }; }));
  assert.equal(r.waiting, true);
  assert.equal(r.reason, "provider_wait"); // bounded provider path, not claim_wait
  assert.match(st.error, /requeue failed: requeue exploded/);
  assert.equal(calls, 0); // non-claimable child never dispatched
});

test("step-runner: provider child at retry cap fails visibly instead of waiting", async () => {
  const { engine, root, st, orch, opts } = stepHarness(
    { status: "failed", blockedReason: "model request failed: Gemini API 503 high demand",
      requestCount: 6, providerFailure: { kind: "503" } },
    { providerAttempts: 6 });
  const r = await runStep(engine, root, orch, st,
    opts(async () => { throw new Error("must not run"); }));
  assert.notEqual(r?.waiting, true);
  assert.equal(st.status, "failed");
});

test("step-runner: claim_wait is bounded — starved child fails visibly, child preserved", async () => {
  const { store, engine, root, child, st, orch, opts } = stepHarness(
    { status: "queued" }, { attempts: 0 });
  for (let i = 0; i < 3; i++) { // fill the parallel cap with live leases
    const { mission } = engine.createMission({ factory: "code", title: `stale ${i}`, objective: "x" });
    store.update("missions", mission.id, { status: "running",
      lease: { owner: "other", token: `t${i}`, fence: 1, claimedAt: Date.now(),
        heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 } });
  }
  let calls = 0;
  const never = async () => { calls++; return { ok: true }; };
  const r1 = await runStep(engine, root, orch, st, opts(never));
  assert.equal(r1.reason, "claim_wait");
  assert.equal(r1.delayMs, 15000);
  assert.equal(st.status, "pending");
  assert.equal(st.attempts, 0); // wait does not spend the attempt
  assert.equal(st.claimWaits, 1);
  // Simulate the remaining supervisor windows exhausting the budget.
  st.claimWaits = CLAIM_WAIT_MAX;
  const r2 = await runStep(engine, root, orch, st, opts(never));
  assert.notEqual(r2?.waiting, true);
  assert.equal(st.status, "failed");
  assert.match(st.error, /could not be claimed after \d+ waits/);
  assert.match(st.error, /instead of waiting forever/);
  assert.equal(st.resumeChildId, child.id); // same child kept for manual Run
  assert.equal(st.claimWaits, 0); // fresh budget on manual resume
  assert.equal(calls, 0);
});

test("step-runner: stable dedupe key (no provider counter) + confirm gate before claim", async () => {
  const { store, engine, root, st, orch, opts } = stepHarness({}, { attempts: 0, providerAttempts: 3, resumeChildId: null, childMissionId: null });
  let confirmed = 0; const orig = engine.confirmMissionDedupe.bind(engine);
  engine.confirmMissionDedupe = async (id) => { confirmed++; return orig(id); };
  let calls = 0;
  const ok = async (eng, claimed) => { calls++;
    store.update("missions", claimed.id, { status: "verify", lease: null,
      evidence: { summary: "done", artifacts: [], evidence: [], status: "done" } });
    return { ok: true }; };
  await runStep(engine, root, orch, st, opts(ok));
  const children = store.all("missions", (m) => m.parentMissionId === root.id && m.idempotencyKey?.startsWith("orch:"));
  assert.equal(children.length, 1);
  assert.equal(children[0].idempotencyKey, `orch:${root.id}:step1:attempt1`);
  assert.equal(confirmed, 1); assert.equal(calls, 1); assert.equal(st.status, "done");
});
