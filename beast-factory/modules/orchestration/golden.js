// Split mechanically from gaps.js/better.js (modularization M6, zero behavior change).
// Golden eval sets and deterministic scoring (v1 + v2).

import { executableChecks } from "./evidence-checks.js";
import { budgetCheck } from "./retry.js";
import { fullQaGate } from "./qa-gate.js";

// ---- P1 golden evals ---------------------------------------------------------
export const GOLDEN_EVALS = Object.freeze([
  { id: "landing-page", objective: "Build a landing page website for a shop", must: ["code", "qa"], artifact: "index.html" },
  { id: "research-compare", objective: "Research and compare budget phones with sources", must: ["research"], artifact: null },
  { id: "auth-app", objective: "Build a dashboard app with login auth", must: ["code", "qa", "security"], artifact: null },
  { id: "clinic-crud", objective: "Build a clinic appointments dashboard app", must: ["code", "qa"], artifact: null },
]);
export function scoreGolden(orch, evidence) {
  const owners = new Set((orch.steps || []).map((s) => s.owner));
  const checks = [
    { key: "all-steps-done", pass: (orch.steps || []).every((s) => s.status === "done") },
    { key: "qa-cross-check", pass: owners.has("qa") || orch.effort?.tier === "trivial" },
    { key: "executable-qa", pass: executableChecks((evidence?.artifacts || []).filter((a) => a?.content)).ok },
    { key: "trace-recorded", pass: (orch.spans || []).length > 0 },
    { key: "checkpoint-recorded", pass: (orch.checkpoints || []).length > 0 },
    { key: "within-budget", pass: budgetCheck(orch).ok },
  ];
  return { score: Math.round(100 * checks.filter((c) => c.pass).length / checks.length), checks };
}

// Expanded golden evals: plan-shape expectations, deterministic scoring.
export const GOLDEN_EVALS_V2=Object.freeze([
  ["landing-page","Build a landing page website for a shop",["code","qa"],"index.html"],
  ["research-compare","Research and compare budget phones with sources",["research"],null],
  ["auth-app","Build a dashboard app with login auth",["code","qa","security"],null],
  ["clinic-crud","Build a clinic appointments dashboard app",["code","qa"],null],
  ["ecommerce","Build an ecommerce store with payment checkout",["code","qa","security"],null],
  ["portfolio","Design a portfolio website with gallery",["design","code","qa"],null],
  ["api-backend","Build a REST API backend with database",["architect","code","qa"],null],
  ["saas-billing","Build a SaaS dashboard with billing subscriptions",["architect","code","qa","security"],null],
  ["video-script","Write a video script and storyboard",["video"],null],
  ["study-plan","Make a study plan for exams",["study"],null],
  ["security-audit","Audit this app security and secrets",["security","qa"],null],
  ["deploy-site","Deploy the website to production",["deploy","qa"],null],
  ["mobile-ui","Design a mobile-first app UI",["design","qa"],null],
  ["data-report","Research market data and report findings",["research"],null],
  ["chat-app","Build a chat app with user login",["code","qa","security"],null],
  ["booking","Build a booking system for a salon",["code","qa"],null],
  ["invoice","Build an invoice generator app",["code","qa"],null],
  ["blog","Build a blog website with posts",["code","qa"],null],
  ["quiz","Build a quiz app for students",["code","qa"],null],
  ["inventory","Build inventory management dashboard",["code","qa"],null],
].map(([id,objective,must,artifact])=>({id,objective,must,artifact})));
export function scoreGoldenV2(orch,evidence) {
  const owners=new Set((orch?.steps||[]).map(s=>s.owner));
  const qa=fullQaGate((evidence?.artifacts||[]).filter(a=>a?.content));
  const checks=[
    {key:"all-steps-done",pass:(orch?.steps||[]).length>0&&(orch.steps).every(s=>s.status==="done")},
    {key:"qa-cross-check",pass:owners.has("qa")||orch?.effort?.tier==="trivial"},
    {key:"executable-qa",pass:qa.executable.ok},
    {key:"preview-assert",pass:qa.previewAssert.ok},
    {key:"trace-recorded",pass:(orch?.spans||[]).length>0},
    {key:"checkpoint-recorded",pass:(orch?.checkpoints||[]).length>0},
    {key:"preview-per-run",pass:(orch?.checkpoints||[]).length>0},
    {key:"within-budget",pass:(orch?.modelCalls||0)<=(orch?.budget?.maxModelCalls||25)},
    {key:"no-silent-failure",pass:!(orch?.steps||[]).some(s=>s.status==="failed"&&!s.error)},
  ];
  return { score:Math.round(100*checks.filter(c=>c.pass).length/checks.length), checks,
    evalSet:GOLDEN_EVALS_V2.length };
}
