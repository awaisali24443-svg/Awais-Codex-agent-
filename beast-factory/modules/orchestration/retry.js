// Split mechanically from gaps.js/backend.js (modularization M6, zero behavior change).
// Budgets/termination, blocked-retry plan identity, loop/MAST diagnostics.

import { cap, hashOf } from "./shared.js";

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
export function extendBudgetOnResume(orch, { nowMs = Date.now, reason = "resume", countNoProgress = true, manual = false } = {}) {
  orch.budget = orch.budget || {};
  const done = (orch.steps || []).filter((s) => s.status === "done").length;
  const prev = orch.budgetExt || { count: 0, lastDone: -1, noProgress: 0 };
  const progressed = done > prev.lastDone;
  // Phase0: budget extended 4x with zero progress. Now: waiting
  // (storage/claim/provider) NEVER extends — waits need a probe/backoff,
  // not a bigger budget. Work resumes extend only on step progress, the
  // first extension, or an explicit manual Run (owner decision).
  if (!countNoProgress && !manual && !progressed)
    return { ok: true, extended: false, reason: "wait_no_extension", budget: orch.budget };
  const noProgress = progressed || manual ? 0 : prev.noProgress + 1;
  if (!progressed && !manual && prev.count >= 1)
    return { ok: false, reason: "no_progress_budget",
      detail: `Budget already extended ${prev.count} time(s) with no step progress (${done}/${(orch.steps || []).length} done) — stopped instead of looping. Fix the cause, then tap Run to extend manually.` };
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

// Plan identity for blocked-retry resume: done steps may only be kept
// when the plan that produced them is still the plan on the root.
// Hash covers objective + every planner step field that shapes the DAG.
export const planSignature = (root) => hashOf(JSON.stringify({
  objective: root.objective || "",
  steps: (root.plan?.steps || []).map((s) => [s.title || "", s.owner || "",
    s.detail || "", s.check || "",
    Array.isArray(s.dependsOn) ? s.dependsOn.map(Number) : null]),
}));
const stepIdentity = (s) => [s?.owner || "", s?.title || "", s?.detail || "",
  s?.check || "", s?.gate || "", (s?.dependsOn || []).join(",")].join("\0");
export function blockedPlanMatches(root, orch, freshSteps) {
  if (orch.planHash) return orch.planHash === planSignature(root);
  // Legacy blocked runs predate planHash: compare the fresh DAG against
  // the stored steps (gate-repair appends are not plan steps). Any
  // mismatch means done steps must NOT be copied across by index.
  const stored = (orch.steps || []).filter((s) => !s.gateRepair);
  return stored.length === freshSteps.length
    && freshSteps.every((s, i) => stored[i]?.n === s.n
      && stepIdentity(stored[i]) === stepIdentity(s));
}

// Loop detector: identical step+error/tool signature repeats.
export function loopDetector(orch, signature, threshold = 3) {
  orch.loopLog = orch.loopLog || []; orch.loopLog.push(hashOf(signature));
  const repeats = orch.loopLog.filter((x) => x === hashOf(signature)).length;
  return { repeats, loop: repeats >= threshold,
    detail: repeats >= threshold ? `loop detected: same signature ${repeats}x — stop, escalate, do not repeat` : null };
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
