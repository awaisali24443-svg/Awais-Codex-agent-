import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDag, readySteps, handoffContext, runOrchestration, ORCH_CAPS } from "./backend.js";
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
