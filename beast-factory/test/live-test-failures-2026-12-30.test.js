// Live test failures 2026-12-30 (Noor Coffee): planner ladder starved
// Flash-Lite, supervisor lease expired, reclaim 504/false Done, team
// stuck 2/5, duplicate submitting card, voice confirm leftover,
// contradictory status.
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { plannerTimeoutMs, PLANNER_ATTEMPT_TIMEOUT_MS, buildPlannerPrompt } from "../modules/planner/backend.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";

const app = readAppJs();
const server = ["../src/server/planner.js", "../src/server/routes-missions.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
const orch = ["supervisor.js", "step-runner.js"].map((f) => readFileSync(new URL(`../modules/orchestration/${f}`, import.meta.url), "utf8")).join("\n");

test("planner ladder reserves time so Flash-Lite always gets a turn", () => {
  const total = 55000;
  const h = plannerTimeoutMs("hydrogen", total);
  const he = plannerTimeoutMs("helium", total - h);
  const fl = plannerTimeoutMs("flash-lite-3-5", total - h - he);
  assert.ok(h <= PLANNER_ATTEMPT_TIMEOUT_MS.hydrogen && h >= 10000, `hydrogen ${h}`);
  assert.ok(he >= 10000, `helium ${he}`);
  assert.ok(fl >= 10000, `flash-lite must not be starved, got ${fl}`);
  assert.ok(h + he + fl < total);
  assert.match(server, /plannerTimeoutMs\(modelId, remainingMs\)/);
  assert.match(server, /circuitState\(store, modelId\)\.open/); // breaker-open skipped, no burn
  assert.match(buildPlannerPrompt({ objective: "Build a shop website", factories: FACTORIES }), /5 to 8 steps/);
});

test("supervisor lease refreshed on resume and heartbeated", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const objective = "Build a landing page website for a coffee shop";
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  store.update("missions", mission.id, {
    plan: deterministicPlan({ objective, factories: FACTORIES, skills: [] }),
    submission: { state: "planned" }, status: "running",
    lease: { owner: "main-office:orchestrator", token: "old", fence: 1, claimedAt: 1, heartbeatAt: 1, expiresAt: Date.now() - 1000 },
  });
  const r = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.ok, true, r.detail);
  assert.match(orch, /engine\.heartbeat\(rootId, supervisorOwner, 600000/);
  assert.match(orch, /setInterval\(\(\) => \{[\s\S]*?main-office:orchestrator/);
  assert.match(orch, /deadlineMs = 52000/);
  assert.match(orch, /pollWindowMs = Math\.max\(3000, Math\.min\(30000, deadline - nowMs\(\) - 5000\)\)/);
});

test("finished child heals stuck step on resume (2/5 case)", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const objective = "Research and compare budget phones with sources";
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  const plan = deterministicPlan({ objective, factories: FACTORIES, skills: [] });
  store.update("missions", mission.id, { plan, submission: { state: "planned" } });
  // First run with a runner that leaves step 2 child verify but supervisor
  // "dies" (deadline) — then resume must adopt and finish, not stick.
  const r1 = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" },
    deadlineMs: 5000, nowMs: (() => { let t = Date.now(); return () => (t += 100000); })() });
  assert.equal(r1.reason, "deadline_pause");
  const r2 = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail);
  assert.equal(store.get("missions", mission.id).orchestration.state, "done");
});

test("UI: no false Done, no duplicate submitting, auto-resume, voice confirm cleared", () => {
  assert.match(app, /const finished = r\.mission\?\.status === "verify"/);
  assert.match(app, /deadline_pause.*steps_in_flight.*already_running/);
  assert.match(app, /still working.*\$\{r\.done \?\? 0\}\/\$\{r\.total\} steps done/);
  assert.match(app, /realIds\.has\(r\.missionId\)/);
  assert.match(app, /removeSubmission\(row\.id\); \/\/ real card replaces submitting card/);
  assert.match(app, /stuckRoot/);
  assert.match(app, /__orchResuming/);
  assert.match(app, /function clearVoiceConfirm/);
  assert.match(app, /voiceConfirmTimer = setTimeout/);
  assert.match(app, /Team working — \$\{done\}\/\$\{orch\.steps\.length\} steps done/);
  assert.match(server, /state: r\.state \|\| null, done: r\.done/);
});
