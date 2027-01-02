import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyEffort, dispatchPacket, validateDispatch, validateReturnPacket,
  preStepHook, checkPermission, selectWave, executableChecks, budgetCheck,
  rollbackToCheckpoint, makeCheckpoint, scoreGolden, GOLDEN_EVALS,
  memoryTiers, adversarialVerifierBrief } from "../modules/orchestration/gaps.js";
import { buildDag, runOrchestration, approveOrchestrationStep } from "../modules/orchestration/backend.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runMission } from "../modules/workers/backend.js";

test("gaps: effort scaling trivial/standard/complex", () => {
  assert.equal(classifyEffort("hi", { steps: [{}] }).tier, "trivial");
  // One-page build gets its own tier — same parallelism/QA as standard,
  // tighter model-call cap (12 vs 15). The old flat 8 was exhausted
  // mid-repair on fresh chai/bakery tasks (build+QA+2 gate-repair
  // rounds with QA reruns+retries legitimately exceeds 8), blocking
  // at 8/8 until a manual Resume; 12 covers the bounded legit path.
  const simple = classifyEffort("Build landing page website", { steps: [{},{},{},{}] });
  assert.equal(simple.tier, "simple-one-page");
  assert.equal(simple.maxModelCalls, 12); assert.equal(simple.qa, true);
  assert.equal(classifyEffort("Build internal reporting tool", { steps: [{},{},{},{}] }).tier, "standard");
  assert.equal(classifyEffort("Build SaaS with payment auth", { steps: [{},{},{},{}] }).tier, "complex");
});
test("gaps: typed contracts validate loudly", () => {
  const steps = buildDag({ steps: [{ title: "Build", owner: "code", detail: "d", check: "c" }] }, "build");
  const p = dispatchPacket({ id: "r1" }, steps[0], steps);
  assert.equal(validateDispatch(p).ok, true);
  assert.equal(validateDispatch({}).ok, false);
  assert.equal(validateReturnPacket({ summary: "done with evidence", artifacts: [] }).ok, true);
  assert.equal(validateReturnPacket({ summary: "x" }).ok, false);
});
test("gaps: permissions/hooks deny deploy by non-deploy", () => {
  assert.equal(checkPermission("research", "deploy").ok, false);
  assert.equal(checkPermission("deploy", "deploy").ok, true);
  assert.equal(preStepHook({ owner: "code", title: "Deploy to production", detail: "" }).ok, false);
  assert.equal(preStepHook({ owner: "code", title: "Build page", detail: "" }).ok, true);
});
test("gaps: file locks serialise conflicting wave", () => {
  const a = { n: 1, owner: "code", fileGlobs: ["index.html"] };
  const b = { n: 2, owner: "code", fileGlobs: ["index.html"] };
  const c = { n: 3, owner: "research", fileGlobs: [] };
  assert.deepEqual(selectWave([a, b, c], 3).map((s) => s.n), [1, 3]);
});
test("gaps: executable QA catches stub/secret/broken html/js", () => {
  assert.equal(executableChecks([{ name: "index.html", content: "<html><h1>x</h1></html>" }]).ok, true);
  assert.equal(executableChecks([{ name: "index.html", content: "" }]).ok, false);
  assert.equal(executableChecks([{ name: "a.html", content: "<html><h1>AIza1234567890abcdef</h1>" }]).ok, false);
  assert.equal(executableChecks([{ name: "a.js", content: "const = ;" }]).ok, false);
  assert.equal(executableChecks([{ name: "a.json", content: "{bad" }]).ok, false);
});
test("gaps: budget + checkpoint rollback + golden + memory", () => {
  const orch = { modelCalls: 25, budget: { maxModelCalls: 25 }, steps: [
    { n: 1, owner: "code", status: "done", summary: "built", artifactBodies: [{ name: "index.html", content: "<html><h1>x</h1></html>" }], loadedSkills: [] },
    { n: 2, owner: "qa", status: "done", summary: "checked", loadedSkills: [] }],
    spans: [{ owner: "code" }], checkpoints: [] };
  assert.equal(budgetCheck(orch).ok, false);
  makeCheckpoint(orch, orch.steps[0]);
  assert.equal(rollbackToCheckpoint(orch, 1).reset, 1);
  assert.equal(orch.steps[1].status, "pending");
  assert.ok(GOLDEN_EVALS.length >= 4);
  assert.ok(memoryTiers({ objective: "build", plan: { summary: "s" } }, orch.steps).episodic.length >= 1);
  assert.match(adversarialVerifierBrief(orch.steps[1], orch.steps), /ADVERSARIAL/);
});
test("gaps e2e: approval interrupt blocks deploy step until approved", async () => {
  const store = new Store(`/tmp/wais-gaps-${Date.now()}-${Math.random()}.json`);
  const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "main-office", title: "deploy site", objective: "Build and deploy website" });
  store.update("missions", mission.id, { plan: { goal: "g", summary: "s", checks: [], risks: [], skills: [], steps: [
    { title: "Build page", owner: "code", detail: "build index", check: "page exists" },
    { title: "Deploy to production", owner: "deploy", detail: "publish", check: "live" },
  ] }, submission: { state: "planned" } });
  const r = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.state, "awaiting_approval", r.detail);
  const stepN = store.get("missions", mission.id).orchestration.steps.find((s) => s.requiresApproval).n;
  assert.equal(approveOrchestrationStep(engine, mission.id, stepN, "approve").ok, true);
  const r2 = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail);
  const after = store.get("missions", mission.id);
  assert.ok(after.orchestration.spans.length >= 2);
  assert.ok(after.orchestration.checkpoints.length >= 2);
  assert.ok(after.evidence.orchestration.golden.score >= 80);
  assert.equal(after.evidence.orchestration.executableQa.ok, true);
});

import { selectWaveSingleWriter, acquireLease, releaseLeases, occCheck,
  loopDetector, contextWSCI, mastLabel, routeStep, parseStrict } from "../modules/orchestration/gaps.js";
test("exhaustive: single-writer writes, parallel reads", () => {
  const ready = [
    { n: 1, owner: "code", fileGlobs: ["index.html"] },
    { n: 2, owner: "design", fileGlobs: ["design/**"] },
    { n: 3, owner: "research", fileGlobs: [] }];
  assert.deepEqual(selectWaveSingleWriter(ready, 3).map((s) => s.n), [1, 3]);
});
test("exhaustive: file leases + hash OCC", () => {
  const orch = {};
  const a = { n: 1, owner: "code", fileGlobs: ["index.html"] };
  const b = { n: 2, owner: "design", fileGlobs: ["index.html"] };
  assert.equal(acquireLease(orch, a).ok, true);
  assert.equal(acquireLease(orch, b).ok, false);
  releaseLeases(orch, a);
  assert.equal(acquireLease(orch, b).ok, true);
  assert.equal(occCheck("abc", "abc").ok, true);
  assert.equal(occCheck("abc", "xyz").ok, false);
});
test("exhaustive: loop detector, WSCI, MAST, routing, fail-loud", () => {
  const orch = {};
  loopDetector(orch, "1:boom"); loopDetector(orch, "1:boom");
  assert.equal(loopDetector(orch, "1:boom").loop, true);
  const steps = buildDag({ steps: [{ title: "Build", owner: "code", detail: "d", check: "c" }] }, "build");
  const w = contextWSCI({ objective: "build", plan: { summary: "s" } }, steps[0], steps);
  assert.ok(w.write && w.select && w.compress !== undefined && w.isolate.owner === "code");
  assert.equal(mastLabel("step repetition loop"), "MAST:step-repetition");
  assert.equal(routeStep({ owner: "code", title: "x" }).ok, true);
  assert.equal(routeStep({ owner: "nobody", title: "x" }).ok, false);
  assert.equal(parseStrict('{"summary":"done"}').ok, true);
  assert.equal(parseStrict('{"summary":null}').ok, false);
  assert.equal(parseStrict("not json").ok, false);
});
