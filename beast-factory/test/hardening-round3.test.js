// Hardening round 3 (2026-12-27 browser retest residuals): repair left a
// duplicate queued Deploy task (project 6/7, Deploy "2 active"); desktop
// specialist list hidden/covered under Sections menu.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { createClientProject, planMissions, reconcileProjectDuplicates, runProjectPipeline, approveGate, generateHandover } from "../modules/pipeline/backend.js";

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
