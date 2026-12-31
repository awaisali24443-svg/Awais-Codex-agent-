// Split mechanically from backend.js (modularization M6, zero behavior change).
// Rollback entry point and evidence timeline view for UI/report.

import { appendMissionEvent } from "../reliability/backend.js";
import { rollbackToCheckpoint, traceSummary } from "./checkpoints.js";
import { previewPerRun } from "./qa-gate.js";
import { approvalView } from "./approval.js";

export function rollbackOrchestration(engine, rootId, afterStep) {
  const store = engine.store; const root = store.get("missions", rootId);
  if (!root?.orchestration) return { ok: false, detail: "no orchestration to roll back" };
  const r = rollbackToCheckpoint(root.orchestration, Number(afterStep));
  store.update("missions", rootId, { orchestration: root.orchestration });
  appendMissionEvent(store, rootId, "orchestration_rollback", { afterStep: Number(afterStep) });
  return r;
}
// Evidence timeline for UI/report: steps + events, no lease/secrets.
export function orchestrationView(root, store = null) {
  const o = root?.orchestration;
  if (!o) return null;
  return { state: o.state, modelCalls: o.modelCalls, repairs: o.repairs, effort: o.effort || null,
    budget: o.budget || null, resumeCount: o.resumeCount || 0, activeMs: o.activeMs || 0, budgetExt: o.budgetExt || null, trace: traceSummary(o), checkpoints: o.checkpoints || [],
    executableQa: o.executableQa || null, integrationOwner: o.integrationOwner || null,
    skillsLoaded: o.skillsLoaded || [], approvalsNeeded: approvalView(o), previewPerRun: previewPerRun(o, store ? store.all("artifacts", (a) => a.missionId === root.id || (o.steps||[]).some((x) => x.childMissionId === a.missionId)) : []),
    steps: (o.steps || []).map(({ artifactBodies, ...s }) => s),
    history: o.history || [] };
}
