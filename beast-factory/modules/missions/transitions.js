// Mission state machine helpers: statuses, provider-retry ladder, recovery/
// repair eligibility, planning + lease liveness, transition table.
import { randomUUID } from "node:crypto";
// Single fail-closed production check lives in src/config.js
// (detectProductionEnv: hosted signals + NODE_ENV typo = production).
// Re-exported here only so existing missions/backend importers keep
// working — do not re-define it locally (integration-7).
export { isProductionEnv } from "../../src/config.js";

// BF-01: every runner gets a unique worker id by default; a claim carries
// a random token + fence (attempt number). After flush+refresh the token
// is re-checked before any model call — a lost cross-instance claim
// aborts instead of double-spending.
export const uniqueWorkerId = (base = "main-office") => `${base}:${randomUUID().slice(0, 8)}`;

export const STATUSES = ["queued", "running", "verify", "done", "blocked", "failed", "superseded"];
// Provider-side failure (no model output was produced): 503 / UNAVAILABLE /
// high demand / overloaded / timeout. Single source of truth for recovery
// eligibility — UI, pipeline and requeue all use this, never ad-hoc regexes
// per card (2026-12-27 live bug: Security 503 had no recovery button while
// Architect timeout did, because the card regex + requestCount<2 +
// effectiveModel!==flash-lite conditions each hid it).
export const PROVIDER_FAILURE_RE = /Gemini API 503\b|\b503\b[^\n]*(high demand|unavailable|overloaded)|high demand|\bUNAVAILABLE\b|overloaded|timed out|timeout/i;
export const isProviderFailure = (reason) => PROVIDER_FAILURE_RE.test(String(reason || ""));
// Bounded provider-retry ladder (2026-12-27 live: Security Flash Lite 503'd
// again on request 3 and had NO path left). Structured provider failures
// only (503 / 429-short / timeout, no output): rotate alternate models,
// exponential backoff 1m -> 3m -> 8m + jitter, HARD cap 6 total requests.
// Never infinite, never for verify-rejects or other non-provider failures.
// Basis: Google AI Studio troubleshooting — exponential backoff + jitter
// for transient errors only (https://aistudio.google.com/docs/troubleshooting).
export const PROVIDER_RETRY_CAP = 6;
export const PROVIDER_RETRY_MODELS = ["flash-lite-3-5", "flash-lite-3-1", "gemma-4-31b"];
export const PROVIDER_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000]; // 503 rotation inside 20m window; ladder cap unchanged // Phase0: 1/3/8m backoff + window pauses read as a 60m stall; bounded ladder cap unchanged
export function providerRetryDelayMs(providerRetryCount = 1, random = Math.random) {
  const base = PROVIDER_RETRY_BACKOFF_MS[Math.min(Math.max(providerRetryCount - 1, 0), PROVIDER_RETRY_BACKOFF_MS.length - 1)];
  return base + Math.floor(random() * 15_000); // jitter 0-15s
}
export function nextProviderRetryModel(lastModelId) {
  const i = PROVIDER_RETRY_MODELS.indexOf(lastModelId);
  return i < 0 ? PROVIDER_RETRY_MODELS[0] : PROVIDER_RETRY_MODELS[(i + 1) % PROVIDER_RETRY_MODELS.length];
}
export const STRUCTURED_KINDS = ["503", "timeout", "429-short", "429", "429-perday", "input-limit"];
export const isVerifyReject = (m) => Boolean(m?.verifyRejectedAt)
  || /^verification failed/i.test(String(m?.blockedReason || ""))
  || /^repair round:/i.test(String(m?.blockedReason || ""));
// Eligibility is STRUCTURED first: workers set mission.providerFailure only
// on the provider-error path. Legacy missions (pre-flag) fall back to the
// blockedReason text — but a verify-reject note containing "503" must NEVER
// grant recovery. Legacy missions already at request 3+ (live Security
// mission, 2026-12-27) enter the ladder only on the exact system-generated
// provider prefix "model request failed: Gemini API 503/429" — user text
// cannot forge that blockedReason (verify-rejects are excluded above and
// carry a different prefix). 429 model errors at cap are eligible for the
// first recovery; only 429-short continues up the ladder. PerDay quota
// never retries. Backoff: past the first recovery, eligible only once
// now >= nextRetryAt.
export function recoveryEligible(m, { now = Date.now() } = {}) {
  if (!m || !["blocked", "failed"].includes(m.status)) return false;
  const rc = m.requestCount || 0;
  if (rc >= PROVIDER_RETRY_CAP) return false;
  if (isVerifyReject(m)) return false;
  const pf = m.providerFailure;
  let structured = Boolean(pf && STRUCTURED_KINDS.includes(pf.kind));
  // Round-3: a 429/input-limit on one builder must rotate to a different
  // fallback within the same bounded ladder; it is not a manual-Reclaim
  // dead end at request 3. PerDay still never retries the SAME model:
  // requeue/provider routing switches model, and the hard cap remains.
  const legacyReason = String(m.blockedReason || "");
  const legacy429 = /Gemini API 429\b/.test(legacyReason) && !/PerDay|per[- ]day/i.test(legacyReason);
  const legacyExactProvider = /^model request failed: Gemini API (503|429)\b/.test(legacyReason)
    && !/PerDay|per[- ]day/i.test(legacyReason);
  const legacy = legacyExactProvider || (rc < 3 && (isProviderFailure(legacyReason) || legacy429));
  if (!structured && !legacy) return false;
  if (rc >= 2 && m.nextRetryAt && now < Date.parse(m.nextRetryAt)) return false; // visible queue/backoff
  return true;
}
// True when a structured provider block is simply waiting out its backoff
// (pipeline reports "waiting: provider retry at ..." instead of dead-end).
export function providerRetryWaiting(m, { now = Date.now() } = {}) {
  if (!m || !["blocked", "failed"].includes(m.status)) return false;
  if ((m.requestCount || 0) < 3 || (m.requestCount || 0) >= PROVIDER_RETRY_CAP) return false;
  if (!m.providerFailure || !STRUCTURED_KINDS.includes(m.providerFailure.kind)) return false;
  if (m.providerFailure.kind === "429") return false;
  return Boolean(m.nextRetryAt && now < Date.parse(m.nextRetryAt));
}
// Worker-BLOCKED repair (2026-12-27 live P1: Deploy worker returned
// status=blocked claiming approval was awaited when the gate was already
// approved; no button, pipeline looped). Distinct from provider ladder:
// the model DID produce output, so repair = corrected context (blocker
// reason + recorded gate state) and a bounded re-run. Hard cap 2 repair
// rounds; never fake-verify, never infinite. Research basis: approval is
// workflow state, escalation after failure thresholds with history
// attached (STRATEGY-A-TO-Z.md hardening round 2).
export const WORKER_REPAIR_CAP = 2;
export const isWorkerBlocked = (m) => Boolean(m && ["blocked","failed"].includes(m.status)
  && (m.workerBlocked || /^worker reported blocked:/i.test(String(m.blockedReason || ""))));
export function workerRepairEligible(m) {
  if (!isWorkerBlocked(m) || isVerifyReject(m)) return false;
  return (m.workerRepairCount || 0) < WORKER_REPAIR_CAP;
}
// verify -> superseded: a duplicate awaiting verify beside a verified
// (done) same-stage mission is stale, not in flight (2026-12-27 live
// 6/7). Running has no superseded edge: in-flight work is never cut.
// Planning/lease resume helpers (audit P0-4): a mission still being planned
// (submission.state=planning, no plan) must never be claimed/run unplanned;
// stale planning (>65s: planner function died) is replanned by the server
// before run. A running mission whose lease expired is reclaimable.
export const PLANNING_STALE_MS = 65_000; // 55s planner window + 10s grace; 90s made 3 dead windows ~5min
export const isPlanningMission = (m) => m?.submission?.state === "planning" && !m?.plan;
export const isStalePlanning = (m, now = Date.now()) => isPlanningMission(m)
  && now - (Date.parse(m.submission?.at || "") || 0) >= PLANNING_STALE_MS;
export const LEASE_HEARTBEAT_STALE_MS = 75_000;
export const isLeaseLive = (m, now = Date.now()) => {
  const heartbeatAt = Number(m?.lease?.heartbeatAt || m?.lease?.claimedAt || 0);
  return Boolean(m?.status === "running" && m.lease && Number(m.lease.expiresAt) >= now
    && (!heartbeatAt || heartbeatAt >= now - LEASE_HEARTBEAT_STALE_MS));
};
export const isLeaseExpired = (m, now = Date.now()) => m?.status === "running" && !isLeaseLive(m, now);
// Supervisor roots coordinate; they spend no model call. Counting their
// leases toward the worker parallel cap let old stuck roots starve a
// fresh task's children (round-2 rerun). Actual worker/child missions
// still count, so the studio cap remains a real model-work cap.
export const isCoordinationRoot = (m) => Boolean(m && !m.parentMissionId
  && (m.orchestration?.steps?.length || String(m.lease?.owner || "").startsWith("main-office:orchestrator")));
export const runningWorkCount = (missions, now = Date.now(), excludeIds = new Set()) => {
  const archivedRoots = new Set(missions.filter((m) => m.archivedAt).map((m) => m.id));
  return missions.filter((m) => {
    if (excludeIds.has(m.id) || isCoordinationRoot(m) || m.archivedAt) return false;
    if (archivedRoots.has(m.rootMissionId) || archivedRoots.has(m.parentMissionId)) return false;
    // A sandbox interaction is remote work already paid for; locally it
    // is only a cheap poll (no model call, no quota). Counting poll
    // leases toward the model-work cap let three old sandbox polls
    // block a fresh task's step-3 child claim indefinitely.
    if (m.antigravity?.interactionId) return false;
    return isLeaseLive(m, now);
  }).length;
};
const TRANSITIONS = { queued: ["running", "blocked", "superseded"], running: ["verify", "queued", "blocked", "failed"], verify: ["done", "queued", "failed", "superseded"], blocked: ["queued", "superseded"], failed: ["queued", "superseded"], done: [], superseded: [] };
export const canTransition = (from, to) => (TRANSITIONS[from] || []).includes(to);
