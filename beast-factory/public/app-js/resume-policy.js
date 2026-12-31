// Auto-resume policy (Phase0 FAIL fix): pure decision, no DOM.
// Blocked is STABLE: terminal blocks (step failed / no-progress / QA)
// are never auto-resumed — only due waits are (nextResumeAt reached,
// provider recovery eligible, gate repair pending, stale planning,
// live-child poll, all-done finalize). Manual Run always works and is
// the only way out of a terminal block.
export function leaseExpiredAt(m, now = Date.now()) {
  return m?.status === "running" && (!m.lease || !(Number(m.lease.expiresAt) >= now)
    || (Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) > 0
      && Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) < now - 75000));
}

// Returns priority (lower = sooner) or null = do not auto-resume.
export function autoResumePriority(m, missions = [], { now = Date.now(), lastResumeAt = 0 } = {}) {
  if (!m || m.parentMissionId) return null;
  const since = now - (lastResumeAt || 0);
  if (m.status === "queued" && m.submission?.state === "planning" && !m.plan
      && now - Date.parse(m.submission?.at || 0) >= 65000 && since >= 15000) return 0;
  if (!m.orchestration?.steps?.length) {
    if (m.status === "queued" && m.plan?.steps?.length && m.submission?.state !== "planning"
        && since >= 15000) return 1;
    if (["blocked", "failed"].includes(m.status) && m.recoveryEligible
        && !(m.nextRetryAt && Date.parse(m.nextRetryAt) > now) && since >= 15000) return 2;
    return null;
  }
  const orch = m.orchestration;
  if (!["running", "blocked", "done"].includes(orch.state)) return null;
  if (!["running", "blocked", "queued"].includes(m.status)) return null;
  const childOf = (st) => missions.find((x) => x.id === st.childMissionId);
  const allDone = orch.steps.every((st) => st.status === "done");
  if (allDone || orch.state === "done") return since >= 5000 ? 2 : null;
  // Gate repair pending is due work even on a blocked root.
  if (orch.steps.some((st) => st.gateRepair && ["pending", "running"].includes(st.status)))
    return since >= 5000 ? 2 : null;
  const resumeDue = orch.nextResumeAt && Date.parse(orch.nextResumeAt) <= now;
  if (orch.state === "blocked" || m.status === "blocked") {
    // Stable blocked: only a due recorded wait or an eligible provider
    // recovery child may auto-resume; anything else waits for manual Run.
    const recoveryChild = orch.steps.some((st) => {
      const c = childOf(st);
      return c && ["blocked", "failed"].includes(c.status) && c.recoveryEligible
        && !(c.nextRetryAt && Date.parse(c.nextRetryAt) > now);
    });
    return (resumeDue || recoveryChild) && since >= 15000 ? 2 : null;
  }
  // Terminal children never count as a claim-wait: a blocked/failed
  // child only resumes when provider recovery is eligible and due
  // (same rule as the blocked-root branch above); otherwise resuming
  // the root every poll just burns quota against a stable block.
  const claimWait = orch.steps.some((st) => {
    if (!["pending", "running"].includes(st.status) || !st.childMissionId) return false;
    const c = childOf(st);
    if (c?.status === "queued") return true;
    return ["blocked", "failed"].includes(c?.status) && c.recoveryEligible
      && !(c.nextRetryAt && Date.parse(c.nextRetryAt) > now);
  });
  if (claimWait) return (!orch.nextResumeAt || Date.parse(orch.nextResumeAt) <= now)
    && since >= 15000 ? 2 : null;
  if (resumeDue && since >= 5000) return 2;
  // A terminal (blocked/failed, not recovery-due) child on an active
  // step makes the whole root stable: lease expiry on the root must
  // not resurrect it every poll. Manual Run is the way out.
  const terminalChild = orch.steps.some((st) => {
    if (!["pending", "running"].includes(st.status) || !st.childMissionId) return false;
    const c = childOf(st);
    return ["blocked", "failed"].includes(c?.status)
      && !(c.recoveryEligible && !(c.nextRetryAt && Date.parse(c.nextRetryAt) > now));
  });
  if (terminalChild) return null;
  const childPollDue = orch.steps.some((st) => st.status === "running" && st.childMissionId
    && childOf(st)?.status === "running" && leaseExpiredAt(childOf(st) || {}, now));
  if (since < (childPollDue ? 5000 : 15000)) return null;
  if (childPollDue) return 3;
  // verify/done children need the root to advance; blocked/failed are
  // terminal for auto-resume (recovery-eligible ones are handled by
  // claimWait above). A future nextResumeAt is a recorded wait: the
  // childDone path must not jump it and loop every poll.
  const childDone = !(orch.nextResumeAt && Date.parse(orch.nextResumeAt) > now)
    && orch.steps.some((st) => st.status === "running" && st.childMissionId
      && ["verify", "done"].includes(childOf(st)?.status));
  const liveChild = orch.steps.some((st) => st.status === "running" && st.childMissionId
    && childOf(st)?.status === "running" && !leaseExpiredAt(childOf(st) || {}, now));
  const waitFuture = orch.nextResumeAt && Date.parse(orch.nextResumeAt) > now;
  return (!waitFuture && (leaseExpiredAt(m, now) || childDone || (m.status !== "running" && !liveChild))) ? 3 : null;
}
