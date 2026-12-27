// Hardening round 3 (2026-12-27 browser retest residuals): repair left a
// duplicate queued Deploy task (project 6/7, Deploy "2 active"); desktop
// specialist list hidden/covered under Sections menu.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { createClientProject, planMissions, reconcileProjectDuplicates, runProjectPipeline, approveGate, generateHandover, SUPERSEDABLE_DUPLICATE_STATES } from "../modules/pipeline/backend.js";
import { canTransition } from "../modules/missions/backend.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

function project(store, engine) {
  const { project } = createClientProject(store, { clientName: "T", projectName: "dup-test", intake: { features: ["Core"] } });
  return store.get("projects", project.id);
}

test("round3-1: re-planning never duplicates a stage, even if objective wording changed", () => {
  const store = new Store(null); const engine = new Engine(store);
  const p = project(store, engine);
  const first = planMissions(engine, p);
  assert.equal(first.length, 6);
  // Simulate round-2 wording change: stored objective/key differ from plan.
  const dep = first.find((m) => m.factory === "deploy");
  store.update("missions", dep.id, { objective: "old wording", idempotencyKey: "deploy:old:objective" });
  const second = planMissions(engine, store.get("projects", p.id));
  const third = planMissions(engine, store.get("projects", p.id));
  const all = store.all("missions", (m) => m.projectId === p.id);
  assert.equal(all.length, 6, "no duplicate missions created");
  assert.equal(second.find((m) => m.factory === "deploy").id, dep.id, "same Deploy mission reused");
  assert.equal(third.find((m) => m.factory === "deploy").id, dep.id);
  assert.equal(all.filter((m) => m.factory === "deploy" && ["queued", "running", "verify"].includes(m.status)).length, 1, "Deploy 1 active, not 2");
  assert.match(first.find((m) => m.factory === "qa").idempotencyKey, new RegExp(`^pipeline:${p.id}:qa$`), "stable pipeline key");
});

test("round3-2: stale duplicate superseded (recorded, not deleted) when verified same-stage exists", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const p = project(store, engine);
  const planned = planMissions(engine, p);
  for (const m of planned) store.update("missions", m.id, { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
  // Legacy duplicate as in live data: extra queued Deploy, different key.
  const dup = store.insert("missions", { projectId: p.id, clientId: p.clientId, factory: "deploy", kind: "task",
    title: "Deploy check: dup-test", objective: "new wording", status: "queued", idempotencyKey: "deploy:new:objective",
    requestCount: 0, requests: [] });
  store.update("projects", p.id, { stage: "qa" });
  approveGate(store, p.id, "deploy");
  const report = await runProjectPipeline(engine, p.id, { env: {} });
  const after = store.get("missions", dup.id);
  assert.equal(after.status, "superseded");
  assert.equal(after.supersededBy, planned.find((m) => m.factory === "deploy").id);
  assert.match(after.supersededReason, /stale duplicate deploy/);
  assert.ok(store.get("missions", dup.id), "record kept, not deleted");
  assert.ok(report.steps.some((s) => /superseded 1 stale duplicate/.test(s)), "pipeline reports it honestly");
  assert.equal(report.stage, "handover", "pipeline completes despite stale duplicate");
  const bundle = generateHandover(store, p.id);
  assert.equal(bundle.doneCount, 6); assert.equal(bundle.totalCount, 6, "6/6, not 6/7");
  assert.equal(bundle.supersededCount, 1);
});

test("round3-3: no supersede without verified same-stage; running duplicate untouched", () => {
  const store = new Store(null); const engine = new Engine(store);
  const p = project(store, engine);
  const planned = planMissions(engine, p);
  const dup = store.insert("missions", { projectId: p.id, factory: "deploy", kind: "task", title: "Deploy check: dup-test",
    objective: "x", status: "queued", idempotencyKey: "legacy-dup", requestCount: 0, requests: [] });
  assert.deepEqual(reconcileProjectDuplicates(engine, p.id), [], "nothing verified yet -> nothing superseded");
  store.update("missions", planned.find((m) => m.factory === "deploy").id,
    { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
  store.update("missions", dup.id, { status: "running" });
  assert.deepEqual(reconcileProjectDuplicates(engine, p.id), [], "running work never superseded");
  assert.equal(store.get("missions", dup.id).status, "running");
});

test("round3-4: desktop sidebar — menu in flow, specialist list scroll region, no overlay padding", () => {
  assert.ok(html.includes('id="factoryList" data-specialists="scroll-region"'), "specialist scroll region marker");
  assert.ok(js.includes("placeSectionsMenu"), "menu placement fn");
  assert.ok(js.includes('nav.dataset.placed = "sidebar"'), "desktop: menu inside sidebar");
  assert.ok(js.includes('nav.dataset.placed = "mobile"'), "mobile: menu back outside drawer");
  assert.ok(js.includes('window.matchMedia("(min-width: 860px)")'), "breakpoint matches CSS");
  assert.ok(css.includes("#factoryList{overflow-y:auto;flex:1 1 auto;min-height:0"), "list flex scroll region");
  assert.ok(css.includes("#sidebar #mobileNav{position:static"), "desktop menu static in flow, not fixed overlay");
  assert.ok(!css.includes("padding-bottom:296px") && !css.includes("padding-bottom:300px"), "no giant padding reservation crushing list");
  assert.ok(css.includes("@media(max-width:859px)") && css.includes("#mobileNav{position:fixed;left:0;right:0;bottom:0"), "mobile bottom nav unchanged");
});

test("round3-5: project counts exclude superseded with honest note", () => {
  assert.ok(js.includes('m.status !== "superseded"'), "counts filter superseded");
  assert.ok(js.includes("superseded duplicate(s) (recorded, not counted)"), "honest UI note");
});

test("round3-6: verify-state duplicate superseded — live 6/7 becomes 6/6, handover clean", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const p = project(store, engine);
  const planned = planMissions(engine, p);
  for (const m of planned) store.update("missions", m.id, { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
  // Exact live shape: duplicate Deploy finished and awaits verify beside
  // the verified Deploy; project showed 6/7, Deploy "2 active".
  const dup = store.insert("missions", { projectId: p.id, clientId: p.clientId, factory: "deploy", kind: "task",
    title: "Deploy check: dup-test", objective: "new wording", status: "verify", idempotencyKey: "deploy:verify:dup",
    evidence: { status: "done", summary: "dup output", artifacts: ["x"], evidence: ["y"] },
    requestCount: 1, requests: [{ n: 1 }] });
  store.update("projects", p.id, { stage: "qa" });
  approveGate(store, p.id, "deploy");
  const report = await runProjectPipeline(engine, p.id, { env: {} });
  const after = store.get("missions", dup.id);
  assert.equal(after.status, "superseded", "verify duplicate superseded, not left active");
  assert.equal(after.supersededBy, planned.find((m) => m.factory === "deploy").id);
  assert.match(after.supersededReason, /stale duplicate deploy/);
  assert.ok(after.supersededAt, "recorded timestamp");
  assert.equal(after.evidence.summary, "dup output", "awaiting-verify output preserved on record, not deleted");
  assert.ok(report.steps.some((s) => /superseded 1 stale duplicate/.test(s)), "pipeline reports it honestly");
  const ms = store.all("missions", (m) => m.projectId === p.id && m.status !== "superseded");
  assert.equal(ms.filter((m) => m.status === "done").length, 6);
  assert.equal(ms.length, 6, "counts 6/6, not 6/7");
  assert.equal(ms.filter((m) => m.factory === "deploy" && ["queued", "running", "verify"].includes(m.status)).length, 0, "Deploy no longer 2 active");
  const bundle = generateHandover(store, p.id);
  assert.equal(bundle.doneCount, 6); assert.equal(bundle.totalCount, 6);
  assert.equal(bundle.supersededCount, 1, "honest superseded note in handover");
  assert.equal(bundle.draft, false, "handover not draft");
});

test("round3-7: every non-running duplicate state superseded uniformly; running/done/verified untouched", () => {
  assert.deepEqual(SUPERSEDABLE_DUPLICATE_STATES, ["queued", "blocked", "failed", "verify"]);
  assert.equal(canTransition("verify", "superseded"), true);
  assert.equal(canTransition("running", "superseded"), false, "in-flight work never cut");
  assert.equal(canTransition("done", "superseded"), false, "verified mission never superseded");
  for (const state of SUPERSEDABLE_DUPLICATE_STATES) {
    const store = new Store(null); const engine = new Engine(store);
    const p = project(store, engine);
    const planned = planMissions(engine, p);
    const verified = planned.find((m) => m.factory === "deploy");
    const dup = store.insert("missions", { projectId: p.id, factory: "deploy", kind: "task", title: "Deploy check: dup-test",
      objective: "x", status: state, idempotencyKey: `legacy-${state}`, requestCount: 0, requests: [] });
    assert.deepEqual(reconcileProjectDuplicates(engine, p.id), [], `${state}: no supersede without verified same-stage`);
    assert.equal(store.get("missions", dup.id).status, state);
    store.update("missions", verified.id, { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
    assert.deepEqual(reconcileProjectDuplicates(engine, p.id), [dup.id], `${state}: superseded once verified exists`);
    assert.equal(store.get("missions", dup.id).status, "superseded");
    assert.equal(store.get("missions", dup.id).supersededBy, verified.id);
    assert.equal(store.get("missions", verified.id).status, "done", "verified untouched");
    assert.deepEqual(reconcileProjectDuplicates(engine, p.id), [], `${state}: idempotent second run`);
  }
  // Running duplicate + a second done duplicate: neither superseded.
  const store = new Store(null); const engine = new Engine(store);
  const p = project(store, engine);
  const planned = planMissions(engine, p);
  store.update("missions", planned.find((m) => m.factory === "deploy").id,
    { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
  const running = store.insert("missions", { projectId: p.id, factory: "deploy", kind: "task", title: "Deploy check: dup-test",
    objective: "x", status: "running", idempotencyKey: "legacy-running", requestCount: 1, requests: [{ n: 1 }] });
  assert.deepEqual(reconcileProjectDuplicates(engine, p.id), [], "running duplicate untouched even with verified present");
  assert.equal(store.get("missions", running.id).status, "running");
});
