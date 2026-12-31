// Server-side supervisor selection/archive policy (Railway long-lived process).
// Pure policy only: server.js owns execution. This keeps an open browser tab
// out of the critical path without deleting any mission/evidence data.
import { isLeaseLive, isLeaseExpired, isPlanningMission, isStalePlanning, recoveryEligible } from "../missions/backend.js";

export const STALE_ROOT_ARCHIVE_MS = 25 * 60 * 1000;
export const STALE_SANDBOX_MS = 90 * 1000;
// A far-future nextResumeAt stamp is capped at this much wait, measured
// from when the backoff was stamped (see backoffDue), never from "now":
// measuring from now bypassed a fresh 60-minute backoff on the first tick.
export const BACKOFF_CAP_MS = 180 * 1000;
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

// All descendants, not just direct children: a grandchild linked only by
// parentMissionId (no rootMissionId stamp) still holds leases/waits that
// must protect the root from archiving and count as stuck/due work.
function descendantsOf(missions, rootId) {
  const out = [], seen = new Set([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of missions) {
      if (seen.has(m.id)) continue;
      if (m.rootMissionId === rootId || seen.has(m.parentMissionId)) {
        seen.add(m.id); out.push(m); grew = true;
      }
    }
  }
  return out;
}

const stepsAwaitingApproval = (m) => (m?.orchestration?.steps || [])
  .some((s) => s.requiresApproval && !s.approved && ["pending", "running"].includes(s.status));

// A mission waiting on a human or on a recorded future retry is not stale
// and not due: archiving it loses the wait, selecting it spends quota
// before the retry time. "verify" is awaiting verification/approval.
const isWaiting = (m, now) => Boolean(m && (m.status === "verify"
  || m.orchestration?.state === "awaiting_approval"
  || stepsAwaitingApproval(m)
  || (["queued", "running", "blocked", "failed"].includes(m.status)
    && m.nextRetryAt && ts(m.nextRetryAt) > now)));

// When was the current nextResumeAt backoff stamped? pauseLease stamps
// an explicit orchestration.nextResumeStartedAt in the same write as
// nextResumeAt (integration-4); when present and sane it is AUTHORITATIVE
// — an unrelated later write bumping updatedAt/lease.heartbeatAt must
// not delay the cap bypass. Legacy records without it fall back to the
// anchors pauseLease wrote in that same update (lease.heartbeatAt,
// updatedAt), latest wins: an early inferred anchor would bypass a
// fresh backoff, so inference fails safe.
function backoffStartedAt(m, now, resumeAt) {
  const explicit = ts(m?.orchestration?.nextResumeStartedAt)
    || ts(m?.orchestration?.backoffStartedAt);
  if (explicit && explicit <= now && explicit <= resumeAt) return explicit;
  const anchors = [m?.lease?.heartbeatAt, m?.updatedAt]
    .map(ts).filter((t) => t && t <= now && t <= resumeAt);
  return anchors.length ? Math.max(...anchors) : 0;
}

// Is the recorded orchestration backoff due? Honoured in full when the
// remaining wait is within the cap. A far-future stamp (remaining > cap)
// may be cut short only once the cap has actually elapsed since the
// backoff was stamped AND there is stuck work (or a gate repair) that
// the wait is stalling. With no start anchor the stamp is honoured in
// full — work waits, it is never duplicated or spent early.
export function backoffDue(m, now = Date.now(), { stuck = false } = {}) {
  const resumeAt = ts(m?.orchestration?.nextResumeAt);
  if (!resumeAt || resumeAt <= now) return true;
  if (resumeAt - now <= BACKOFF_CAP_MS) return false;
  if (!stuck) return false;
  const startedAt = backoffStartedAt(m, now, resumeAt);
  return Boolean(startedAt && now - startedAt >= BACKOFF_CAP_MS);
}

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
    // Never archive under a live worker: children's leases alone do not
    // prove the root dead — a coordinating supervisor holds the root
    // lease while its children are terminal/expired between waves.
    if (isLeaseLive(root, now)) continue;
    if (isWaiting(root, now)) continue;
    const children = descendantsOf(missions, root.id);
    if (children.some((c) => inFlight.has(c.id) || isLeaseLive(c, now) || isWaiting(c, now))) continue;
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
  const scored = [];
  for (const m of missions) {
    if (m.parentMissionId || m.archivedAt || inFlight.has(m.id)) continue;
    // A live root lease means a supervisor/worker window is actively
    // coordinating this root. Selecting it again cannot claim the root;
    // it only wastes the tick and starves due work behind it.
    if (isLeaseLive(m, now)) continue;
    const children = descendantsOf(missions, m.id);
    const childById = new Map(children.map((c) => [c.id, c]));
    // Gate repair is the fresh root's last step, but it is not exempt
    // from lease/backoff/approval state: a done/failed/verify root, an
    // approval wait, or a repair child already running under a live
    // lease must not be reselected (duplicate spend / starved ticks).
    const gateSteps = (m.orchestration?.steps || [])
      .filter((s) => s.gateRepair && ["pending", "running"].includes(s.status));
    const gateRepairDue = gateSteps.length > 0
      && ["running", "blocked", "queued"].includes(m.status)
      && m.orchestration?.state !== "done"
      && !isWaiting(m, now)
      && !gateSteps.some((s) => s.status === "running" && s.childMissionId
        && (inFlight.has(s.childMissionId) || isLeaseLive(childById.get(s.childMissionId), now)));
    // Stuck = work the backoff is stalling. A child waiting on approval
    // or a future provider retry is waiting on purpose, not stuck, and
    // an in-flight child is already being run in this process.
    const stuckChild = children.some((c) => !inFlight.has(c.id) && !isWaiting(c, now)
      && (["blocked", "failed"].includes(c.status)
        || (c.status === "running" && !isLeaseLive(c, now))));
    // Respect recorded backoff for every class, gate repair included
    // (its normal pause stamps nextResumeAt ~= now, so it is due at
    // once; a later provider/storage backoff is honoured, capped as
    // in backoffDue). Stale-sandbox priority previously bypassed
    // nextResumeAt and re-entered every 5s tick, multiplying
    // whole-document writes during a storage outage.
    if (!backoffDue(m, now, { stuck: stuckChild || gateRepairDue })
        && !(m.status === "queued" && isStalePlanning(m, now))) continue;
    // Blocked is stable: the executor refuses a blocked root/orch whose
    // wait is not yet due (no gate repair), so selecting it via the
    // backoff cap would return the same candidate every tick and
    // starve every other root until nextResumeAt.
    const resumeAt = ts(m.orchestration?.nextResumeAt);
    if ((m.status === "blocked" || m.orchestration?.state === "blocked")
        && resumeAt > now && !gateRepairDue
        && !(m.status === "queued" && isStalePlanning(m, now))) continue;
    // Future provider retry is honoured for queued/running roots too,
    // not just blocked/failed: selecting early spends quota inside the
    // recorded backoff window.
    if (isWaiting(m, now) && !gateRepairDue) continue;
    let priority = null, reason = null;
    // Only a non-terminal root can be resumed/polled. A done/failed/
    // verify root with a stale-sandbox child is not due work; selecting
    // it runs orchestration into root_not_runnable every tick. A stale
    // sandbox under a live child lease is already being polled.
    const staleSandbox = ["queued", "running", "blocked"].includes(m.status)
      && ((isStaleSandbox(m, now))
        || children.some((c) => isStaleSandbox(c, now) && !isLeaseLive(c, now) && !inFlight.has(c.id)));
    if (gateRepairDue) { priority = -1; reason = "gate_repair"; }
    else if (m.status === "queued" && isStalePlanning(m, now)) { priority = 0; reason = "stale_planning"; }
    else if (m.status === "queued" && isPlanningMission(m)) { priority = 1; reason = "planning"; }
    else if (staleSandbox) { priority = 1; reason = "stale_sandbox_poll"; }
    else if (m.status === "queued" && m.plan?.steps?.length) { priority = 2; reason = "queued_planned"; }
    else if (["running", "blocked"].includes(m.status) && m.orchestration?.steps?.length
      && m.orchestration.state === "running") {
      const childDue = children.some((c) => !inFlight.has(c.id) && !isWaiting(c, now)
        && (["queued", "blocked", "failed"].includes(c.status)
          || (c.status === "running" && !isLeaseLive(c, now))));
      // Root lease is already known not-live (checked above); a due
      // child alone never justifies selecting under a live root lease.
      // Resume is also due with no due child (next pending step has no
      // child yet, or all steps are done and finalize is owed) — unless
      // the only unfinished work is a step already running under a
      // live/in-flight child and nothing else is ready to dispatch:
      // selecting then just re-pauses steps_in_flight every tick.
      const steps = m.orchestration.steps;
      const doneSteps = new Set(steps.filter((s) => s.status === "done").map((s) => s.n));
      const readyPending = steps.some((s) => s.status === "pending"
        && (s.dependsOn || []).every((d) => doneSteps.has(d)));
      const childActive = children.some((c) => inFlight.has(c.id) || isLeaseLive(c, now));
      if (childDue || readyPending || !childActive
          || steps.every((s) => s.status === "done")) {
        priority = 3; reason = "orchestration_resume";
      }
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
