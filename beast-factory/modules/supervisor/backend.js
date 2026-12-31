// Server-side supervisor selection/archive policy (Railway long-lived process).
// Pure policy only: server.js owns execution. This keeps an open browser tab
// out of the critical path without deleting any mission/evidence data.
import { isLeaseLive, isLeaseExpired, isPlanningMission, isStalePlanning, recoveryEligible } from "../missions/backend.js";

export const STALE_ROOT_ARCHIVE_MS = 25 * 60 * 1000;
export const STALE_SANDBOX_MS = 90 * 1000;
const ts = (v) => { const n = typeof v === "number" ? v : Date.parse(v || ""); return Number.isFinite(n) ? n : 0; };

export function missionActivityAt(m, children = [], now = Date.now()) {
  // nextResumeAt is a future WAIT stamp, not activity: counting it made
  // idleMs negative forever, so lease-dead old roots never archived and
  // kept filling the parallel cap in front of a fresh task.
  const times = [m?.createdAt, m?.updatedAt, m?.statusAt, m?.submission?.at,
    m?.antigravity?.lastPolledAt,
    m?.lease?.heartbeatAt, m?.lease?.claimedAt,
    ...(m?.orchestration?.history || []).map((h) => h.at),
    ...children.flatMap((c) => [c.updatedAt, c.statusAt, c.antigravity?.lastPolledAt,
      c.lease?.heartbeatAt, c.lease?.claimedAt])].map(ts).filter((t) => t && t <= now);
  return times.length ? Math.max(...times) : 0;
}
export const isStaleSandbox = (m, now = Date.now()) => Boolean(m?.status === "running"
  && m.antigravity?.interactionId
  && now - (ts(m.antigravity.lastPolledAt) || ts(m.statusAt)) >= STALE_SANDBOX_MS);

const activeRoot = (m) => !m.parentMissionId && ["queued", "running", "blocked"].includes(m.status) && !m.archivedAt;

// Archive (supersede, never delete) roots with no activity for 25m. The
// newest active root is always kept: it may be the fresh Phase-0 task.
// Approval waits and future provider backoff are real waits, not stale work.
export function archiveStaleRoots(store, { now = Date.now(), inFlight = new Set(), staleMs = STALE_ROOT_ARCHIVE_MS, beforeSubmit = false } = {}) {
  const missions = store.all("missions");
  const roots = missions.filter(activeRoot)
    .sort((a, b) => ts(b.createdAt) - ts(a.createdAt));
  const keepId = roots[0]?.id;
  const archived = [];
  for (const root of (beforeSubmit ? roots : roots.slice(1))) {
    if ((!beforeSubmit && root.id === keepId) || inFlight.has(root.id)) continue;
    // A fresh submit is about to become the newest root, so the old
    // newest root loses its keep protection when it is lease-expired or
    // stale. A genuinely fresh planning root is never archived here.
    if (beforeSubmit && root.id === keepId && isPlanningMission(root) && !isStalePlanning(root, now)) continue;
    if (root.orchestration?.state === "awaiting_approval") continue;
    if (root.nextRetryAt && ts(root.nextRetryAt) > now) continue;
    const children = missions.filter((m) => m.rootMissionId === root.id || m.parentMissionId === root.id);
    if (children.some((c) => inFlight.has(c.id) || isLeaseLive(c, now))) continue;
    const idleMs = now - missionActivityAt(root, children, now);
    const leaseDead = isLeaseExpired(root, now)
      || (children.length > 0 && children.every((c) => !["queued", "running", "blocked"].includes(c.status) || isLeaseExpired(c, now) || isStaleSandbox(c, now)));
    // Lease-expired old work only needs a short grace period before
    // archiving once a newer root exists (or before a fresh submit);
    // otherwise dead roots fill every slot for 25 minutes. Roots with a
    // genuinely live child lease were already skipped above.
    if (idleMs < staleMs && !(leaseDead && idleMs >= STALE_SANDBOX_MS)) continue;
    const at = new Date(now).toISOString();
    const reason = beforeSubmit && idleMs < staleMs ? "archived by server supervisor before fresh submit: lease expired and no live worker; data and evidence preserved, fresh work takes priority" : "archived by server supervisor: no activity for 25 minutes; data and evidence preserved, fresh work takes priority";
    for (const child of children.filter((c) => ["queued", "running", "blocked", "failed"].includes(c.status))) {
      store.update("missions", child.id, { status: "superseded", statusAt: at, lease: null,
        archivedAt: at, archiveReason: reason, supersededAt: at, supersededReason: reason });
    }
    store.update("missions", root.id, { status: "superseded", statusAt: at, lease: null,
      archivedAt: at, archiveReason: reason, supersededAt: at, supersededReason: reason });
    store.log?.("mission.archived_stale_root", { missionId: root.id, children: children.length });
    archived.push(root.id);
  }
  return archived;
}

export function selectSupervisorCandidate(missions, { now = Date.now(), inFlight = new Set() } = {}) {
  const byId = new Map(missions.map((m) => [m.id, m]));
  const scored = [];
  for (const m of missions) {
    if (m.parentMissionId || m.archivedAt || inFlight.has(m.id)) continue;
    const gateRepairDue = m.orchestration?.steps?.some((s) => s.gateRepair && ["pending", "running"].includes(s.status));
    if (gateRepairDue && ["running", "blocked", "queued"].includes(m.status)) {
      scored.push({ mission: m, priority: -1, reason: "gate_repair" }); continue;
    }
    // Respect recorded backoff (gate-repair above bypasses it: last step, claim now) for every class. Stale-sandbox priority
    // previously bypassed nextResumeAt and re-entered every 5s tick,
    // multiplying whole-document writes during a storage outage.
    if (m.orchestration?.nextResumeAt && ts(m.orchestration.nextResumeAt) > now
        && !(m.status === "queued" && isStalePlanning(m, now))) {
      // A backoff stamped far in the future must not stall a root whose
      // child is lease-expired/provider-blocked (Phase0 Design 60m):
      // cap the effective wait at 3 minutes, then auto-recover.
      const kids = missions.filter((c) => c.rootMissionId === m.id || c.parentMissionId === m.id);
      const stuckChild = kids.some((c) => ["blocked", "failed"].includes(c.status)
        || (c.status === "running" && !isLeaseLive(c, now)));
      if (!(stuckChild && ts(m.orchestration.nextResumeAt) - now > 180000)) continue;
    }
    if (m.nextRetryAt && ts(m.nextRetryAt) > now && ["blocked", "failed"].includes(m.status)) continue;
    let priority = null, reason = null;
    const children = missions.filter((c) => c.rootMissionId === m.id || c.parentMissionId === m.id);
    const staleSandbox = children.some((c) => isStaleSandbox(c, now)) || isStaleSandbox(m, now);
    if (m.status === "queued" && isStalePlanning(m, now)) { priority = 0; reason = "stale_planning"; }
    else if (m.status === "queued" && isPlanningMission(m)) { priority = 1; reason = "planning"; }
    else if (staleSandbox) { priority = 1; reason = "stale_sandbox_poll"; }
    else if (m.status === "queued" && m.plan?.steps?.length) { priority = 2; reason = "queued_planned"; }
    else if (["running", "blocked"].includes(m.status) && m.orchestration?.steps?.length
      && m.orchestration.state === "running") {
      const due = !m.orchestration.nextResumeAt || ts(m.orchestration.nextResumeAt) <= now
        || ts(m.orchestration.nextResumeAt) - now > 180000; // far-future stamp capped (see above)
      const childDue = children.some((c) => ["queued", "blocked", "failed"].includes(c.status)
        || (c.status === "running" && !isLeaseLive(c, now)));
      if (due && (!isLeaseLive(m, now) || childDue)) { priority = 3; reason = "orchestration_resume"; }
    }
    else if (["blocked", "failed"].includes(m.status) && recoveryEligible(m, { now })) { priority = 4; reason = "provider_recovery"; }
    else if (m.status === "queued" && !m.projectId) { priority = 5; reason = "queued"; }
    if (priority !== null) scored.push({ mission: m, priority, reason });
  }
  // Fresh priority across classes: the newest root with due work runs
  // before older stale-sandbox polls. Class-first ordering let old
  // sandbox roots (priority 1) starve a fresh root's step 3 claim
  // (priority 3) tick after tick while their polls renewed leases.
  // Gate-fix first (it is the fresh root's last step; starving it froze
  // dental/kiryana at 20m), then fresh priority across classes.
  return scored.sort((a, b) => (a.priority === -1 ? 0 : 1) - (b.priority === -1 ? 0 : 1)
    || ts(b.mission.createdAt) - ts(a.mission.createdAt)
    || a.priority - b.priority)[0] || null;
}
