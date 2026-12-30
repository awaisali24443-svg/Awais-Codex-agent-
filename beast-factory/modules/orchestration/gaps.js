// Orchestration gaps implementation (2026-12-30 research: LangGraph/
// CrewAI/OpenAI/Claude/MetaGPT/Replit/v0 patterns, vanilla JS, no framework).
// Deterministic control around probabilistic workers: typed contracts,
// executable QA, budgets/termination, permissions/hooks, approval
// interrupts, file locks, checkpoints/rollback, trace spans, effort
// scaling, context diet/memory tiers, adversarial verifier, golden evals.
import { createHash } from "node:crypto";
import { redactSecrets } from "../security/backend.js";

const cap = (v, n) => String(v ?? "").trim().slice(0, n);
export const hashOf = (v) => createHash("sha256").update(String(v ?? "")).digest("hex").slice(0, 16);

// ---- P1 effort scaling ------------------------------------------------------
export function classifyEffort(objective = "", plan = null) {
  const text = `${objective} ${(plan?.steps || []).map((s) => s.title).join(" ")}`;
  const steps = plan?.steps?.length || 0;
  const complex = /\b(saas|payment|auth|login|database|multi|dashboard|ecommerce|billing|security)\b/i.test(text) || steps >= 7;
  const trivial = steps <= 2 && !/\b(build|app|website|system)\b/i.test(text);
  return trivial ? { tier: "trivial", maxParallel: 1, maxModelCalls: 6, qa: false }
    : complex ? { tier: "complex", maxParallel: 3, maxModelCalls: 25, qa: true, security: true }
    : { tier: "standard", maxParallel: 2, maxModelCalls: 15, qa: true };
}

// ---- P0 typed dispatch / return contracts -----------------------------------
export const AGENT_PERMISSIONS = Object.freeze({
  "main-office": ["read", "dispatch", "report"],
  research: ["read", "search"], design: ["read", "write-artifact"],
  code: ["read", "write-artifact", "run-checks"], qa: ["read", "run-checks"],
  security: ["read", "run-checks"], deploy: ["read", "deploy", "push"],
  architect: ["read", "write-artifact"], study: ["read"], video: ["read", "write-artifact"],
});
export function checkPermission(owner, action) {
  const allowed = AGENT_PERMISSIONS[owner] || ["read"];
  return allowed.includes(action)
    ? { ok: true }
    : { ok: false, reason: `${owner} may not ${action} (allowed: ${allowed.join(", ")}) — denied by deterministic hook, not prompt` };
}
// Pre-step hook: runs in code even if supervisor/planner asked for it.
// Action phrases only: "verify the deploy checklist", "production-ready
// page" or "publish-ready copy" are not deploy/delete executions and
// must not be denied or approval-gated (false positives blocked QA/code).
const DEPLOY_ACTION = /\b(deploy(?:ing|ment)?\s+(?:to|the|this|it|live)|push\s+to\s+(?:github|production|main)|publish\s+(?:to|the|this|live)|go\s+live|release\s+to\s+production)\b/i;
const DELETE_ACTION = /\b(delete\s+(?:the|all|this|user|production)|drop\s+(?:table|database|the)|wipe\s+(?:the|all))\b/i;
export function preStepHook(step) {
  const title = `${step.title} ${step.detail}`;
  if (DEPLOY_ACTION.test(title) && step.owner !== "deploy")
    return checkPermission(step.owner, "deploy");
  if (DELETE_ACTION.test(title) && step.owner !== "main-office")
    return { ok: false, reason: `${step.owner} may not delete — destructive action needs Main Office + approval` };
  return { ok: true };
}
export const requiresApproval = (step) => {
  const t = `${step.title} ${step.detail}`;
  return DEPLOY_ACTION.test(t) || DELETE_ACTION.test(t)
    || /\b(payment|billing|schema migration|migrate database)\b/i.test(t)
    || (step.owner === "deploy" && /\b(deploy|publish|push|production)\b/i.test(t));
};

export function dispatchPacket(root, step, steps) {
  return {
    task_id: `orch:${root.id}:step${step.n}`, objective: cap(step.title, 300),
    owner: step.owner, detail: cap(step.detail, 1200),
    inputs: (step.dependsOn || []).map((d) => `step:${d}`),
    output: { type: step.gate ? "verdict" : "evidence", schema: "status,summary,artifacts[],decisions[],risks[]" },
    acceptance: [cap(step.check, 500) || "observable evidence of completion"],
    file_globs: step.fileGlobs || [], tools_allowed: AGENT_PERMISSIONS[step.owner] || ["read"],
    budget: { max_attempts: 3 }, boundaries: ["do only this step", "no secrets in output", "no deploy/delete unless owner+approved"],
    requires_approval: Boolean(step.requiresApproval),
  };
}
export function validateDispatch(p) {
  const errors = [];
  if (!p?.objective) errors.push("objective missing");
  if (!p?.owner) errors.push("owner missing");
  if (!p?.acceptance?.length) errors.push("acceptance criteria missing");
  if (!p?.output?.schema) errors.push("output schema missing");
  if (!p?.tools_allowed?.length) errors.push("tools_allowed missing");
  return { ok: !errors.length, errors };
}
export function validateReturnPacket(evidence) {
  const errors = [];
  if (!evidence || typeof evidence !== "object") return { ok: false, errors: ["no evidence object"] };
  if (cap(evidence.summary, 500).length < 10) errors.push("summary missing/too short");
  if (evidence.artifacts !== undefined && !Array.isArray(evidence.artifacts)) errors.push("artifacts must be array");
  if (/AIza[0-9A-Za-z_-]{10,}|github_pat_|sk-[A-Za-z0-9_-]{16,}/.test(JSON.stringify(evidence)))
    errors.push("secret pattern in return packet");
  return { ok: !errors.length, errors };
}

// ---- P0 file locks / integration owner --------------------------------------
export function fileGlobsFor(step) {
  if (step.owner === "code") return ["index.html", "app/**", "src/**"];
  if (step.owner === "design") return ["design/**", "*.css"];
  if (["research", "study", "qa", "security", "architect"].includes(step.owner)) return []; // read-only
  return [`${step.owner}/**`];
}
const globOverlap = (a, b) => a === b || a.replace("/**", "") === b.replace("/**", "")
  || a.startsWith(b.replace("/**", "/")) || b.startsWith(a.replace("/**", "/"));
export function selectWave(ready, capN) {
  const wave = [], locked = [];
  for (const s of ready) {
    if (wave.length >= capN) break;
    const globs = s.fileGlobs || fileGlobsFor(s);
    if (globs.some((g) => locked.some((l) => globOverlap(g, l)))) continue; // serialise conflict
    wave.push(s); locked.push(...globs);
  }
  return wave.length ? wave : ready.slice(0, 1);
}
export const integrationOwner = (steps) =>
  steps.find((s) => s.owner === "code")?.owner || "main-office";

// ---- P0 executable QA gate (deterministic, not LLM opinion) -----------------
export function executableChecks(artifacts = []) {
  const findings = [];
  for (const a of artifacts) {
    if (!a || typeof a !== "object") continue;
    const name = a.name || "artifact", body = String(a.content || "");
    if (!body.trim()) { findings.push({ severity: "blocker", check: "artifact-body", detail: `${name}: summary-only/empty body` }); continue; }
    if (/AIza[0-9A-Za-z_-]{10,}|github_pat_[A-Za-z0-9_]+|postgres(ql)?:\/\/\S+/.test(body))
      findings.push({ severity: "blocker", check: "secret-scan", detail: `${name}: secret pattern in artifact` });
    if (/\.html?$/i.test(name) || /<html[\s>]/i.test(body.slice(0, 2000))) {
      if (!/<\/html>/i.test(body)) findings.push({ severity: "blocker", check: "html-structure", detail: `${name}: missing </html>` });
      if (!/<h1[\s>]/i.test(body)) findings.push({ severity: "warning", check: "html-structure", detail: `${name}: no <h1>` });
      for (const sc of body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (!sc[1].trim()) continue;
        try { new Function(sc[1].replace(/^\s*(import|export)\s.*$/gm, "")); }
        catch (e) { findings.push({ severity: "blocker", check: "inline-js-syntax", detail: `${name}: inline script will not run — ${cap(e.message, 140)}` }); }
      }
      const css = [...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("");
      if (css && (css.split("{").length !== css.split("}").length))
        findings.push({ severity: "warning", check: "css-braces", detail: `${name}: unbalanced CSS braces — styling may break` });
      if (/\bundefined\b|\[object Object\]/.test(body)) findings.push({ severity: "warning", check: "render-smoke", detail: `${name}: undefined/[object Object] rendered` });
    }
    if (/\.m?js$/i.test(name)) {
      try { new Function(body.replace(/^\s*(import|export)\s.*$/gm, "")); }
      catch (e) { findings.push({ severity: "blocker", check: "js-syntax", detail: `${name}: ${cap(e.message, 160)}` }); }
    }
    if (/\.json$/i.test(name)) {
      try { JSON.parse(body); } catch { findings.push({ severity: "blocker", check: "json-parse", detail: `${name}: invalid JSON` }); }
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), findings };
}

// ---- P0 budgets / termination / no-progress ---------------------------------
// Wall budget measures ACTIVE supervisor time, not calendar time since
// the first window. Live bug (2026-12-30): startedAtMs was preserved on
// resume while maxWallMs stayed 30min from the ORIGINAL start, so a team
// blocked at 2/5 re-blocked instantly on every Run/auto-resume forever.
export function orchElapsedMs(orch, nowMs = Date.now) {
  if (orch.activeMs !== undefined || orch.windowStartedAtMs)
    return (orch.activeMs || 0) + (orch.windowStartedAtMs ? Math.max(0, nowMs() - orch.windowStartedAtMs) : 0);
  return orch.startedAtMs ? Math.max(0, nowMs() - orch.startedAtMs) : 0; // legacy
}
export function budgetCheck(orch, { nowMs = Date.now } = {}) {
  const b = orch.budget || {};
  if (b.maxModelCalls && orch.modelCalls >= b.maxModelCalls)
    return { ok: false, reason: "model_call_cap", detail: `model-call budget ${orch.modelCalls}/${b.maxModelCalls} reached — Run again to extend the budget and continue` };
  if (b.maxWallMs && orchElapsedMs(orch, nowMs) > b.maxWallMs)
    return { ok: false, reason: "wall_budget", detail: "active-time budget exceeded — Run again to extend the budget and continue from the same step" };
  if (b.maxCostUsd && (orch.costUsd || 0) >= b.maxCostUsd)
    return { ok: false, reason: "task_cost_cap", detail: `task cost cap $${orch.costUsd}/$${b.maxCostUsd} (planning estimate) reached — stopped before spending more` };
  if (b.maxRepairs !== undefined && (orch.repairs || 0) > b.maxRepairs)
    return { ok: false, reason: "repair_cap", detail: "repair budget exceeded — Run again to extend the budget and continue" };
  return { ok: true, elapsedMs: orchElapsedMs(orch, nowMs) };
}
// Explicit resume (Run / auto-resume after a block) EXTENDS the budget
// instead of re-checking the exhausted one: +30min active time, model
// calls topped up past current spend, repairs topped up. Progress guard:
// extensions with zero step progress are capped, so a truly stuck team
// still blocks visibly instead of burning quota forever.
export function extendBudgetOnResume(orch, { nowMs = Date.now, reason = "resume" } = {}) {
  orch.budget = orch.budget || {};
  const done = (orch.steps || []).filter((s) => s.status === "done").length;
  const prev = orch.budgetExt || { count: 0, lastDone: -1, noProgress: 0 };
  const progressed = done > prev.lastDone;
  const noProgress = progressed ? 0 : prev.noProgress + 1;
  if (noProgress > 3)
    return { ok: false, reason: "no_progress_budget",
      detail: `Budget extended ${prev.count} time(s) with no step progress (${done}/${(orch.steps || []).length} done) — stopped instead of looping. Fix the cause, then Run again.` };
  // Migrate legacy calendar elapsed into activeMs (capped at old budget)
  // so idle hours between windows never count against the team.
  if (orch.activeMs === undefined)
    orch.activeMs = Math.min(orchElapsedMs(orch, nowMs), orch.budget.maxWallMs || 30 * 60 * 1000);
  orch.budget.maxWallMs = (orch.budget.maxWallMs || 30 * 60 * 1000) + 30 * 60 * 1000;
  orch.budget.maxModelCalls = Math.min(60, Math.max(orch.budget.maxModelCalls || 25, (orch.modelCalls || 0) + 10));
  orch.budget.maxRepairs = Math.max(orch.budget.maxRepairs || 12, (orch.repairs || 0) + 6);
  orch.resumeCount = (orch.resumeCount || 0) + 1;
  orch.lastResumeAt = new Date(nowMs()).toISOString();
  orch.budgetExt = { count: prev.count + 1, lastDone: done, noProgress, reason, at: orch.lastResumeAt };
  return { ok: true, extended: true, resumeCount: orch.resumeCount, budget: orch.budget };
}
export function recordProgress(orch, step, error) {
  orch.progressLog = orch.progressLog || [];
  const sig = hashOf(`${step.n}:${error || step.summary || ""}`);
  orch.progressLog.push(sig);
  const repeats = orch.progressLog.filter((x) => x === sig).length;
  return { signature: sig, repeats, noProgress: repeats >= 3 };
}

// ---- P0 checkpoints / rollback ----------------------------------------------
export function makeCheckpoint(orch, step) {
  orch.checkpoints = orch.checkpoints || [];
  const cp = { at: new Date().toISOString(), afterStep: step.n,
    doneSteps: orch.steps.filter((s) => s.status === "done").map((s) => s.n),
    artifactHashes: (step.artifactBodies || []).map((a) => ({ name: a.name, hash: hashOf(a.content) })),
    summary: cap(step.summary, 300) };
  orch.checkpoints.push(cp); return cp;
}
export function rollbackToCheckpoint(orch, afterStep) {
  let reset = 0;
  for (const s of orch.steps) if (s.n > afterStep && s.status !== "pending") {
    Object.assign(s, { status: "pending", summary: null, error: null, childMissionId: null }); reset++;
  }
  orch.state = "running";
  return { ok: true, reset, detail: `rolled back to checkpoint after step ${afterStep}; ${reset} step(s) reset, done steps kept` };
}

// ---- P0 trace spans ----------------------------------------------------------
export function recordSpan(orch, span) {
  orch.spans = orch.spans || [];
  orch.spans.push({ at: new Date().toISOString(), ...span,
    detail: span.detail ? cap(redactSecrets(span.detail), 300) : undefined });
  if (orch.spans.length > 200) orch.spans = orch.spans.slice(-200);
}
export const traceSummary = (orch) => ({
  spans: (orch.spans || []).length, modelCalls: orch.modelCalls || 0,
  checkpoints: (orch.checkpoints || []).length,
  byOwner: Object.fromEntries([...new Set((orch.spans || []).map((s) => s.owner))]
    .map((o) => [o, (orch.spans || []).filter((s) => s.owner === o).length])),
});

// ---- P1 context diet / memory tiers / adversarial verifier -------------------
export function memoryTiers(root, steps) {
  return {
    working: cap(root.objective, 500),
    episodic: steps.filter((s) => s.status === "done").map((s) => `step ${s.n} ${s.owner}: ${cap(s.summary, 200)}`),
    semantic: cap(root.plan?.summary || "", 500),
    procedural: [...new Set(steps.flatMap((s) => s.loadedSkills || []))],
  };
}
export const adversarialVerifierBrief = (step, steps) =>
  `ADVERSARIAL VERIFIER: you did NOT build this. Judge ONLY spec + evidence below. ` +
  `Rubric: acceptance met? artifacts real bodies? defects named? Default FAIL if evidence is prose without observable proof.\n` +
  steps.filter((s) => s.status === "done" && s.n !== step.n)
    .map((s) => `- step ${s.n} ${s.owner}: ${cap(s.summary, 400)} [${(s.artifacts || []).join(", ")}]`).join("\n");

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

// ---- Exhaustive study fold-in (2026-12-30 second report) -------------------
// Single-writer writes, parallel reads: at most ONE write-artifact step per
// wave; read-only steps (research/qa/security/study) may run beside it.
export const isWriter = (s) => (AGENT_PERMISSIONS[s.owner] || []).includes("write-artifact");
export function selectWaveSingleWriter(ready, capN) {
  const wave = selectWave(ready, Math.max(capN, ready.length));
  const out = []; let writer = false;
  for (const s of wave) {
    if (out.length >= capN) break;
    if (isWriter(s)) { if (writer) continue; writer = true; }
    out.push(s);
  }
  return out.length ? out : ready.slice(0, 1);
}
// File leases + hash OCC: write fails if base changed, never last-write-wins.
export function acquireLease(orch, step, ttlMs = 120000, nowMs = Date.now()) {
  orch.leases = (orch.leases || []).filter((l) => l.expiresAt > nowMs && l.step !== step.n);
  for (const g of step.fileGlobs || [])
    if (orch.leases.some((l) => globOverlap(g, l.glob)))
      return { ok: false, reason: `file lease held for ${g} by step ${orch.leases.find((l) => globOverlap(g, l.glob)).step}` };
  for (const g of step.fileGlobs || []) orch.leases.push({ glob: g, step: step.n, owner: step.owner, expiresAt: nowMs + ttlMs });
  return { ok: true, leases: (step.fileGlobs || []).length };
}
export const releaseLeases = (orch, step) => { orch.leases = (orch.leases || []).filter((l) => l.step !== step.n); };
export function occCheck(baseHash, currentHash) {
  return !baseHash || baseHash === currentHash
    ? { ok: true }
    : { ok: false, reason: `OCC conflict: base ${baseHash} != current ${currentHash} — rebase/re-plan, never last-write-wins` };
}
// Loop detector: identical step+error/tool signature repeats.
export function loopDetector(orch, signature, threshold = 3) {
  orch.loopLog = orch.loopLog || []; orch.loopLog.push(hashOf(signature));
  const repeats = orch.loopLog.filter((x) => x === hashOf(signature)).length;
  return { repeats, loop: repeats >= threshold,
    detail: repeats >= threshold ? `loop detected: same signature ${repeats}x — stop, escalate, do not repeat` : null };
}
// Context Write/Select/Compress/Isolate.
export function contextWSCI(root, step, steps) {
  const tiers = memoryTiers(root, steps);
  return {
    write: tiers.episodic,                       // scratchpad outside window
    select: (step.dependsOn || []).map((d) => steps[d - 1]).filter(Boolean)
      .map((s) => `step ${s.n}: ${cap(s.summary, 300)}`), // only dependencies
    compress: cap(tiers.episodic.join(" | "), 2000),
    isolate: { owner: step.owner, tools: AGENT_PERMISSIONS[step.owner] || ["read"],
      note: "fresh context: brief + selected handoff only, no peer chat history" },
  };
}
// MAST failure labels.
export function mastLabel(error = "") {
  const e = String(error).toLowerCase();
  if (/repeat|loop|same/.test(e)) return "MAST:step-repetition";
  if (/spec|contract|acceptance|invalid/.test(e)) return "MAST:disobey-spec";
  if (/terminat|cap|budget|deadline/.test(e)) return "MAST:unaware-termination";
  if (/verif|qa|check|evidence/.test(e)) return "MAST:incomplete-verification";
  if (/clarif|ambiguous|unclear/.test(e)) return "MAST:fail-clarification";
  if (/history|context|forgot/.test(e)) return "MAST:loss-of-history";
  return "MAST:unclassified";
}
// Deterministic routing: owner comes from Hydrogen plan/DAG in code.
// Group-chat / LLM speaker-selection routing is explicitly killed.
export function routeStep(step) {
  if (!step?.owner || !(step.owner in AGENT_PERMISSIONS))
    return { ok: false, reason: `no deterministic owner for step "${step?.title}" — group-chat routing is not used; planner must assign an owner` };
  return { ok: true, owner: step.owner, via: "deterministic-dag" };
}
// Fail-loud parsing: raw vs parsed checked, never silent None.
export function parseStrict(text, required = ["summary"]) {
  let obj = null;
  try { obj = JSON.parse(String(text)); } catch {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch {} }
  }
  if (!obj || typeof obj !== "object")
    return { ok: false, errors: ["unparseable structured output — fail loud, retry with error in context (max 3)"], raw: cap(text, 300) };
  const missing = required.filter((k) => obj[k] === undefined || obj[k] === null || obj[k] === "");
  return missing.length
    ? { ok: false, errors: missing.map((k) => `required field ${k} missing/null — silent failure refused`), value: obj }
    : { ok: true, value: obj };
}
