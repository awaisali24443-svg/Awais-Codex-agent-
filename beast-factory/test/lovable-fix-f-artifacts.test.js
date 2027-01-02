// F-B failure fixes 2026-12-31 (Noor Coffee live evidence):
// F5 identical index/index-step2/qa-report artifacts, F6 Projects empty
// + 6 VERIFY stuck, F4 QA gate repair reusing stale QA approval.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { registerArtifact, registerEvidenceArtifacts } from "../modules/evidence/backend.js";
import { fullQaGate } from "../modules/orchestration/qa-gate.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";
import { ensureStudioProject, approveGate } from "../modules/pipeline/projects.js";
import { runProjectPipeline } from "../modules/pipeline/runner.js";
import { componentCss, TOKEN_SETS } from "../modules/templates/backend.js";
import { compliantShell } from "./compliant-page.js";

// Fixture page meets UI-supremacy bar (WAIS component CSS, 4 sections).
const PAGE = `<!doctype html><html lang="en"><head><title>Noor Coffee</title><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="noor coffee menu prices"><style>${componentCss(TOKEN_SETS.food)}</style></head><body id="top"><header class="w-nav"><div class="w-wrap w-nav-in"><a class="w-logo" href="#top">Noor Coffee</a><a class="w-btn" href="tel:+920000000000">Call to order</a></div></header><main><section class="w-hero"><div class="w-wrap"><span class="w-badge">Fresh daily</span><h1 class="w-h1">Noor Coffee</h1><p class="w-lead">Fresh coffee and snacks served hot all day for families, students and travellers passing through the bazaar every single day. Family seating, takeaway and WhatsApp orders are available every day from morning to night for everyone.</p><a class="w-btn" href="#menu">See menu</a></div></section><section class="w-section" id="menu"><div class="w-wrap"><h2 class="w-h2">Menu</h2><ul class="w-menu"><li><span>Espresso</span><span class="dots"></span><b>Rs 250</b></li><li><span>Cappuccino</span><span class="dots"></span><b>Rs 350</b></li><li><span>Croissant</span><span class="dots"></span><b>Rs 200</b></li></ul></div></section><section class="w-section w-section--alt"><div class="w-wrap"><h2 class="w-h2">Visit us</h2><p class="w-muted">In the bazaar for fresh coffee, croissants, sandwiches and cakes baked every morning by our own kitchen team daily.</p></div></section><section class="w-section"><div class="w-wrap"><h2 class="w-h2">Hours</h2><p>Open every day 8am-10pm.</p></div></section></main><footer class="w-footer"><div class="w-wrap">Noor Coffee</div></footer><nav class="w-actionbar" aria-label="Quick actions"><a class="w-ab-call" href="tel:+920000000000">Call</a><a href="https://maps.google.com/?q=Noor+Coffee">Directions</a><a href="https://wa.me/920000000000">WhatsApp</a></nav></body></html>`;

test("F5: identical index/index-step2/qa-report -> distinct hashes, qa-report holds verdict", () => {
  const store = new Store(null);
  const mission = { id: "m1", factory: "main-office", projectId: null };
  const evidence = { status: "done", summary: "QA checked menu prices and layout: all pass",
    evidence: ["menu prices visible", "no console errors"], risks: [],
    artifacts: [
      { name: "index.html", content: PAGE, summary: "landing page" },
      { name: "index-step2.html", content: PAGE, summary: "step2 copy" },
      { name: "qa-report.html", content: PAGE, summary: "qa" },
    ] };
  const registered = registerEvidenceArtifacts(store, mission, evidence);
  const hashes = registered.map((a) => a.sha256);
  assert.equal(new Set(hashes).size, hashes.length, "every registered artifact has a distinct hash");
  assert.ok(!registered.some((a) => a.name === "index-step2.html"),
    "duplicate page copy collapsed, not registered as distinct artifact");
  const report = registered.find((a) => a.name === "qa-report.html");
  assert.ok(report, "qa-report artifact exists");
  assert.notEqual(report.content, PAGE, "qa-report is not the page copy");
  assert.match(report.content, /QA verdict: PASS/);
  assert.match(report.content, /menu prices visible/);
  assert.ok(evidence.integrityWarnings?.length >= 2, "integrity fixes recorded, not silent");
});

test("F5: cross-name duplicate registration is flagged, never silent", () => {
  const store = new Store(null);
  registerArtifact(store, { name: "index.html", content: PAGE, missionId: "m1" });
  const dup = registerArtifact(store, { name: "copy.html", content: PAGE, missionId: "m1" });
  assert.ok(dup.duplicateOf, "duplicateOf recorded");
  assert.match(dup.integrityWarning, /byte-identical/);
});

test("F5: QA gate blocks a qa-report that copies the page", () => {
  const bad = fullQaGate([
    { name: "index.html", content: PAGE, owner: "code", step: 2 },
    { name: "qa-report.html", content: PAGE, owner: "qa", step: 3 },
  ], "Build a landing page website with menu and prices in Rs");
  assert.equal(bad.ok, false);
  assert.ok(bad.findings.some((f) => f.check === "duplicate-artifact-content" && f.severity === "blocker"));
  const good = fullQaGate([
    { name: "index.html", content: PAGE, owner: "code", step: 2 },
    { name: "qa-report.html", content: "<!doctype html><html><body><h1>QA Report</h1><p>QA verdict: PASS</p></body></html>", owner: "qa", step: 3 },
  ], "Build a landing page website with menu and prices in Rs");
  assert.ok(!good.findings.some((f) => f.check === "duplicate-artifact-content"));
});

test("F6: ensureStudioProject links root+children+artifacts, idempotent, pipeline-guarded", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const root = engine.createMission({ factory: "main-office", title: "Noor Coffee landing page", objective: "build" }).mission;
  const child = engine.createMission({ factory: "code", title: "Step 2", objective: "build",
    parentMissionId: root.id, rootMissionId: root.id }).mission;
  store.update("missions", root.id, { status: "verify", evidence: { status: "done", summary: "done", artifacts: [], evidence: ["x"] } });
  registerArtifact(store, { name: "index.html", content: PAGE, missionId: root.id });
  const p1 = ensureStudioProject(store, store.get("missions", root.id));
  const p2 = ensureStudioProject(store, store.get("missions", root.id));
  assert.equal(p1.id, p2.id, "one project per root");
  assert.equal(store.all("projects").length, 1);
  // Root stays a personal board card (project links via rootMissionId);
  // stamping root.projectId made the finished card vanish from the board.
  assert.equal(store.get("missions", root.id).projectId, null);
  assert.equal(p1.rootMissionId, root.id);
  assert.equal(store.get("missions", child.id).projectId, p1.id, "child visible under project");
  assert.equal(store.all("artifacts")[0].projectId, p1.id);
  assert.equal(p1.stage, "qa", "verify root shows QA stage honestly");
  const before = store.all("missions").length;
  const report = await runProjectPipeline(engine, p1.id, {});
  assert.equal(store.all("missions").length, before, "studio pipeline spawns no duplicate missions");
  assert.match(report.nextAction, /Verify & close/);
  assert.throws(() => approveGate(store, p1.id, "spec"), /studio project/);
});

async function rootWithPlan(engine, store, objective) {
  const { mission } = engine.createMission({ factory: "main-office", title: objective.slice(0, 80), objective });
  store.update("missions", mission.id, {
    plan: deterministicPlan({ objective, factories: FACTORIES, skills: [] }),
    submission: { state: "planned" } });
  return store.get("missions", mission.id);
}

test("F4+F6: gate repair reruns QA/security on repaired code; children DONE, one root VERIFY, project linked", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store,
    "Build a landing page website for a chai dhaba with menu, prices in Rs and login");
  const calls = [];
  const runner = async (eng, claimed, opts) => {
    calls.push({ factory: claimed.factory, title: claimed.title });
    const isRepair = /Fix .* gate defects/.test(claimed.title);
    // Writer steps ship a design-compliant page with a BLANK menu (the
    // defect under test); mock pages are gate-compliant now, so the
    // defect is injected here instead of relying on a broken mock.
    if (isRepair || ["code", "design"].includes(claimed.factory)) {
      const ev = { status: "done", summary: isRepair ? "fixed menu with prices" : "page with blank menu",
        artifacts: [{ name: "index.html", content: isRepair ? PAGE
          : compliantShell({ title: "Subah Ki Chai", objective: "chai dhaba menu prices",
              sections: `<section><h2>Menu</h2><div id="menuList"></div></section>` }) }],
        evidence: [isRepair ? "menu populated" : "menu container present"], risks: [], next: "none" };
      eng.completeToVerify(claimed.id, claimed.lease.owner, ev, claimed.lease.token);
      return { ok: true };
    }
    return runMission(eng, claimed, { env: { BEAST_MOCK: "1" } });
  };
  let r = await runOrchestration(engine, root.id, { runMission: runner, env: { BEAST_MOCK: "1" } });
  for (let i = 0; i < 5 && ["gate_repair", "qa_rerun_after_repair"].includes(r.reason); i++) {
    await new Promise((res) => setTimeout(res, 10));
    r = await runOrchestration(engine, root.id, { runMission: runner, env: { BEAST_MOCK: "1" } });
  }
  assert.equal(r.ok, true, r.detail);
  const after = store.get("missions", root.id);
  assert.equal(after.status, "verify", "root is the single owner-verify item");
  const orch = after.orchestration;
  assert.ok(orch.gateRepairRounds >= 1, "gate repair happened");
  const repairIdx = calls.findIndex((c) => /Fix .* gate defects/.test(c.title));
  assert.ok(repairIdx >= 0);
  const afterRepair = calls.slice(repairIdx + 1).map((c) => c.factory);
  assert.ok(afterRepair.includes("qa"), `QA reran after repair (calls after: ${afterRepair})`);
  assert.ok(afterRepair.includes("security"), `security reran after repair (calls after: ${afterRepair})`);
  for (const s of orch.steps.filter((x) => ["qa", "security"].includes(x.owner))) {
    assert.equal(s.rerunAfterGateRepair, orch.gateRepairRounds, `${s.owner} step marked rerun`);
    assert.ok(s.staleQaEvidence, `${s.owner} pre-repair verdict kept as stale, not reused`);
  }
  assert.equal(orch.finalGate.executableQaOk, true);
  assert.ok(orch.finalGate.qaSteps.every((s) => s.fresh), "final gate QA evidence fresh");
  const rootArts = store.all("artifacts", (a) => a.missionId === root.id && a.content);
  const primary = rootArts.find((a) => a.name === orch.finalGate.primaryName);
  assert.equal(primary.sha256, orch.finalGate.primarySha256, "gate evidence bound to primary bytes");
  assert.equal(new Set(rootArts.map((a) => a.sha256)).size, rootArts.length,
    "root artifacts all distinct content");
  const stuckVerify = store.all("missions", (m) => m.status === "verify");
  assert.deepEqual(stuckVerify.map((m) => m.id), [root.id],
    "children supervisor-verified DONE; only root awaits owner verify");
  assert.equal(after.projectId, null, "root stays a board card");
  const studio = store.all("projects", (p) => p.rootMissionId === root.id);
  assert.equal(studio.length, 1, "root linked to a studio project via rootMissionId");
  assert.equal(studio[0].kind, "studio");
});

test("F4: stale pre-repair QA verdict in resumed state reruns instead of claiming approval", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const objective = "Build a landing page website for a chai dhaba with menu and prices in Rs";
  const root = await rootWithPlan(engine, store, objective);
  const step = (n, owner, extra = {}) => ({ n, title: `${owner} step`, owner,
    detail: "do it", check: "done", dependsOn: n > 1 ? [1] : [], status: "done",
    attempts: 1, childMissionId: null, summary: `${owner} ok`, error: null,
    loadedSkills: [], artifacts: [], artifactBodies: [],
    startedAt: "2026-12-31T00:00:00.000Z", finishedAt: "2026-12-31T00:01:00.000Z", ...extra });
  store.update("missions", root.id, { orchestration: {
    state: "running", steps: [
      step(1, "code", { artifactBodies: [{ name: "index.html", content: PAGE, owner: "code", step: 1 }] }),
      step(2, "qa", { summary: "old PASS on pre-repair code" }),
      step(3, "security", { summary: "old PASS on pre-repair code" }),
    ],
    modelCalls: 3, repairs: 1, gateRepairRounds: 1,
    lastGateRepairAt: "2026-12-31T00:02:00.000Z", lastGateRepairRound: 1,
    skillsLoaded: [], history: [], spans: [], checkpoints: [], progressLog: [], leases: [],
    startedAtMs: Date.now(), activeMs: 0,
    budget: { maxModelCalls: 50, maxWallMs: 20 * 60 * 1000, maxRepairs: 12 },
  } });
  const r1 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r1.reason, "qa_rerun_after_repair", JSON.stringify(r1.detail));
  let orch = store.get("missions", root.id).orchestration;
  assert.ok(orch.steps.filter((s) => ["qa", "security"].includes(s.owner))
    .every((s) => s.status === "pending" && s.staleQaEvidence));
  const r2 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail);
  orch = store.get("missions", root.id).orchestration;
  assert.ok(orch.finalGate.qaSteps.every((s) => s.fresh), "fresh QA evidence after rerun");
  assert.equal(store.get("missions", root.id).status, "verify");
});
