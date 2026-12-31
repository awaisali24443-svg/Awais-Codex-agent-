// Split mechanically from gaps.js (modularization M6, zero behavior change).
// Checkpoints/rollback and trace spans.

import { cap, hashOf } from "./shared.js";
import { redactSecrets } from "../security/backend.js";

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
