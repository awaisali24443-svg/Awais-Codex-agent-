import { test } from "node:test";
import assert from "node:assert/strict";
import { runOrchestration, budgetCheck, extendBudgetOnResume } from "../modules/orchestration/backend.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";

test("resume extends wall/model/repair budget, progress guard caps loop", () => {
  const orch = { modelCalls: 25, repairs: 12, startedAtMs: 0,
    budget: { maxModelCalls: 25, maxWallMs: 30 * 60 * 1000, maxRepairs: 12 },
    steps: [{ status: "done" }, { status: "done" }, { status: "pending" }, { status: "pending" }, { status: "pending" }] };
  const now = () => 3 * 60 * 60 * 1000; // 3h later: old code re-blocked forever at 2/5
  assert.equal(budgetCheck(orch, { nowMs: now }).ok, false);
  const ext = extendBudgetOnResume(orch, { nowMs: now });
  assert.equal(ext.ok, true);
  assert.ok(orch.budget.maxWallMs > 30 * 60 * 1000);
  assert.ok(orch.budget.maxModelCalls > orch.modelCalls);
  assert.equal(budgetCheck(orch, { nowMs: now }).ok, true);
  // No-progress extensions eventually stop visibly instead of looping.
  let r;
  for (let i = 0; i < 6; i++) r = extendBudgetOnResume(orch, { nowMs: now });
  assert.equal(r.ok, false); assert.equal(r.reason, "no_progress_budget");
});

test("blocked team at 2/5 with exhausted budget resumes and progresses", async () => {
  const store = new Store(`/tmp/wais-resume-${Date.now()}-${Math.random()}.json`);
  const engine = new Engine(store);
  const objective = "Build a landing page website for a tailoring shop with modern design and WhatsApp order";
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  store.update("missions", mission.id, { plan: deterministicPlan({ objective, factories: FACTORIES, skills: [] }), submission: { state: "planned" } });
  const r1 = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r1.ok, true, r1.detail);
  // Simulate live state: blocked 2/5, budget spent, started 3h ago.
  const m = store.get("missions", mission.id);
  const orch = m.orchestration;
  orch.state = "blocked"; orch.startedAtMs = Date.now() - 3 * 60 * 60 * 1000;
  orch.activeMs = undefined; orch.modelCalls = 25; orch.repairs = 12;
  orch.budget = { maxModelCalls: 25, maxWallMs: 30 * 60 * 1000, maxRepairs: 12 };
  orch.steps.forEach((s, i) => { if (i >= 2) { s.status = "pending"; s.childMissionId = null; s.summary = null; s.artifactBodies = []; } });
  store.update("missions", mission.id, { orchestration: orch, status: "blocked", blockedReason: "wall-time budget exceeded" });
  const r2 = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail); // progressed, not instant re-block
  const after = store.get("missions", mission.id);
  assert.ok(after.orchestration.steps.every((s) => s.status === "done"));
  assert.ok(after.orchestration.resumeCount >= 1);
  assert.ok(after.orchestration.budget.maxWallMs > 30 * 60 * 1000);
});
