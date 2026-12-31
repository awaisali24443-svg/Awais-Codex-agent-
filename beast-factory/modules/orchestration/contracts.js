// Split mechanically from gaps.js (modularization M6, zero behavior change).
// Typed dispatch/return contracts, permissions/hooks, routing, strict parsing.

import { cap } from "./shared.js";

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
