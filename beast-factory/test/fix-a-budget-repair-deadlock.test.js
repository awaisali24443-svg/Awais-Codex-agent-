// Fix A regressions (Phase 0 fresh tasks): model-call budget 8/8
// blocked chai/bakery at QA menu prices, mobile-repair deadlock.
// Root fixes: deterministic repair BEFORE QA (exact supplied prices),
// budget sized to the DAG's legit bounded path, QA defects routed to
// bounded code repair instead of futile QA retries, readiness by step
// number + bounded deadlock heal, deterministic waves never budget-blocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { classifyEffort, modelCallBudgetFor, readySteps } from "../modules/orchestration/dag.js";
import { menuFromObjective, repairArtifactHtml } from "../modules/orchestration/artifact-repair.js";
import { compliantShell } from "./compliant-page.js";

const CHAI = "Build a landing page website for a chai dhaba, menu Doodh Patti Rs 150, Kashmiri Chai Rs 250, Bun Kebab Rs 200, WhatsApp order button";
const BAKERY = "Build a landing page website for a bakery, menu Sourdough: Rs 600, croissant Rs 350, Cake Slice — Rs 450, WhatsApp order";
const MOBILE = "Build a landing page website for mobile repair, services Screen Replacement Rs 8,000, Battery Rs 3,500, WhatsApp order";

test("fix-a: menu parser covers bakery/mobile forms, supplied facts only", () => {
  assert.deepEqual(menuFromObjective(BAKERY).map((i) => `${i.name}:${i.price}`),
    ["Sourdough:600", "croissant:350", "Cake Slice:450"]);
  assert.deepEqual(menuFromObjective(MOBILE).map((i) => `${i.name}:${i.price}`),
    ["Screen Replacement:8,000", "Battery:3,500"]);
  assert.deepEqual(menuFromObjective(CHAI).map((i) => i.name),
    ["Doodh Patti", "Kashmiri Chai", "Bun Kebab"]);
});

test("fix-a: exact-price repair — wrong prices at same count still repaired", () => {
  const page = compliantShell({ title: "Bakery", objective: BAKERY,
    sections: `<section id="menu"><h2>Menu</h2><ul><li>Sourdough Rs 999</li><li>Croissant Rs 888</li><li>Cake Slice Rs 777</li></ul></section>` });
  const { html, changed } = repairArtifactHtml(page, BAKERY);
  assert.ok(changed);
  for (const t of ["Sourdough — Rs 600", "croissant — Rs 350", "Cake Slice — Rs 450"])
    assert.ok(html.includes(t), t);
  assert.ok(!/id="menu"[\s\S]*id="menu"/.test(html), "no duplicate menu id");
});

test("fix-a: budget sized to legit bounded path, never flat-8 starvation", () => {
  const simple = classifyEffort(CHAI, { steps: [{}, {}, {}, {}] });
  assert.equal(simple.tier, "simple-one-page");
  assert.ok(simple.maxModelCalls >= 12);
  const steps = [{ owner: "main-office" }, { owner: "code" }, { owner: "qa" }, { owner: "main-office" }];
  assert.ok(modelCallBudgetFor(simple, steps) >= 12);
  const many = Array.from({ length: 9 }, () => ({ owner: "code" }));
  assert.equal(modelCallBudgetFor(simple, many), 15, "9 model steps + 4 gate + 2 retries");
  assert.ok(modelCallBudgetFor({ maxModelCalls: 25 }, many) <= 25, "global cap holds");
});

test("fix-a: readySteps by step number, non-contiguous/reordered steps", () => {
  const steps = [
    { n: 7, status: "pending", dependsOn: [5] },
    { n: 3, status: "done", dependsOn: [] },
    { n: 5, status: "pending", dependsOn: [3] },
  ];
  assert.deepEqual(readySteps(steps).map((s) => s.n), [5]);
});

function freshRoot(objective, planSteps) {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  store.update("missions", mission.id, {
    plan: { goal: "g", summary: "s", checks: [], risks: [], skills: [], steps: planSteps },
    submission: { state: "planned" } });
  return { store, engine, rootId: mission.id };
}
const planSteps = [
  { title: "Scope the page", owner: "main-office", detail: "scope", check: "scoped" },
  { title: "Build the page", owner: "code", detail: "build index.html", check: "page exists" },
  { title: "QA check", owner: "qa", detail: "check menu prices", check: "prices exact" },
  { title: "Report", owner: "main-office", detail: "report", check: "reported" },
];
const emptyMenuPage = (title, objective) => compliantShell({ title, objective,
  sections: `<section id="menu"><h2>Our Menu</h2><div id="menuItems"></div></section>` });
function complete(eng, claimed, summary, artifacts) {
  eng.completeToVerify(claimed.id, claimed.lease.owner, {
    status: "done", summary, artifacts,
    evidence: ["observed result"], risks: [], next: "none", skills_applied: [],
  }, claimed.lease.token);
  return { ok: true };
}

test("fix-a e2e chai: deterministic repair before QA, done zero Resume", async () => {
  const { store, engine, rootId } = freshRoot(CHAI, planSteps);
  let qaCalls = 0;
  const runMission = async (eng, claimed) => {
    if (claimed.factory === "code")
      return complete(eng, claimed, "built chai page", [
        { name: "index.html", content: emptyMenuPage("Chai Dhaba", CHAI) }]);
    if (claimed.factory === "qa") {
      qaCalls++;
      const orch = store.get("missions", rootId).orchestration;
      const page = orch.steps.flatMap((s) => s.artifactBodies || [])
        .find((a) => a.name === "index.html")?.content || "";
      const exact = ["Doodh Patti — Rs 150", "Kashmiri Chai — Rs 250", "Bun Kebab — Rs 200"]
        .every((t) => page.includes(t));
      return complete(eng, claimed,
        exact ? "QA checked menu prices: all exact, pass" : "QA defects found: menu prices missing",
        [{ name: "qa-report.html", content: "<html><body><h1>QA Report</h1><p>QA verdict recorded with observable evidence: menu prices checked against the brief, sections populated, controls present, no console errors observed during the check.</p></body></html>" }]);
    }
    return complete(eng, claimed, "done", [{ name: "notes.md", content: "notes with observable detail" }]);
  };
  const r = await runOrchestration(engine, rootId, { runMission, env: {} });
  assert.equal(r.state, "done", r.detail);
  assert.equal(qaCalls, 1, "QA ran once, on the repaired page — no futile retries");
  const root = store.get("missions", rootId);
  assert.equal(root.status, "verify");
  assert.ok(root.orchestration.modelCalls <= root.orchestration.budget.maxModelCalls,
    `${root.orchestration.modelCalls}/${root.orchestration.budget.maxModelCalls}`);
  assert.ok(root.orchestration.budget.maxModelCalls >= 12);
});

test("fix-a e2e QA defects: routed to code repair + QA rerun, no manual Resume", async () => {
  const { store, engine, rootId } = freshRoot(BAKERY, planSteps);
  let qaCalls = 0, codeCalls = 0;
  const runMission = async (eng, claimed) => {
    if (claimed.factory === "code") {
      codeCalls++;
      return complete(eng, claimed, "built bakery page", [
        { name: "index.html", content: emptyMenuPage("Bakery", BAKERY) }]);
    }
    if (claimed.factory === "qa") {
      qaCalls++;
      return complete(eng, claimed,
        qaCalls === 1 ? "QA defects found: menu heading unclear" : "QA rechecked: all pass",
        [{ name: "qa-report.html", content: "<html><body><h1>QA Report</h1><p>QA verdict recorded with observable evidence: menu prices checked against the brief, sections populated, controls present, no console errors observed during the check.</p></body></html>" }]);
    }
    return complete(eng, claimed, "done", [{ name: "notes.md", content: "notes with observable detail" }]);
  };
  // Auto-resume windows only (server supervisor ticks); manualResume
  // is never passed and no budget extension is requested by a human.
  let r;
  for (let i = 0; i < 6; i++) {
    r = await runOrchestration(engine, rootId, { runMission, env: {} });
    if (r.state === "done" || r.state === "blocked") break;
  }
  assert.equal(r.state, "done", r.detail);
  assert.equal(qaCalls, 2, "QA reran once on repaired code, not retried on same bytes");
  assert.equal(codeCalls, 2, "one build + one bounded gate repair");
  const root = store.get("missions", rootId);
  assert.ok(root.orchestration.modelCalls <= root.orchestration.budget.maxModelCalls);
});

test("fix-a e2e mobile deadlock: blocked QA + dangling dep + non-contiguous steps heal", async () => {
  const { store, engine, rootId } = freshRoot(MOBILE, planSteps);
  const page = compliantShell({ title: "Mobile Repair", objective: MOBILE,
    sections: `<section id="menu"><h2>Services</h2><ul><li>Screen Replacement — Rs 8,000</li><li>Battery — Rs 3,500</li></ul></section>` });
  const step = (n, owner, status, dependsOn, extra = {}) => ({
    n, owner, status, dependsOn, title: `Step ${n}`, detail: "d", check: "c",
    attempts: 1, childMissionId: null, summary: status === "done" ? "done" : null,
    error: null, loadedSkills: [], startedAt: null, finishedAt: null,
    fileGlobs: [], requiresApproval: false, approved: false, artifactBodies: [], ...extra });
  store.update("missions", rootId, { orchestration: {
    state: "running", modelCalls: 8, repairs: 2, gateRepairRounds: 2,
    skillsLoaded: [], history: [], spans: [], checkpoints: [], progressLog: [], leases: [],
    effort: { tier: "simple-one-page", maxParallel: 2, maxModelCalls: 12 },
    budget: { maxModelCalls: 12, maxWallMs: 20 * 60 * 1000, maxRepairs: 12 },
    startedAt: new Date().toISOString(), startedAtMs: Date.now(), activeMs: 0,
    steps: [
      step(1, "main-office", "done", []),
      step(3, "code", "done", [1], { artifactBodies: [{ name: "index.html", content: page, owner: "code", step: 3 }] }),
      step(5, "qa", "blocked", [3, 99], { gate: "qa" }),
      step(7, "main-office", "pending", [5]),
    ] } });
  let qaCalls = 0;
  const runMission = async (eng, claimed) => {
    if (claimed.factory === "qa") {
      qaCalls++;
      return complete(eng, claimed, "QA checked repair prices: exact, pass",
        [{ name: "qa-report.html", content: "<html><body><h1>QA Report</h1><p>QA verdict recorded with observable evidence: menu prices checked against the brief, sections populated, controls present, no console errors observed during the check.</p></body></html>" }]);
    }
    return complete(eng, claimed, "done", [{ name: "notes.md", content: "notes with observable detail" }]);
  };
  const r = await runOrchestration(engine, rootId, { runMission, env: {} });
  assert.equal(r.state, "done", r.detail);
  assert.equal(qaCalls, 1);
  const root = store.get("missions", rootId);
  assert.ok(root.orchestration.deadlockHeals >= 1, "heal recorded, not silent");
  assert.equal(root.status, "verify");
});

test("fix-a e2e budget exhausted but only deterministic report left: completes", async () => {
  const { store, engine, rootId } = freshRoot(CHAI, planSteps);
  const page = compliantShell({ title: "Chai Dhaba", objective: CHAI,
    sections: `<section id="menu"><h2>Menu</h2><ul><li>Doodh Patti — Rs 150</li><li>Kashmiri Chai — Rs 250</li><li>Bun Kebab — Rs 200</li></ul></section>` });
  const step = (n, owner, status, dependsOn, extra = {}) => ({
    n, owner, status, dependsOn, title: `Step ${n}`, detail: "d", check: "c",
    attempts: 1, childMissionId: null, summary: status === "done" ? "done" : null,
    error: null, loadedSkills: [], startedAt: null, finishedAt: null,
    fileGlobs: [], requiresApproval: false, approved: false, artifactBodies: [], ...extra });
  store.update("missions", rootId, { orchestration: {
    state: "running", modelCalls: 8, repairs: 0, gateRepairRounds: 0,
    skillsLoaded: [], history: [], spans: [], checkpoints: [], progressLog: [], leases: [],
    effort: { tier: "simple-one-page", maxParallel: 2, maxModelCalls: 8 },
    budget: { maxModelCalls: 8, maxWallMs: 20 * 60 * 1000, maxRepairs: 12 },
    startedAt: new Date().toISOString(), startedAtMs: Date.now(), activeMs: 0,
    steps: [
      step(1, "main-office", "done", []),
      step(2, "code", "done", [1], { artifactBodies: [{ name: "index.html", content: page, owner: "code", step: 2 }] }),
      step(3, "qa", "done", [2], { gate: "qa" }),
      step(4, "main-office", "pending", [2, 3]),
    ] } });
  const runMission = async () => { throw new Error("no model call may be spent"); };
  const r = await runOrchestration(engine, rootId, { runMission, env: {} });
  assert.equal(r.state, "done", r.detail);
  assert.equal(store.get("missions", rootId).orchestration.modelCalls, 8, "zero extra model calls");
});
