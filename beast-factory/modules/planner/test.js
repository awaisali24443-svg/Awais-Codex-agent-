// Planner — tests (run: node --test modules/planner/test.js; not yet in the
// package.json suite glob, which is outside this module's ownership).
import { test } from "node:test";
import assert from "node:assert/strict";
import { planTask, deterministicPlan, buildPlannerPrompt, isBuildRequest, PLANNER_LADDER } from "./backend.js";
import { FACTORIES } from "../factories/registry.js";

const skills = [{ name: "writing-plans", purpose: "spec to tasks" }];
const goodPlan = JSON.stringify({
  goal: "Build a shop app", summary: "Long summary of the whole approach.",
  steps: [
    { title: "Scope", owner: "main-office", detail: "Restate brief.", check: "Brief written." },
    { title: "Build", owner: "code", detail: "Build the app fully.", check: "App runs." },
    { title: "Verify", owner: "qa", detail: "Test checkout.", check: "Tests pass." },
    { title: "Bad owner", owner: "nobody", detail: "Rerouted step.", check: "Owner fixed." },
  ],
  checks: ["App runs"], risks: ["Missing prices"], skills: ["writing-plans", "invented"],
});

test("planner: Hydrogen first, valid plan parsed, invalid owner -> main-office", async () => {
  const calls = [];
  const plan = await planTask({ objective: "build a shop app", factories: FACTORIES, skills,
    callModel: async (modelId, prompt) => { calls.push(modelId); assert.match(prompt, /writing-plans/); return goodPlan; } });
  assert.deepEqual(calls, ["hydrogen"]);
  assert.equal(plan.planner.requested, "hydrogen");
  assert.equal(plan.planner.used, "hydrogen");
  assert.deepEqual(plan.planner.fallbacks, []);
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.steps[3].owner, "main-office");
  assert.deepEqual(plan.skills, ["writing-plans"]); // invented skill dropped
  assert.ok(plan.createdAt);
});

test("planner: ladder on error + unparseable, attempts recorded honestly", async () => {
  const calls = [];
  const plan = await planTask({ objective: "build a shop app", factories: FACTORIES, skills,
    callModel: async (modelId) => {
      calls.push(modelId);
      if (modelId === "hydrogen") throw new Error("Gemini API 503: high demand");
      if (modelId === "helium") return "not json at all";
      return goodPlan;
    } });
  assert.deepEqual(calls, PLANNER_LADDER);
  assert.equal(plan.planner.used, "flash-lite-3-5");
  assert.deepEqual(plan.planner.fallbacks.map((f) => f.model), ["hydrogen", "helium"]);
  assert.match(plan.planner.fallbacks[0].error, /503/);
});

test("planner: all models fail -> deterministic structured plan", async () => {
  const plan = await planTask({ objective: "build a website for my shop", factories: FACTORIES, skills,
    callModel: async () => { throw new Error("key not configured"); } });
  assert.equal(plan.planner.used, "structured-fallback");
  assert.equal(plan.planner.fallbacks.length, 3);
  assert.ok(plan.steps.length >= 3);
  assert.equal(plan.steps.find((s) => s.owner !== "main-office").owner, "code");
  assert.match(plan.summary, /deterministic/i);
});

test("planner: no callModel / mock deterministic plan, caps enforced", async () => {
  const plan = await planTask({ objective: "research phone prices", factories: FACTORIES, skills });
  assert.equal(plan.planner.used, "structured-fallback");
  assert.equal(plan.steps.find((s) => s.owner !== "main-office").owner, "research");
  const mock = deterministicPlan({ objective: "x".repeat(900), factories: FACTORIES, skills, used: "mock" });
  assert.equal(mock.planner.used, "mock");
  assert.ok(mock.goal.length <= 500);
  assert.match(mock.summary, /\[MOCK\]/);
  assert.match(buildPlannerPrompt({ objective: "t", factories: FACTORIES, skills }), /6 to 12 steps/);
});

test("planner: build request — PRD-only model plan repaired to code-led build", async () => {
  assert.equal(isBuildRequest("build a beautiful website for my shop"), true);
  assert.equal(isBuildRequest("write a PRD only for a shop app, no code"), false);
  const prdOnly = JSON.stringify({
    goal: "Shop website", summary: "Documents only.",
    steps: [
      { title: "Scope", owner: "main-office", detail: "Restate brief.", check: "Brief written." },
      { title: "Write PRD", owner: "architect", detail: "Write the product requirements document.", check: "PRD done." },
      { title: "Design mockup", owner: "design", detail: "Draw mockups.", check: "Mockups done." },
      { title: "Report", owner: "main-office", detail: "Report documents.", check: "Reported." },
    ],
    checks: ["PRD exists"], risks: [], skills: [],
  });
  const plan = await planTask({ objective: "build a beautiful website for my shop", factories: FACTORIES, skills,
    callModel: async () => prdOnly });
  assert.equal(plan.buildArtifactEnforced, true);
  const lead = plan.steps.find((s) => s.owner !== "main-office");
  assert.equal(lead.owner, "code", "lead owner is code");
  assert.match(lead.title, /Build the working artifact/);
  assert.match(buildPlannerPrompt({ objective: "build a website", factories: FACTORIES, skills }), /BUILD RULE/);
  // Deterministic fallback: code leads, design polish follows the build.
  const det = deterministicPlan({ objective: "build a beautiful website for my shop", factories: FACTORIES, skills });
  assert.equal(det.steps.find((s) => s.owner !== "main-office").owner, "code");
  assert.ok(det.steps.some((s) => s.owner === "design"), "design step present after build");
  assert.ok(det.steps.findIndex((s) => s.owner === "code") < det.steps.findIndex((s) => s.owner === "design"));
});
