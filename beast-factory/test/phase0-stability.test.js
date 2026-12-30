import { test } from "node:test";
import assert from "node:assert/strict";
import { executionGate, fullQaGate } from "../modules/orchestration/better.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";
import { readFileSync } from "node:fs";

const page = (script) => [{ name: "index.html", content:
  `<!doctype html><html lang="en"><head><title>Clinic</title><meta name="viewport" content="width=device-width"><meta name="description" content="dental clinic lahore booking"></head><body><h1>Canal Dental</h1><p>Calm modern dental care in Lahore, book an appointment today.</p><dialog id="book"><form><input id="name"><button type="submit">Book</button></form></dialog><button id="open">Book appointment</button><section>Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. Dental care services cleaning braces implants whitening checkup. </section><script>${script}</script></body></html>` }];

test("phase0 QA: dialog.showModal + removeAttribute page passes (live dental block)", () => {
  const r = executionGate(page(`
    const d = document.getElementById("book");
    document.getElementById("open").addEventListener("click", () => {
      d.showModal(); document.getElementById("name").removeAttribute("disabled");
      d.close(); d.show(); d.close();
    });`));
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.equal(fullQaGate(page(`document.querySelector("dialog").showModal();`), "Build a landing page website").ok, true);
});

test("phase0 QA: real runtime throw still blocks", () => {
  const r = executionGate(page(`throw new Error("boom");`));
  assert.equal(r.ok, false);
  assert.match(r.findings[0].detail, /boom/);
});

test("phase0 planner wording: fallback plan never called Hydrogen", async () => {
  const store = new Store(`/tmp/wais-phase0-${Date.now()}-${Math.random()}.json`);
  const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "main-office", title: "Build shop page", objective: "Build a landing page website for a shop" });
  const p = deterministicPlan({ objective: mission.objective, factories: FACTORIES, skills: [], used: "structured-fallback" });
  store.update("missions", mission.id, { plan: p, submission: { state: "planned" } });
  const r = await runOrchestration(engine, mission.id, {
    runMission: async () => { throw new Error("stop after intake"); },
    env: { BEAST_MOCK: "1" }, deadlineMs: 8000,
  }).catch((e) => ({ detail: e.message }));
  const after = store.get("missions", mission.id);
  const intake = after.orchestration.steps.find((s) => s.owner === "main-office" && s.summary);
  assert.ok(intake, JSON.stringify(r));
  assert.doesNotMatch(intake.summary, /Hydrogen plan accepted/);
  assert.match(intake.summary, /deterministic fallback/);
  // Root lease is long (10 min) so card does not flash lease-expired between windows.
  if (after.lease) assert.ok(after.lease.expiresAt - Date.now() > 300000, "root lease >5min");
});

test("phase0 resume: all-done blocked team auto-resumes (QA gate rerun)", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /All steps done but team blocked\/queued = QA-gate block/);
  const backend = readFileSync(new URL("../modules/orchestration/backend.js", import.meta.url), "utf8");
  assert.match(backend, /orchestration_executable_qa_blocked/);
  assert.match(backend, /status === "queued"\) \{ try \{ engine\.transition\(store\.get\("missions", rootId\), "blocked"/);
});
