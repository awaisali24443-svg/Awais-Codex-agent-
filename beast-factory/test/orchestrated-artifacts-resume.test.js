// Orchestrated artifacts [object Object] / no preview-download,
// auto-resume on open, Full result disclosure dead (2026-12-30).
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";

const app = readAppJs();

test("orchestrated root registers artifacts: strings+refs, preview/download rows exist", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const objective = "Build a landing page website for Noor Coffee";
  const { mission } = engine.createMission({ factory: "main-office", title: objective, objective });
  store.update("missions", mission.id, {
    plan: deterministicPlan({ objective, factories: FACTORIES, skills: [] }),
    submission: { state: "planned" } });
  const r = await runOrchestration(engine, mission.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.ok, true, r.detail);
  const root = store.get("missions", mission.id);
  assert.ok(root.evidence.artifacts.length, "artifacts present");
  for (const a of root.evidence.artifacts)
    assert.equal(typeof a, "string", `evidence artifact must not be object: ${JSON.stringify(a).slice(0, 80)}`);
  assert.ok(root.evidence.artifactRefs?.length, "artifactRefs present");
  const rows = store.all("artifacts", (a) => a.missionId === mission.id && a.content);
  assert.ok(rows.length, "registry rows under ROOT mission with bodies (preview/download)");
});

test("UI: object artifacts healed, child registry included, esc never [object Object]", () => {
  assert.match(app, /childIds\.has\(a\.missionId\)/);
  assert.match(app, /legacy orchestrated entry, never "\[object Object\]"/);
  assert.match(app, /data-art-preview-inline/);
  assert.match(app, /s && typeof s === "object" \? \(s\.name \|\| s\.summary/);
});

test("UI: Full result disclosure keyed, survives poll re-render", () => {
  assert.match(app, /data-details-key="\$\{esc\(m\.id\)\}:full"/);
  assert.match(app, /details\[data-details-key\]/);
  assert.doesNotMatch(app, /d\.open \? i : -1/); // index restore gone
  // F7: deferral is editable-controls only — BUTTON/SUMMARY focus froze
  // the board + footer warning after every tap.
  assert.match(app, /\["INPUT", "TEXTAREA", "SELECT"\]/);
  assert.doesNotMatch(app, /"BUTTON", "SUMMARY"/);
});

test("UI: auto-resume on open + poll, guarded retry", () => {
  assert.match(app, /maybeAutoResume\(\); \/\/ on open/);
  assert.match(app, /if \(maybeAutoResume\(\)\) return;/);
  assert.match(app, /orchResumeAt/);
  assert.match(app, /\["running", "blocked", "done"\]\.includes\(m\.orchestration\.state\)/);
});
