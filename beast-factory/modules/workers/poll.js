// Antigravity sandbox polling: stale-sandbox detection + poll loop.
import { resolveModel } from "../models/backend.js";
import { resolveApiKey } from "../auth-vault/backend.js";
import { buildContextPack, parseEvidence, rawReplySnippet } from "../evidence/backend.js";
import { uniqueWorkerId, isLeaseLive } from "../missions/backend.js";
import { pollAntigravityInteraction, summarizeSteps, interactionOutputText, interactionState } from "../antigravity/backend.js";
import { sleep, classifyProviderError } from "./provider-call.js";
import { finishEvidence } from "./evidence-finish.js";

// Sandbox stale timeout: an interaction that makes no step progress for
// 8 minutes (or runs 20 minutes total) is abandoned as a provider
// timeout so the bounded ladder rotates to a text fallback — polling
// forever (live: checked 45x, fresh task stuck at step 3) is not recovery.
export const SANDBOX_NO_PROGRESS_MS = 8 * 60 * 1000;
export const SANDBOX_MAX_AGE_MS = 20 * 60 * 1000;
export function sandboxStale(mission, nowMs = Date.now(), env = process.env) {
  const ag = mission?.antigravity;
  if (!ag?.interactionId) return null;
  const noProgressMs = Math.max(1000, Number(env.BEAST_SANDBOX_NO_PROGRESS_MS) || SANDBOX_NO_PROGRESS_MS);
  const maxAgeMs = Math.max(noProgressMs, Number(env.BEAST_SANDBOX_MAX_AGE_MS) || SANDBOX_MAX_AGE_MS);
  const startedAt = Date.parse(ag.startedAt || "") || Date.parse(mission.requests?.at(-1)?.at || "")
    || Date.parse(mission.statusAt || "") || Date.parse(mission.createdAt || "") || 0;
  const lastProgressAt = Date.parse(ag.lastProgressAt || "") || startedAt;
  if (startedAt && nowMs - startedAt >= maxAgeMs)
    return { reason: "max_age", ageMs: nowMs - startedAt, polls: ag.polls || 0 };
  if (lastProgressAt && nowMs - lastProgressAt >= noProgressMs)
    return { reason: "no_progress", ageMs: startedAt ? nowMs - startedAt : null, idleMs: nowMs - lastProgressAt, polls: ag.polls || 0 };
  return null;
}

// the poll window ends (mission stays running, resumable). Polling never
// reserves quota and never increments requestCount.
export async function pollAntigravityMission(engine, missionId, { workerId = null, leaseToken = null, env = process.env, fetchImpl = fetch, pollWindowMs = 50000, pollIntervalMs = 2500, pack = null, firstInteraction = null, internal = false } = {}) {
  const store = engine.store;
  // Never steal the lease from a runner active in this process (Helium
  // defect: poll overwrote lease without an inFlight check). The creating
  // runMission already holds inFlight when it hands off with firstInteraction.
  if (engine.inFlight.has(missionId) && !firstInteraction && !internal)
    return { ok: false, reason: "already_running", detail: "mission is already running in this process — poll not started", mission: store.get("missions", missionId) };
  // External polls join inFlight too: two concurrent poll requests in one
  // process previously both stole the lease and raced finishEvidence.
  const joinInFlight = !firstInteraction && !internal;
  if (joinInFlight) engine.inFlight.add(missionId);
  try { return await pollAntigravityInner(engine, missionId, { workerId, leaseToken, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, firstInteraction, internal }); }
  finally { if (joinInFlight) engine.inFlight.delete(missionId); }
}
async function pollAntigravityInner(engine, missionId, { workerId = null, leaseToken = null, env = process.env, fetchImpl = fetch, pollWindowMs = 50000, pollIntervalMs = 5000, pack = null, firstInteraction = null, internal = false } = {}) {
  const store = engine.store;
  let mission = store.get("missions", missionId);
  const pollErr = (statusCode, msg) => { const e = new Error(msg); e.statusCode = statusCode; return e; };
  if (!mission) throw pollErr(404, "mission not found");
  if (!mission.antigravity?.interactionId) throw pollErr(409, "mission has no Antigravity interaction to poll");
  if (mission.status !== "running") throw pollErr(409, `mission is ${mission.status}, not running — nothing to poll`);
  // Lease gate (audit P1): polling must not steal a LIVE lease owned by
  // another worker/token. An explicit other worker, or a mismatched
  // token, is refused without touching the lease or fetching. The
  // anonymous server resume poll (no worker/token: UI auto-poll) keeps
  // the existing owner/token — it refreshes, never reassigns — and an
  // expired/absent lease is taken over with a FRESH token so the old
  // runner's fence fails from here on.
  const leaseMs = Math.min(120000, Math.max(15000, Math.max(0, pollWindowMs) + 15000));
  const nowMs = Date.now();
  if (isLeaseLive(mission, nowMs)) {
    if ((leaseToken && leaseToken !== mission.lease.token)
        || (workerId && workerId !== mission.lease.owner && leaseToken !== mission.lease.token))
      return { ok: false, reason: "lease_held", detail: "another worker holds a live lease on this mission — poll not started, lease untouched", mission };
    workerId = workerId || mission.lease.owner;
    mission = store.update("missions", missionId, { lease: { ...mission.lease, owner: workerId,
      expiresAt: nowMs + leaseMs, heartbeatAt: nowMs } });
  } else if ((internal || firstInteraction) && mission.lease?.token
      && (!leaseToken || leaseToken === mission.lease.token)
      && (!workerId || workerId === mission.lease.owner)) {
    // Creating runner handing off / resuming its own interaction: same
    // claim, keep its token even if the lease just lapsed.
    workerId = workerId || mission.lease.owner;
    mission = store.update("missions", missionId, { lease: { ...mission.lease, owner: workerId,
      expiresAt: nowMs + leaseMs, heartbeatAt: nowMs } });
  } else {
    workerId = workerId || mission.lease?.owner || uniqueWorkerId();
    mission = store.update("missions", missionId, { lease: { owner: workerId,
      token: globalThis.crypto.randomUUID(), fence: (mission.lease?.fence || mission.attempts || 0) + 1,
      claimedAt: nowMs, expiresAt: nowMs + leaseMs, heartbeatAt: nowMs } });
  }
  const fence = { workerId, token: mission.lease?.token || null };
  const claimLost = () => ({ ok: false, reason: "claim_lost", detail: "lease lost during poll — stale poller touched nothing", mission: store.get("missions", missionId) });
  const { key } = resolveApiKey(store, env);
  if (!key) { engine.blockMission(missionId, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)", fence); return { ok: false, reason: "key_not_configured" }; }
  const abandonStaleSandbox = () => {
    if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
    const stale = sandboxStale(store.get("missions", missionId), Date.now(), env);
    if (!stale) return null;
    const cur = store.get("missions", missionId);
    store.update("missions", missionId, { antigravity: { ...cur.antigravity, status: "timeout",
      staleTimeout: { ...stale, at: new Date().toISOString() } } });
    const detail = `Antigravity sandbox stale timeout (${stale.reason}, polls ${stale.polls}) — interaction abandoned, provider ladder rotates to a text fallback automatically; no manual Reclaim needed`;
    engine.blockMission(missionId, detail, { providerFailure: { kind: "timeout" }, ...fence });
    store.log("mission.antigravityStaleTimeout", { missionId, ...stale });
    return { ok: false, reason: "sandbox_stale_timeout", detail, mission: store.get("missions", missionId) };
  };
  pack = pack || buildContextPack(store, mission, env);
  const deadline = Date.now() + Math.max(0, pollWindowMs);
  let interaction = firstInteraction;
  let polls = mission.antigravity?.polls || 0, lastPersistAt = 0, lastSig = "";
  const pollStartedAt = Date.now();
  for (;;) {
    if (!interaction) {
      try { interaction = await pollAntigravityInteraction({ apiKey: key, interactionId: mission.antigravity.interactionId, fetchImpl }); }
      catch (e) {
        // A poll failure is not a model failure: keep the mission running
        // and resumable, record the poll error honestly on the card.
        const detail = e.name === "TimeoutError" || e.name === "AbortError" ? "poll timed out" : e.message;
        if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
        mission = store.update("missions", missionId, { lease: null,
          antigravity: { ...mission.antigravity, status: "running", polls: polls + 1, lastPollError: detail, lastPolledAt: new Date().toISOString() } });
        store.log("mission.antigravityPollError", { missionId, detail });
        return { ok: false, reason: "antigravity_poll_error", detail, mission };
      }
      polls++;
      // Persist progress only on real change or every 15s: writing the
      // whole document every 2.5s poll burned Neon quota for a counter.
      const sig = `${interactionState(interaction)}:${summarizeSteps(interaction.steps).stepsCount}`;
      if (sig !== lastSig || Date.now() - lastPersistAt >= 15000 || interactionState(interaction) !== "running") {
        if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
        lastSig = sig; lastPersistAt = Date.now();
        mission = store.get("missions", missionId);
        const summary = summarizeSteps(interaction.steps);
        const progressed = (summary.stepsCount || 0) > (mission.antigravity.stepsCount || 0);
        mission = store.update("missions", missionId, { antigravity: { ...mission.antigravity,
          environmentId: interaction.environment_id || interaction.environmentId || mission.antigravity.environmentId,
          status: interactionState(interaction), ...summary,
          startedAt: mission.antigravity.startedAt || mission.requests?.at(-1)?.at || mission.createdAt || new Date().toISOString(),
          lastProgressAt: progressed ? new Date().toISOString()
            : (mission.antigravity.lastProgressAt || mission.antigravity.startedAt || mission.requests?.at(-1)?.at || mission.createdAt || new Date().toISOString()),
          polls, lastPollError: null, lastPolledAt: new Date().toISOString() } });
      } else mission = { ...mission, antigravity: { ...mission.antigravity, polls, lastPolledAt: new Date().toISOString() } };
    }
    const state = interactionState(interaction);
    if (state === "completed") {
      const text = interactionOutputText(interaction);
      const evidence = parseEvidence(text);
      if (!evidence) { engine.blockMission(missionId, `Antigravity reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`, fence); return { ok: false, reason: "invalid_evidence" }; }
      const resolved = resolveModel(store, { factory: mission.factory, mission }, env); evidence.model = resolved.apiModel; evidence.modelId = resolved.modelId;
      return finishEvidence(engine, mission, { workerId, leaseToken: fence.token, requestNumber: mission.requestCount || null, pack, evidence, rawText: text, key, mock: false });
    }
    if (state === "failed") {
      const detail = interaction.error?.message || interaction.error || interaction.status || "unknown";
      engine.blockMission(missionId, `Antigravity interaction failed: ${String(detail).slice(0, 300)} — recovery: requeue to retry as the repair request, or provider-recovery requeue (rotated model)`,
        { providerFailure: classifyProviderError(new Error(`Antigravity request failed: ${String(detail).slice(0, 300)}`)), ...fence });
      return { ok: false, reason: "model_error", detail: String(detail) };
    }
    const staleResult = abandonStaleSandbox();
    if (staleResult) return staleResult;
    if (Date.now() >= deadline) {
      // Still building in the sandbox. Stay running with an expired lease
      // so run-next / UI auto-poll resumes polling — no new request.
      if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
      mission = store.update("missions", missionId, { lease: { ...(store.get("missions", missionId).lease || {}), owner: workerId, expiresAt: Date.now() - 1, heartbeatAt: Date.now() },
        antigravity: { ...mission.antigravity, polls, lastPolledAt: new Date().toISOString() } });
      engine.checkpoint(missionId, "antigravity-running", { interactionId: mission.antigravity.interactionId, environmentId: mission.antigravity.environmentId, polls }, fence);
      return { ok: false, reason: "antigravity_running", detail: "Antigravity sandbox still working — polling resumes automatically, no extra request spent", mission };
    }
    interaction = null;
    // Adaptive: fast early (short builds finish sooner), slower later
    // (long sandbox build — polling harder does not speed it, only burns).
    const age = Date.now() - pollStartedAt;
    const interval = Math.min(pollIntervalMs, age < 30000 ? 1500 : age < 120000 ? 2500 : 5000);
    await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
    // Lease already covers window+grace; heartbeat write only near expiry.
    const cur = store.get("missions", missionId);
    if (cur?.lease?.expiresAt && cur.lease.expiresAt - Date.now() < 10000)
      try { engine.heartbeat(missionId, workerId, leaseMs, fence.token); } catch {}
  }
}
