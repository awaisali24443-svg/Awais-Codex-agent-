// Split mechanically from backend.js/better.js (modularization M6, zero behavior change).
// Approval interrupt decision handling and approval view.

import { appendMissionEvent } from "../reliability/backend.js";
import { cap, now } from "./shared.js";
import { releaseLeases } from "./leases.js";

export function approveOrchestrationStep(engine, rootId, stepN, decision) {
  // Allowlist only: a typo/null/undefined/missing decision is an error,
  // never a silent approve (the old default + else-branch approved).
  if (!["approve", "reject"].includes(decision))
    return { ok: false, reason: "invalid_decision",
      detail: `decision must be exactly "approve" or "reject" — nothing was approved or rejected` };
  const store = engine.store; const root = store.get("missions", rootId);
  const orch = root?.orchestration; const step = orch?.steps?.find((s) => s.n === Number(stepN));
  if (!step) return { ok: false, detail: "orchestration step not found" };
  if (step.status === "done" || step.status === "failed")
    return { ok: false, detail: `step ${step.n} is already ${step.status} — approval cannot change a finished step` };
  if (!step.requiresApproval)
    return { ok: false, detail: `step ${step.n} does not require approval — it is not awaiting an approval decision` };
  if (orch.state === "done")
    return { ok: false, detail: `orchestration is already done — step ${step.n} is not awaiting approval` };
  let childStatus = null;
  if (decision === "approve") {
    // Only a pending, not-yet-approved step is awaiting approval.
    if (step.approved)
      return { ok: false, detail: `step ${step.n} is already approved — it is not awaiting approval` };
    if (step.status !== "pending")
      return { ok: false, detail: `step ${step.n} is ${step.status}, not awaiting approval — approval cannot be granted now` };
    step.approved = true;
    if (orch.state === "awaiting_approval") orch.state = "running";
  } else {
    // Reject: pending (approved or not) or running. A running child is
    // blocked through the mission state machine, never left running
    // unaddressed; file leases for the step are released.
    step.status = "failed"; step.approved = false; step.finishedAt = now();
    step.error = "rejected by owner at approval interrupt";
    orch.state = "blocked";
    releaseLeases(orch, step);
    const child = step.childMissionId ? store.get("missions", step.childMissionId) : null;
    if (child && ["running", "queued"].includes(child.status)) {
      try {
        engine.blockMission(child.id,
          "rejected by owner at approval interrupt — child blocked, not left running");
        childStatus = store.get("missions", child.id)?.status || "blocked";
      } catch (e) { childStatus = `block_failed: ${cap(e?.message || e, 160)}`; }
    } else if (child) childStatus = child.status;
    step.childStatusOnReject = childStatus;
  }
  store.update("missions", rootId, { orchestration: orch });
  appendMissionEvent(store, rootId, "orchestration_approval",
    { step: step.n, decision, ...(childStatus ? { childStatus } : {}) });
  return { ok: true, state: orch.state, step: step.n, decision,
    ...(childStatus ? { childStatus } : {}) };
}

export const approvalView=(orch)=>(orch?.steps||[])
  .filter(s=>s.requiresApproval&&!s.approved&&s.status!=="done")
  .map(s=>({step:s.n,owner:s.owner,title:cap(s.title,160),detail:cap(s.detail,400),
    why:"deploy/publish/delete/payment/production step — owner approval required before it runs"}));
