import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildDag, runOrchestration, orchestrationView } from "../modules/orchestration/backend.js";
import { executionGate, fullQaGate, previewPerRun } from "../modules/orchestration/better.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";

const plan = (steps) => ({ goal: "g", summary: "s", steps, checks: [], risks: [], skills: [] });
const step = (owner, title) => ({ title, owner, detail: `do ${title}`, check: `${title} done` });

test("speed: QA and Security gates parallel over same build, report last", () => {
  const steps = buildDag(plan([
    step("main-office", "Scope"), step("code", "Build page"),
    step("qa", "Verify page"), step("security", "Security check"),
    step("main-office", "Report"),
  ]), "build page");
  assert.deepEqual(steps[2].dependsOn, [2]);
  assert.deepEqual(steps[3].dependsOn, [2]); // not [3]: no gate queue
  assert.deepEqual(steps[4].dependsOn, [2, 3, 4]);
});

test("speed: main-office steps deterministic, zero model calls for them", async () => {
  const store = new Store(`/tmp/wais-speed-${Date.now()}-${Math.random()}.json`);
  const engine = new Engine(store);
  const objective = "Build a landing page website for a tailoring shop with WhatsApp order";
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  store.update("missions", mission.id, {
    plan: deterministicPlan({ objective, factories: FACTORIES, skills: [] }),
    submission: { state: "planned" } });
  const r = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.ok, true, r.detail);
  const after = store.get("missions", mission.id);
  const mo = after.orchestration.steps.filter((s) => s.owner === "main-office");
  assert.ok(mo.length >= 1 && mo.every((s) => s.deterministic && s.status === "done"));
  const children = store.all("missions", (m) => m.parentMissionId === mission.id);
  assert.ok(!children.some((c) => c.factory === "main-office"), "no model child for supervisor steps");
  // Preview-per-run carries real registry links now.
  const ppr = after.evidence.orchestration.previewPerRun;
  assert.ok(ppr.some((x) => x.previewPath?.startsWith("/preview/")), JSON.stringify(ppr));
  assert.ok(orchestrationView(after, store).previewPerRun.some((x) => x.previewPath));
});

test("execution gate: runtime throw + click handler error are blockers", () => {
  const bad = executionGate([{ name: "index.html", content:
    `<html><body><h1>x</h1><script>document.getElementById("b").addEventListener("click",()=>missingFn())</script></body></html>` }]);
  assert.equal(bad.ok, false); assert.equal(bad.clicksSimulated, 1);
  assert.match(bad.findings[0].detail, /throws at runtime/);
  const good = executionGate([{ name: "index.html", content:
    `<html><body><h1>x</h1><script>const el=document.querySelector("h1");el.textContent="hi";document.addEventListener("DOMContentLoaded",()=>{});</script></body></html>` }]);
  assert.equal(good.ok, true, JSON.stringify(good.findings));
  assert.equal(good.browserRun, false); // honest: VM, not browser
  const qa = fullQaGate([{ name: "index.html", content:
    `<html lang="en"><head><title>t page</title><meta name="viewport" content="width=device-width"></head><body><h1>Shop</h1><p>${"real content ".repeat(10)}</p><script>throw new Error("boom")</script></body></html>` }], "landing page");
  assert.equal(qa.ok, false);
  assert.ok(qa.findings.some((f) => f.check === "js-execution"));
});

test("previewPerRun: registry hash gives link, missing gives null (no fake URL)", () => {
  const orch = { checkpoints: [{ afterStep: 2, at: "t", artifactHashes: [{ name: "index.html", hash: "abc123" }, { name: "x.html", hash: "zzz" }] }] };
  const out = previewPerRun(orch, [{ id: "a1", name: "index.html", sha256: "abc123def", content: "<html></html>" }]);
  assert.equal(out[0].previewPath, "/preview/a1");
  assert.equal(out[1].previewPath, null);
});

test("ui speed markers: fast poll/resume, preview chips, primary result", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(app, /status === "running"\) \? 2500/);
  assert.match(app, /childPollDue \? 5000 : 15000/);
  assert.match(app, /Preview per run:/);
  assert.match(app, /primary-badge/);
  assert.match(css, /\.preview-chip/);
  assert.match(css, /\.artifact-primary/);
});
