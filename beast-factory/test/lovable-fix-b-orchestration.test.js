// Fix-agent B (orchestration) regression tests: root-lease hard stop,
// approval allowlist, file-lease waiting/finally release, and
// blocked-retry state preservation with plan-identity verification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration, approveOrchestrationStep, buildDag } from "../modules/orchestration/backend.js";
import { acquireLease, releaseLeases } from "../modules/orchestration/gaps.js";

const planOf = (steps) => ({ goal: "g", summary: "s", checks: [], risks: [], skills: [], steps });
const researchQa = [
  { title: "Research options", owner: "research", detail: "compare options", check: "sources named" },
  { title: "Verify research", owner: "qa", detail: "check evidence", check: "evidence checked" },
];
function freshRoot(steps, objective = "Research and compare options with sources") {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  store.update("missions", mission.id, { plan: planOf(steps), submission: { state: "planned" } });
  return { store, engine, root: store.get("missions", mission.id) };
}
function okRunner(calls = []) {
  return async (eng, claimed) => {
    calls.push(claimed.title);
    eng.completeToVerify(claimed.id, claimed.lease.owner, {
      status: "done", summary: "completed with observable evidence",
      artifacts: [{ name: "notes.md", content: "evidence notes with enough observable detail for review" }],
      evidence: ["observed result"], risks: [], next: "none", skills_applied: [],
    }, claimed.lease.token);
    return { ok: true };
  };
}
const childrenOf = (store, root) => store.all("missions", (m) => m.parentMissionId === root.id);
function seedOrch(store, root, steps, over = {}) {
  const orch = { state: "running", steps, modelCalls: 0, repairs: 0, gateRepairRounds: 0,
    skillsLoaded: [], history: [], spans: [], checkpoints: [], progressLog: [], leases: [],
    effort: { tier: "standard", maxParallel: 2, maxModelCalls: 15 },
    budget: { maxModelCalls: 15, maxWallMs: 20 * 60 * 1000, maxRepairs: 12 },
    startedAt: new Date().toISOString(), startedAtMs: Date.now(), activeMs: 0, ...over };
  store.update("missions", root.id, { orchestration: orch });
  return orch;
}
const liveLease = (owner) => ({ owner, token: "lease-token", fence: 1,
  claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 });

// ---- e1: root lease ownership hard-stop -----------------------------------

test("e1: queued root claim failure hard-stops, no children dispatched", async () => {
  const { store, engine, root } = freshRoot(researchQa);
  engine.inFlight.add(root.id); // claimMission must refuse
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.ok, true);
  assert.equal(r.state, "running");
  assert.equal(r.reason, "root_claim_wait", JSON.stringify(r));
  assert.match(r.detail, /no children were dispatched/);
  assert.deepEqual(calls, []);
  assert.equal(childrenOf(store, root).length, 0);
  const after = store.get("missions", root.id);
  assert.equal(after.status, "queued");
  assert.ok(!after.orchestration?.steps?.length, "orch state not created by non-owner");
});

test("e1: running root under live non-orchestrator lease hard-stops", async () => {
  const { store, engine, root } = freshRoot(researchQa);
  store.update("missions", root.id, { status: "running", lease: liveLease("worker:other") });
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.reason, "root_lease_held", JSON.stringify(r));
  assert.match(r.detail, /live non-orchestrator lease/);
  assert.deepEqual(calls, []);
  assert.equal(childrenOf(store, root).length, 0);
  assert.equal(store.get("missions", root.id).lease.owner, "worker:other");

  const other = freshRoot(researchQa);
  other.store.update("missions", other.root.id,
    { status: "running", lease: liveLease("main-office:orchestrator:someone-else") });
  const calls2 = [];
  const r2 = await runOrchestration(other.engine, other.root.id,
    { runMission: okRunner(calls2), env: {} });
  assert.equal(r2.reason, "already_running", JSON.stringify(r2));
  assert.deepEqual(calls2, []);
  assert.equal(childrenOf(other.store, other.root).length, 0);
});

test("e1: expired root lease is reclaimed and orchestration proceeds", async () => {
  const { store, engine, root } = freshRoot(researchQa);
  store.update("missions", root.id, { status: "running",
    lease: { owner: "worker:dead", token: "t", fence: 1,
      claimedAt: Date.now() - 600000, heartbeatAt: Date.now() - 600000,
      expiresAt: Date.now() - 1000 } });
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.state, "done");
  assert.equal(calls.length, 2);
  assert.equal(store.get("missions", root.id).status, "verify");
});

// ---- e2: approval allowlist ------------------------------------------------

function approvalRoot() {
  const { store, engine, root } = freshRoot([
    { title: "Deploy to production", owner: "deploy", detail: "publish the site", check: "live" },
    { title: "Research options", owner: "research", detail: "compare", check: "sources named" },
  ], "Deploy the finished site");
  const steps = buildDag(store.get("missions", root.id).plan, root.objective);
  seedOrch(store, root, steps, { state: "awaiting_approval" });
  return { store, engine, root, steps };
}

test("e2: only exact approve/reject decisions are valid, typos never approve", () => {
  const { store, engine, root } = approvalRoot();
  for (const bad of ["aprove", "APPROVE", "Approve", "", "yes", null, undefined, 0, true]) {
    const r = approveOrchestrationStep(engine, root.id, 1, bad);
    assert.equal(r.ok, false, `decision ${JSON.stringify(bad)} must be refused`);
    assert.equal(r.reason, "invalid_decision");
  }
  assert.equal(approveOrchestrationStep(engine, root.id, 1).ok, false,
    "missing decision must not default to approve");
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[0].approved, false);
  assert.equal(orch.steps[0].status, "pending");
  assert.equal(orch.state, "awaiting_approval");
});

test("e2: approve requires a step actually awaiting approval", () => {
  const { store, engine, root } = approvalRoot();
  // Step 2 (research) does not require approval; reject is refused too.
  assert.equal(approveOrchestrationStep(engine, root.id, 2, "approve").ok, false);
  assert.equal(approveOrchestrationStep(engine, root.id, 2, "reject").ok, false);
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[1].status, "pending");
  // Running approval step cannot be approved after the fact.
  orch.steps[0].status = "running";
  assert.equal(approveOrchestrationStep(engine, root.id, 1, "approve").ok, false);
  assert.equal(orch.steps[0].approved, false);
  // Already-approved pending step is no longer awaiting approval.
  orch.steps[0].status = "pending"; orch.steps[0].approved = true;
  assert.equal(approveOrchestrationStep(engine, root.id, 1, "approve").ok, false);
  // Genuinely awaiting: pending + requiresApproval + not approved.
  orch.steps[0].approved = false;
  const r = approveOrchestrationStep(engine, root.id, 1, "approve");
  assert.equal(r.ok, true, r.detail);
  assert.equal(orch.steps[0].approved, true);
  assert.equal(orch.state, "running");
});

test("e2: rejecting a running step blocks its child and releases leases", () => {
  const { store, engine, root } = approvalRoot();
  const orch = store.get("missions", root.id).orchestration;
  const { mission: child } = engine.createMission({ factory: "code",
    title: "Step 1: Deploy to production", objective: "publish the site",
    parentMissionId: root.id, rootMissionId: root.id });
  store.update("missions", child.id, { status: "running", lease: liveLease("main-office:orch-1") });
  orch.state = "running";
  orch.steps[0].status = "running"; orch.steps[0].approved = true;
  orch.steps[0].childMissionId = child.id;
  orch.leases = [
    { glob: "deploy/**", step: 1, owner: "deploy", expiresAt: Date.now() + 60000 },
    { glob: "other/**", step: 9, owner: "code", expiresAt: Date.now() + 60000 },
  ];
  const r = approveOrchestrationStep(engine, root.id, 1, "reject");
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.state, "blocked");
  assert.equal(r.childStatus, "blocked");
  assert.equal(orch.steps[0].status, "failed");
  assert.equal(orch.steps[0].approved, false);
  const afterChild = store.get("missions", child.id);
  assert.equal(afterChild.status, "blocked", "child must not be left running");
  assert.equal(afterChild.lease, null);
  assert.deepEqual(orch.leases.map((l) => l.step), [9], "step leases released, others kept");
});

// ---- e3: file-lease busy-loop ----------------------------------------------

test("e3: acquireLease returns structured waiting with retry hint", () => {
  const now = Date.now();
  const orch = { leases: [{ glob: "index.html", step: 1, owner: "code", expiresAt: now + 45000 }] };
  const blocked = acquireLease(orch, { n: 2, owner: "code", fileGlobs: ["index.html"] }, 120000, now);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.waiting, true);
  assert.equal(blocked.reason, "file_lease_wait");
  assert.equal(blocked.holderStep, 1);
  assert.equal(blocked.delayMs, 45000);
  assert.match(blocked.detail, /file lease held for index\.html by step 1/);
  assert.match(blocked.detail, /retry in ~45s/);
  releaseLeases(orch, { n: 1 });
  assert.equal(acquireLease(orch, { n: 2, owner: "code", fileGlobs: ["index.html"] }, 120000, now).ok, true);
});

test("e3: file-lease wait pauses supervisor with backoff, no busy loop or dispatch", async () => {
  const steps = [
    { title: "Build page", owner: "code", detail: "build index", check: "page exists" },
    { title: "Verify page", owner: "qa", detail: "check page", check: "page checked" },
  ];
  const { store, engine, root } = freshRoot(steps, "Build a small tool page");
  const dag = buildDag(planOf(steps), root.objective);
  seedOrch(store, root, dag, {
    leases: [{ glob: "index.html", step: 99, owner: "code", expiresAt: Date.now() + 45000 }],
  });
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.ok, true);
  assert.equal(r.state, "running");
  assert.equal(r.reason, "file_lease_wait", JSON.stringify(r));
  assert.match(r.detail, /file lease held/);
  assert.deepEqual(calls, []);
  assert.equal(childrenOf(store, root).length, 0);
  const after = store.get("missions", root.id);
  assert.equal(after.orchestration.steps[0].status, "pending");
  assert.equal(after.orchestration.steps[0].attempts, 0, "attempt unspent on lease wait");
  assert.equal(after.orchestration.modelCalls, 0, "quota unspent on lease wait");
  assert.ok(Date.parse(after.orchestration.nextResumeAt) > Date.now(),
    "nextResumeAt backoff recorded instead of immediate recompute");
});

test("e3: leases released in finally on claim-wait exit path", async () => {
  const { store, engine, root } = freshRoot([
    { title: "Build page", owner: "code", detail: "build index", check: "page exists" },
    { title: "Verify page", owner: "qa", detail: "check page", check: "page checked" },
  ], "Build a small tool page");
  for (let i = 0; i < 3; i++) { // fill the parallel cap so the child cannot claim
    const { mission } = engine.createMission({ factory: "code", title: `stale ${i}`, objective: "x" });
    store.update("missions", mission.id, { status: "running", lease: liveLease("other") });
  }
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.reason, "claim_wait", JSON.stringify(r));
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[0].status, "pending");
  assert.equal(orch.steps[0].attempts, 0);
  assert.deepEqual((orch.leases || []).filter((l) => l.step === 1), [],
    "file leases released on waiting exit");
});

test("e3: leases released in finally on hook-denied exit path", async () => {
  const steps = [
    { title: "Research options", owner: "research", detail: "compare", check: "sources named" },
    { title: "Deploy to production", owner: "code", detail: "publish the site", check: "live" },
  ];
  const { store, engine, root } = freshRoot(steps, "Research then ship");
  const dag = buildDag(planOf(steps), root.objective);
  dag[0].status = "done"; dag[0].attempts = 1; dag[0].summary = "research done with evidence";
  dag[0].artifacts = []; dag[0].artifactBodies = []; dag[0].loadedSkills = [];
  dag[1].approved = true; // approval granted; deterministic hook must still deny
  seedOrch(store, root, dag);
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.state, "blocked", JSON.stringify(r));
  assert.equal(r.reason, "step_failed");
  assert.deepEqual(calls, []);
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[1].status, "failed");
  assert.deepEqual((orch.leases || []).filter((l) => l.step === 2), [],
    "file leases released on hook-denied exit");
});

// ---- e4: blocked-retry state preservation ----------------------------------

function blockedResearchRoot() {
  const { store, engine, root } = freshRoot(researchQa);
  const dag = buildDag(planOf(researchQa), root.objective);
  dag[0].status = "done"; dag[0].attempts = 1;
  dag[0].summary = "research done with evidence";
  dag[0].artifacts = ["notes.md"]; dag[0].loadedSkills = [];
  dag[0].artifactBodies = [{ name: "notes.md", owner: "research", step: 1,
    content: "evidence notes with enough observable detail for review" }];
  dag[1].status = "failed"; dag[1].attempts = 3; dag[1].error = "boom defect";
  const orch = seedOrch(store, root, dag, { state: "blocked",
    modelCalls: 7, repairs: 4, gateRepairRounds: 1,
    history: [{ at: "t", type: "prior_marker" }],
    checkpoints: [{ afterStep: 1, marker: "keep-me" }],
    spans: [{ owner: "research" }], progressLog: ["sig-1"],
    skillsLoaded: ["skill-x"], providerWaits: 2, resumeCount: 1,
    budgetExt: { count: 1, lastDone: 1, noProgress: 0 },
    leases: [{ glob: "other/**", step: 99, owner: "code", expiresAt: Date.now() + 600000 }],
  });
  store.update("missions", root.id, { status: "blocked", blockedReason: "step failed" });
  return { store, engine, root, orch };
}

test("e4: blocked retry resumes existing object, caps/history/checkpoints/leases preserved", async () => {
  const { store, engine, root } = blockedResearchRoot();
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {}, manualResume: true }); // owner Run tap
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.state, "done");
  assert.deepEqual(calls, ["Step 2: Verify research"], "done step never reruns");
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[0].attempts, 1);
  assert.equal(orch.steps[1].attempts, 4, "attempts preserved, not reset to 1");
  assert.equal(orch.steps[1].status, "done");
  assert.equal(orch.modelCalls, 8, "model-call counter preserved (7 + 1), not reset");
  assert.equal(orch.repairs, 4);
  assert.equal(orch.gateRepairRounds, 1);
  assert.ok(orch.history.some((h) => h.type === "prior_marker"), "history preserved");
  assert.ok(orch.checkpoints.some((c) => c.marker === "keep-me"), "checkpoints preserved");
  assert.ok(orch.leases.some((l) => l.step === 99 && l.glob === "other/**"), "leases preserved");
  assert.ok(orch.skillsLoaded.includes("skill-x"));
  assert.equal(orch.providerWaits, 2);
  assert.equal(orch.resumeCount, 2);
  assert.equal(orch.budget.maxModelCalls, 17, "budget topped up past preserved spend");
  assert.ok(orch.planHash, "plan identity stamped on resume");
});

test("e4: blocked retry with preserved attempts fails fast, repair cap not reset", async () => {
  const { store, engine, root } = blockedResearchRoot();
  const calls = [];
  const failing = async (eng, claimed) => {
    calls.push(claimed.title);
    eng.blockMission(claimed.id, "still broken");
    return { ok: false, reason: "blocked", detail: "still broken" };
  };
  const r = await runOrchestration(engine, root.id, { runMission: failing, env: {}, manualResume: true }); // owner Run tap
  assert.equal(r.state, "blocked", JSON.stringify(r));
  assert.deepEqual(calls, ["Step 2: Verify research"], "one more attempt only, not a fresh repair budget");
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[1].attempts, 4);
  assert.equal(orch.steps[1].status, "failed");
  assert.equal(orch.repairs, 4);
  assert.equal(orch.gateRepairRounds, 1);
});

test("e4: plan changed since block — done steps not copied by index, caps still preserved", async () => {
  const newSteps = [
    { title: "New research", owner: "research", detail: "compare new options", check: "sources named" },
    { title: "Verify research", owner: "qa", detail: "check evidence", check: "evidence checked" },
  ];
  const { store, engine, root } = freshRoot(newSteps);
  const oldDag = buildDag(planOf([
    { title: "Old research", owner: "research", detail: "compare old options", check: "sources named" },
    { title: "Verify research", owner: "qa", detail: "check evidence", check: "evidence checked" },
  ]), root.objective);
  oldDag[0].status = "done"; oldDag[0].attempts = 1;
  oldDag[0].summary = "old research done"; oldDag[0].artifacts = ["notes.md"];
  oldDag[0].artifactBodies = [{ name: "notes.md", content: "old evidence body" }];
  seedOrch(store, root, oldDag, { state: "blocked",
    modelCalls: 5, repairs: 2, gateRepairRounds: 2,
    history: [{ at: "t", type: "prior_marker" }],
    checkpoints: [{ afterStep: 1, marker: "keep-me" }],
    leases: [{ glob: "other/**", step: 99, owner: "code", expiresAt: Date.now() + 600000 }],
  });
  store.update("missions", root.id, { status: "blocked", blockedReason: "step failed" });
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.ok, true, r.detail);
  assert.deepEqual(calls, ["Step 1: New research", "Step 2: Verify research"],
    "changed plan reruns step 1 instead of copying the old done step");
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[0].title, "New research");
  assert.equal(orch.planChangedOnRetry, true);
  assert.equal(orch.modelCalls, 7, "spend counter preserved across plan change (5 + 2)");
  assert.equal(orch.repairs, 2);
  assert.equal(orch.gateRepairRounds, 2, "gate-repair cap not reset by plan edit");
  assert.ok(orch.history.some((h) => h.type === "prior_marker"));
  assert.ok(orch.checkpoints.some((c) => c.marker === "keep-me"));
  assert.ok(orch.leases.some((l) => l.step === 99));
});

test("e4: gate-repair rounds cap preserved on blocked retry, no extra repair dispatched", async () => {
  const steps = [
    { title: "Build landing page", owner: "code", detail: "build index", check: "page exists" },
    { title: "Verify page", owner: "qa", detail: "check page", check: "page checked" },
  ];
  const objective = "Build a landing page website for a shop";
  const { store, engine, root } = freshRoot(steps, objective);
  const dag = buildDag(planOf(steps), objective);
  for (const s of dag) {
    s.status = "done"; s.attempts = 1; s.summary = "done with evidence";
    s.artifacts = []; s.artifactBodies = []; s.loadedSkills = [];
  }
  dag[0].artifacts = ["index.html"];
  dag[0].artifactBodies = [{ name: "index.html", owner: "code", step: 1,
    content: "<html><body></body></html>" }];
  seedOrch(store, root, dag, { state: "blocked", gateRepairRounds: 2,
    modelCalls: 9, repairs: 6, history: [{ at: "t", type: "prior_marker" }] });
  store.update("missions", root.id, { status: "blocked", blockedReason: "gate blocked" });
  const calls = [];
  const r = await runOrchestration(engine, root.id, { runMission: okRunner(calls), env: {} });
  assert.equal(r.ok, false);
  assert.equal(r.state, "blocked", JSON.stringify(r));
  assert.equal(r.reason, "executable_qa");
  assert.deepEqual(calls, [], "no child dispatched");
  const orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.gateRepairRounds, 2, "gate-repair rounds not reset");
  assert.equal(orch.steps.length, dag.length, "no third repair step appended");
  assert.equal(orch.modelCalls, 9);
  assert.ok(orch.history.some((h) => h.type === "prior_marker"));
});
