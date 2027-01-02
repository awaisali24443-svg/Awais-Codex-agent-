// Phase0 FAIL regressions (2026-12-31): 5/5 blocked at Code step —
// primary timeout starved fallback, one fallback only, budget extended
// 4x no progress, DB probe pause up to 600s, UI auto-resumed blocked
// cards, no deterministic page when models down. Fake fetch only.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runNext, primaryTimeoutMs, fallbackTimeoutMs, chainEligible,
  templateFallbackPage, extractSuppliedFacts } from "../src/workers.js";
import { extendBudgetOnResume, fullQaGate } from "../modules/orchestration/backend.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";
import { PostgresStore } from "../modules/storage/postgres.js";
import { autoResumePriority } from "../public/app-js/resume-policy.js";

const env = { GEMINI_API_KEY: "fake" };
function evidenceText(prompt) {
  const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
  return JSON.stringify({ status: "done", summary: "done via chain", artifacts: ["a"],
    evidence: ["proof"], risks: [], next: "none",
    skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
function fakeGemini(script) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url); calls.push(u);
    const body = opts.body ? JSON.parse(opts.body) : {};
    const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
    const jsonRes = (status, obj) => ({ ok: status < 300, status, json: async () => obj,
      text: async () => JSON.stringify(obj), headers: { get: () => "application/json" } });
    const model = decodeURIComponent(u.match(/models\/([^:]+):(?:stream)?[gG]enerateContent/)[1]);
    const o = script[model] ?? "ok";
    if (o === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
    if (o !== "ok") return jsonRes(o, { error: { message: "This model is experiencing high demand" } });
    return jsonRes(200, { candidates: [{ content: { parts: [{ text: evidenceText(prompt) }] } }] });
  };
  return { fetchImpl, calls };
}
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };

test("phase0: primary timeout never starves the fallback window", () => {
  const now = 1_000_000, deadline = now + 150000;
  const primary = primaryTimeoutMs({ deadline, now });
  assert.ok(primary <= 55000, `primary ${primary}`);
  assert.ok(deadline - now - primary >= 50000, "fallback reserve kept");
  assert.ok(fallbackTimeoutMs({ deadline, now }) <= 55000);
  assert.equal(chainEligible({ kind: "503", attemptsThisRun: 2, requestCount: 2, cap: 6 }), true);
  assert.equal(chainEligible({ kind: "503", attemptsThisRun: 3, requestCount: 3, cap: 6 }), false);
  assert.equal(chainEligible({ kind: "429", attemptsThisRun: 2, requestCount: 2, cap: 6 }), false);
});

test("phase0: 503 chain switches to third model in one window", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "architect", title: "Spec", objective: "design", modelId: "helium" });
  const { fetchImpl, calls } = fakeGemini({ "gemini-helium": 503, "gemini-3.5-flash-lite": 503 });
  const r = await runNext(engine, { factory: "architect", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.length, 3, "primary + 2 fallbacks, no cross-window wait");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify"); assert.equal(m.requestCount, 3);
  assert.deepEqual(m.requests.map((x) => x.modelId), ["helium", "flash-lite-3-5", "hydrogen"]);
});

test("phase0: all models down on page mission -> template page, not blocked", async () => {
  const { store, engine } = fresh();
  const objective = "Build a landing page website for Noor Coffee, menu Espresso Rs 350, Latte Rs 450, open 8am to 10pm daily, call 0300 1234567, in Main Bazaar";
  const { mission } = engine.createMission({ factory: "code", title: "Noor Coffee website", objective, modelId: "helium" });
  const { fetchImpl, calls } = fakeGemini({ "gemini-helium": 503, "gemini-3.5-flash-lite": "timeout", "gemini-4-hydrogen": 503 });
  const r = await runNext(engine, { factory: "code", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.templateFallback, true);
  assert.equal(calls.length, 3);
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify", "user gets preview/publish, not a block");
  const body = store.all("artifacts", (a) => a.missionId === mission.id && a.content)[0]?.content || "";
  assert.match(body, /tel:03001234567/);
  assert.match(body, /Rs 350/); assert.match(body, /8am to 10pm/i);
  assert.match(body, /WAIS template while AI models were unavailable/);
  const gate = fullQaGate([{ name: "index.html", owner: "code", content: body }], objective);
  assert.equal(gate.ok, true, JSON.stringify(gate.findings.filter((f) => f.severity === "blocker")));
});

test("phase0: template page invents no phone/hours/prices when unsupplied", () => {
  const page = templateFallbackPage({ title: "City Bakery website", objective: "bakery landing page website" });
  assert.doesNotMatch(page, /tel:/);
  assert.doesNotMatch(page, /Rs \d/);
  assert.match(page, /message us to confirm/);
  assert.equal(extractSuppliedFacts("no facts here").phone, null);
  const bare = antiSlopGate([{ name: "index.html", owner: "code", content: page }], "bakery landing page website");
  assert.ok(!bare.findings.some((f) => f.check === "slop:tel-link" && f.severity === "blocker"));
  const supplied = antiSlopGate([{ name: "index.html", owner: "code", content: page }],
    "bakery website call 0300 1234567 open 8am to 10pm");
  assert.ok(supplied.findings.some((f) => f.check === "slop:tel-link" && f.severity === "blocker"));
});

test("phase0: budget extension only with progress or manual; waits never extend", () => {
  const orch = { modelCalls: 25, repairs: 0, budget: { maxModelCalls: 25, maxWallMs: 1000, maxRepairs: 12 },
    steps: [{ status: "done" }, { status: "pending" }] };
  const first = extendBudgetOnResume(orch, {});
  assert.equal(first.ok, true); assert.equal(first.extended, true);
  const wall = orch.budget.maxWallMs;
  const second = extendBudgetOnResume(orch, {});
  assert.equal(second.ok, false); assert.equal(second.reason, "no_progress_budget");
  const wait = extendBudgetOnResume(orch, { countNoProgress: false, reason: "window_resume" });
  assert.equal(wait.ok, true); assert.equal(wait.extended, false);
  assert.equal(orch.budget.maxWallMs, wall, "wait did not extend budget");
  orch.steps[1].status = "done";
  assert.equal(extendBudgetOnResume(orch, {}).extended, true);
  const orch2 = { modelCalls: 25, repairs: 0, budget: { maxModelCalls: 25, maxWallMs: 1000, maxRepairs: 12 },
    steps: [{ status: "pending" }], budgetExt: { count: 4, lastDone: 0, noProgress: 4 } };
  assert.equal(extendBudgetOnResume(orch2, {}).ok, false);
  assert.equal(extendBudgetOnResume(orch2, { manual: true }).extended, true, "owner Run always can");
});

test("phase0: DB probe backoff capped at 60s, pause never reads as forever", () => {
  let now = 1_000_000;
  const store = new PostgresStore("postgres://u:p@host.example:5432/db", { now: () => now });
  store.loaded = true;
  for (let i = 0; i < 8; i++) {
    store.enterDegraded(new Error("connection timeout"));
    assert.ok(store.nextProbeAt - now <= 60000, `probe in ${store.nextProbeAt - now}ms`);
    assert.ok(store.nextProbeAt - now > 0);
    now = store.nextProbeAt + 1;
  }
});

test("phase0: blocked is stable — auto-resume only due waits", () => {
  const now = 2_000_000;
  const terminal = { id: "r1", status: "blocked", orchestration: { state: "blocked",
    steps: [{ n: 1, status: "done" }, { n: 2, status: "failed" }] } };
  assert.equal(autoResumePriority(terminal, [terminal], { now, lastResumeAt: 0 }), null);
  const dueWait = { id: "r2", status: "blocked", orchestration: { state: "blocked",
    nextResumeAt: new Date(now - 1000).toISOString(),
    steps: [{ n: 1, status: "done" }, { n: 2, status: "pending" }] } };
  assert.equal(autoResumePriority(dueWait, [dueWait], { now, lastResumeAt: 0 }), 2);
  const futureWait = { ...dueWait, id: "r3", orchestration: { ...dueWait.orchestration,
    nextResumeAt: new Date(now + 60000).toISOString() } };
  assert.equal(autoResumePriority(futureWait, [futureWait], { now, lastResumeAt: 0 }), null);
  const gateRepair = { id: "r4", status: "blocked", orchestration: { state: "blocked",
    steps: [{ n: 1, status: "done" }, { n: 2, status: "pending", gateRepair: "executable" }] } };
  assert.equal(autoResumePriority(gateRepair, [gateRepair], { now, lastResumeAt: 0 }), 2);
});
test("template name not generic phrase, bare numbers not prices",()=>{
  const page=templateFallbackPage({title:"WAIS Live Test Tutor",objective:"Build a landing page for a tutor in Shabqadar, open 33 hours, Math Class Rs 3,000/month WhatsApp order"});
  assert.ok(page.includes("<title>Tutor</title>"),page.slice(0,300));
  assert.ok(!page.includes("Rs 33<")&&!page.includes("sickn"),"bare number leaked as price");
  assert.ok(page.includes("Math Class")&&page.includes("Rs 3,000"));
});
