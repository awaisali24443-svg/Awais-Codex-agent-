// Phase 0 live failure 2026-12-30 night: preliminary chai 5/5 steps but
// root stayed running (DONE 0), steps reset after reload; exact Task 1
// 2/6 Design child could not claim (parallel cap/lease), preview menu blank.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { deterministicPlan } from "../modules/planner/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";
import { fullQaGate, executionGate } from "../modules/orchestration/better.js";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
async function rootWithPlan(engine, store, objective) {
  const { mission } = engine.createMission({ factory: "main-office", title: objective.slice(0, 80), objective });
  store.update("missions", mission.id, {
    plan: deterministicPlan({ objective, factories: FACTORIES, skills: [] }),
    submission: { state: "planned" } });
  return store.get("missions", mission.id);
}

test("deadline pause shortens root lease so auto-resume is seconds, not 600s", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store, "Build a dashboard app for clinic appointments");
  let t = Date.now();
  const r = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" },
    deadlineMs: 5000, nowMs: () => (t += 100000) });
  assert.equal(r.reason, "deadline_pause");
  const after = store.get("missions", root.id);
  assert.ok(after.lease.expiresAt - after.lease.heartbeatAt <= 5000,
    `pause lease must be short, got ${after.lease.expiresAt - after.lease.heartbeatAt}ms`);
  assert.ok(after.orchestration.nextResumeAt, "nextResumeAt recorded");
});

test("claim_wait: child unclaimable -> pending, attempt unspent, short lease, no busy loop", async () => {
  const store = new Store(null); const engine = new Engine(store);
  // Fill parallel cap with 3 unrelated running missions (stale roots).
  for (let i = 0; i < 3; i++) {
    const { mission } = engine.createMission({ factory: "code", title: `stale ${i}`, objective: "x" });
    store.update("missions", mission.id, { status: "running",
      lease: { owner: "other", token: `t${i}`, fence: 1, claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 } });
  }
  const root = await rootWithPlan(engine, store, "Build a landing page website for a chai dhaba with menu and prices in Rs");
  const r = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r.reason, "claim_wait", JSON.stringify(r));
  const after = store.get("missions", root.id);
  const waiting = after.orchestration.steps.find((s) => /could not be claimed/.test(s.error || ""));
  assert.ok(waiting, "waiting step recorded");
  assert.equal(waiting.status, "pending");
  assert.equal(waiting.attempts, 0, "attempt not spent on claim wait");
  assert.ok(after.lease.expiresAt - after.lease.heartbeatAt <= 5000, "short pause lease");
});

test("child claim ignores its own supervisor root lease", () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission: root } = engine.createMission({ factory: "main-office", title: "root", objective: "build" });
  store.update("missions", root.id, { status: "running",
    lease: { owner: "main-office:orchestrator:x", token: "t", fence: 1, claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 } });
  for (let i = 0; i < 2; i++) {
    const { mission } = engine.createMission({ factory: "code", title: `other ${i}`, objective: "x" });
    store.update("missions", mission.id, { status: "running",
      lease: { owner: "other", token: `o${i}`, fence: 1, claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 } });
  }
  const { mission: child } = engine.createMission({ factory: "design", title: "Design", objective: "design",
    parentMissionId: root.id, rootMissionId: root.id });
  assert.ok(engine.claimMission(child.id, "main-office:orch-3"), "root lease must not starve its child");
});

test("all-done root finalizes to verify even when parallel cap is full", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store, "Build a landing page website for a bakery");
  const r1 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r1.ok, true, r1.detail);
  assert.equal(store.get("missions", root.id).status, "verify");
  // Simulate preliminary chai: orch done, root back to running, cap full.
  for (let i = 0; i < 3; i++) {
    const { mission } = engine.createMission({ factory: "code", title: `cap ${i}`, objective: "x" });
    store.update("missions", mission.id, { status: "running",
      lease: { owner: "other", token: `c${i}`, fence: 1, claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 } });
  }
  store.update("missions", root.id, { status: "queued", lease: null });
  const r2 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(r2.ok, true, r2.detail);
  assert.equal(store.get("missions", root.id).status, "verify", "finalize heal, not stuck running/queued");
});

test("merge: stale supervisor cannot regress done steps or resurrect 600s lease", () => {
  const base = emptyState();
  const orch = (steps, rev) => ({ state: "running", rev, modelCalls: rev, repairs: 0, history: [], skillsLoaded: [], steps });
  const done = { n: 1, owner: "code", status: "done", attempts: 1, artifactBodies: [{ name: "index.html", step: 1, content: "x".repeat(500) }] };
  const pending = { n: 1, owner: "code", status: "pending", attempts: 0, artifactBodies: [] };
  const mk = (o, lease, updatedAt) => ({ ...emptyState(), missions: [{ id: "m1", status: "running", updatedAt, orchestration: o, lease }] });
  base.missions = [{ id: "m1", status: "running", updatedAt: "2026-12-30T00:00:00Z",
    orchestration: orch([pending], 1),
    lease: { owner: "main-office:orchestrator:a", token: "t", fence: 1, claimedAt: 100, heartbeatAt: 100, expiresAt: 600100 } }];
  const local = mk(orch([pending], 2),
    { owner: "main-office:orchestrator:a", token: "t", fence: 1, claimedAt: 100, heartbeatAt: 200, expiresAt: 600200 },
    "2026-12-30T00:02:00Z"); // stale window, newer updatedAt
  const remote = mk(orch([done], 5),
    { owner: "main-office:orchestrator:a", token: "t", fence: 1, claimedAt: 100, heartbeatAt: 300, expiresAt: 5300 },
    "2026-12-30T00:01:00Z"); // done + pause-shortened lease
  const out = mergeStates(base, local, remote).missions[0];
  assert.equal(out.orchestration.steps[0].status, "done", "done step never regresses");
  assert.equal(out.orchestration.steps[0].artifactBodies[0].content.length, 500);
  assert.equal(out.lease.expiresAt, 5300, "shortened pause lease wins by heartbeatAt");
});

test("QA: blank menu blocks, populated menu passes, dialog still passes", () => {
  const shell = (inner, script = "") => [{ name: "index.html", content:
    `<!doctype html><html lang="en"><head><title>Subah Ki Chai</title><meta name="viewport" content="width=device-width"><meta name="description" content="chai dhaba shabqadar menu"></head><body><h1>Subah Ki Chai</h1><p>Welcome to our dhaba in Shabqadar, open daily for fresh chai and snacks for everyone.</p><p>Fresh doodh patti, paratha, anda and snacks served hot all day for travellers, students and families passing through Shabqadar bazaar.</p><p>Fresh doodh patti, paratha, anda and snacks served hot all day for travellers, students and families passing through Shabqadar bazaar.</p><p>Fresh doodh patti, paratha, anda and snacks served hot all day for travellers, students and families passing through Shabqadar bazaar.</p><p>Fresh doodh patti, paratha, anda and snacks served hot all day for travellers, students and families passing through Shabqadar bazaar.</p>${inner}<script>${script}</script></body></html>` }];
  const blank = fullQaGate(shell(`<section><h2>Menu</h2><div id="menuList"></div></section>`),
    "Build a landing page with menu items and prices in Rs");
  assert.equal(blank.ok, false, JSON.stringify(blank.findings));
  assert.ok(blank.findings.some((f) => f.check === "objective-content"));
  const full = fullQaGate(shell(`<p>Family seating, takeaway and WhatsApp orders are available every day from morning to night.</p><p>Visit us in Shabqadar bazaar for fresh chai, paratha, anda and snacks at honest prices.</p><section><h2>Menu</h2><ul><li>Doodh Patti Rs 80</li><li>Paratha Rs 60</li><li>Anda Rs 50</li></ul></section>`),
    "Build a landing page with menu items and prices in Rs");
  assert.equal(full.ok, true, JSON.stringify(full.findings));
  const dlg = executionGate(shell(`<dialog id="b"></dialog>`,
    `document.querySelectorAll(".x")[0].addEventListener("click",()=>document.getElementById("b").showModal());`));
  assert.equal(dlg.ok, true, JSON.stringify(dlg.findings));
});

test("gate blocker dispatches bounded repair step instead of dead-end block", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const root = await rootWithPlan(engine, store, "Build a landing page website for a chai dhaba with menu and prices in Rs");
  let repaired = false;
  const runner = async (eng, claimed, opts) => {
    if (/Fix .* gate defects/.test(claimed.title)) {
      repaired = true;
      const ev = { status: "done", summary: "fixed menu with prices", artifacts: [{ name: "index.html", content:
        `<!doctype html><html lang="en"><head><title>Chai</title><meta name="viewport" content="width=device-width"><meta name="description" content="chai dhaba menu prices"></head><body><h1>Subah Ki Chai</h1><p>Fresh chai dhaba in Shabqadar open daily, welcome everyone for doodh patti and paratha.</p><p>Hot fresh snacks and chai served all day for families, students and travellers in Shabqadar bazaar.</p><p>Hot fresh snacks and chai served all day for families, students and travellers in Shabqadar bazaar.</p><p>Hot fresh snacks and chai served all day for families, students and travellers in Shabqadar bazaar.</p><p>Hot fresh snacks and chai served all day for families, students and travellers in Shabqadar bazaar.</p><p>Hot fresh snacks and chai served all day for families, students and travellers in Shabqadar bazaar.</p><p>Family seating, takeaway and WhatsApp orders are available every day from morning to night.</p><p>Visit us in Shabqadar bazaar for fresh chai, paratha, anda and snacks at honest prices.</p><section><h2>Menu</h2><ul><li>Doodh Patti Rs 80</li><li>Paratha Rs 60</li><li>Anda Rs 50</li></ul></section></body></html>` }],
        evidence: ["menu populated"], risks: [], next: "none" };
      eng.completeToVerify(claimed.id, claimed.lease.owner, ev, claimed.lease.token);
      return { ok: true };
    }
    return runMission(eng, claimed, { env: { BEAST_MOCK: "1" } });
  };
  // Mock pages carry no menu/prices -> objective gate must repair, not block forever.
  let r = await runOrchestration(engine, root.id, { runMission: runner, env: { BEAST_MOCK: "1" } });
  for (let i = 0; i < 4 && r.reason === "gate_repair"; i++) { await new Promise((res) => setTimeout(res, 10));
    r = await runOrchestration(engine, root.id, { runMission: runner, env: { BEAST_MOCK: "1" } }); }
  assert.ok(repaired, "repair step ran");
  assert.equal(r.ok, true, r.detail);
  assert.equal(store.get("missions", root.id).status, "verify");
});

test("UI auto-resume covers all-done, orch-done and claim-wait roots", () => {
  assert.match(app, /allDone \|\| m\.orchestration\.state === "done"/);
  assert.match(app, /claimWait/);
  assert.match(app, /nextResumeAt/);
  assert.match(app, /Auto-resume failed/);
});
