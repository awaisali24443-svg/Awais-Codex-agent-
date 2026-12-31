// Antigravity sandbox polling: stale-sandbox detection + poll loop.
import { resolveModel } from "../models/backend.js";
import { resolveApiKey } from "../auth-vault/backend.js";
import { buildContextPack, parseEvidence, rawReplySnippet } from "../evidence/backend.js";
import { uniqueWorkerId, isLeaseLive } from "../missions/backend.js";
import { pollAntigravityInteraction, summarizeSteps, interactionOutputText, interactionState } from "../antigravity/backend.js";
import { redactSecrets } from "../security/backend.js";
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
  // Only interaction-scoped timestamps prove staleness. Falling back to
  // mission.createdAt/statusAt declared a just-created interaction on
  // an old mission instantly stale and abandoned paid work; with no
  // interaction timestamp the first poll stamps one instead.
  const startedAt = Date.parse(ag.startedAt || "") || Date.parse(mission.requests?.at(-1)?.at || "") || 0;
  if (!startedAt) return null;
  const lastProgressAt = Date.parse(ag.lastProgressAt || "") || startedAt;
  if (startedAt && nowMs - startedAt >= maxAgeMs)
    return { reason: "max_age", ageMs: nowMs - startedAt, polls: ag.polls || 0 };
  if (lastProgressAt && nowMs - lastProgressAt >= noProgressMs)
    return { reason: "no_progress", ageMs: startedAt ? nowMs - startedAt : null, idleMs: nowMs - lastProgressAt, polls: ag.polls || 0 };
  return null;
}

// Progress is more than step count: one long step whose text/output
// keeps growing, a step-type change, or an environment appearing are
// all a live sandbox. Counting steps only declared such builds stale
// and abandoned the paid interaction.
function progressSignature(interaction, summary, environmentId) {
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  let textChars = 0;
  for (const st of steps) {
    if (typeof st?.text === "string") textChars += st.text.length;
    if (typeof st?.output === "string") textChars += st.output.length;
    for (const c of Array.isArray(st?.content) ? st.content : [])
      if (typeof c?.text === "string") textChars += c.text.length;
  }
  const types = Object.entries(summary.stepTypes || {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([summary.stepsCount || 0, types, environmentId || null,
    textChars, interactionOutputText(interaction).length]);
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
  if (!key) {
    // Resumable, never blocked: blocking + requeue clears the
    // interaction id, abandoning the already-paid sandbox build.
    // Stay running with an expired lease so polling resumes (and can
    // be claimed) the moment a key is configured.
    if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
    mission = store.update("missions", missionId, {
      lease: { ...(store.get("missions", missionId).lease || {}), owner: workerId, expiresAt: Date.now() - 1, heartbeatAt: Date.now() },
      antigravity: { ...mission.antigravity, status: "running",
        lastPollError: "key not configured: set GEMINI_API_KEY on the server — paid interaction preserved, polling resumes when configured",
        lastPolledAt: new Date().toISOString() } });
    return { ok: false, reason: "key_not_configured",
      detail: "key not configured — paid Antigravity interaction preserved and resumable, not blocked", mission };
  }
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
      // Renew BEFORE the fetch: a poll can take up to its 30s timeout,
      // and a lease expiring mid-fetch invites a second poller/runner.
      // Renewal covers the fetch timeout even for a short poll window;
      // the window-end path still expires the lease for resume.
      const curLease = store.get("missions", missionId)?.lease;
      if (curLease?.expiresAt && curLease.expiresAt - Date.now() < 35000) {
        try { engine.heartbeat(missionId, workerId, Math.max(leaseMs, 40000), fence.token); }
        catch { return claimLost(); }
      }
      try { interaction = await pollAntigravityInteraction({ apiKey: key, interactionId: mission.antigravity.interactionId, fetchImpl }); }
      catch (e) {
        // A poll failure is not a model failure: keep the mission running
        // and resumable, record the poll error honestly on the card.
        const detail = redactSecrets(e.name === "TimeoutError" || e.name === "AbortError" ? "poll timed out" : e.message);
        if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
        mission = store.update("missions", missionId, { lease: null,
          antigravity: { ...mission.antigravity, status: "running", polls: polls + 1, lastPollError: detail, lastPolledAt: new Date().toISOString() } });
        store.log("mission.antigravityPollError", { missionId, detail });
        return { ok: false, reason: "antigravity_poll_error", detail, mission };
      }
      polls++;
      // Persist progress only on real change or every 15s: writing the
      // whole document every 2.5s poll burned Neon quota for a counter.
      // The signature covers step content growth, not just step count.
      const summary0 = summarizeSteps(interaction.steps);
      const envId0 = interaction.environment_id || interaction.environmentId || mission.antigravity.environmentId;
      const sig = `${interactionState(interaction)}:${progressSignature(interaction, summary0, envId0)}`;
      if (sig !== lastSig || Date.now() - lastPersistAt >= 15000 || interactionState(interaction) !== "running") {
        if (!engine.leaseFenceOk(missionId, fence)) return claimLost();
        lastSig = sig; lastPersistAt = Date.now();
        mission = store.get("missions", missionId);
        const summary = summary0;
        const environmentId = envId0;
        const progressSig = progressSignature(interaction, summary, environmentId);
        const storedTypes = mission.antigravity.stepTypes || {};
        // Legacy records have no progressSig: only a step-count rise, a
        // change vs a non-empty stored type map, or a newly assigned
        // environment counts — an unknown baseline is not progress
        // (that would resurrect a genuinely stuck sandbox for 8 min).
        const progressed = (summary.stepsCount || 0) > (mission.antigravity.stepsCount || 0)
          || (mission.antigravity.progressSig
            ? progressSig !== mission.antigravity.progressSig
            : (Object.keys(storedTypes).length > 0
                && JSON.stringify(Object.entries(storedTypes).sort(([a], [b]) => a.localeCompare(b)))
                  !== JSON.stringify(Object.entries(summary.stepTypes || {}).sort(([a], [b]) => a.localeCompare(b))))
              || (!mission.antigravity.environmentId && Boolean(environmentId)));
        const nowIso = new Date().toISOString();
        mission = store.update("missions", missionId, { antigravity: { ...mission.antigravity,
          environmentId,
          status: interactionState(interaction), ...summary, progressSig,
          startedAt: mission.antigravity.startedAt || mission.requests?.at(-1)?.at || nowIso,
          lastProgressAt: progressed ? nowIso
            : (mission.antigravity.lastProgressAt || mission.antigravity.startedAt || mission.requests?.at(-1)?.at || nowIso),
          polls, lastPollError: null, lastPolledAt: nowIso } });
      } else mission = { ...mission, antigravity: { ...mission.antigravity, polls, lastPolledAt: new Date().toISOString() } };
    }
    const state = interactionState(interaction);
    if (state === "completed") {
      const text = interactionOutputText(interaction);
      const evidence = parseEvidence(text);
      if (!evidence) { engine.blockMission(missionId, `Antigravity reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`, fence); return { ok: false, reason: "invalid_evidence" }; }
      // Renew before completing: the final fetch may have outlived the
      // lease. If the token is no longer ours the new owner polls the
      // same completed interaction — paid work is not lost either way.
      try { engine.heartbeat(missionId, workerId, 120000, fence.token); }
      catch { return claimLost(); }
      mission = store.get("missions", missionId) || mission;
      // Attribute to the creator model persisted at create time (or the
      // request record), never to whatever model resolves now.
      const resolved = resolveModel(store, { factory: mission.factory, mission }, env);
      evidence.modelId = mission.antigravity?.modelId || mission.requests?.at(-1)?.modelId || resolved.modelId;
      evidence.model = mission.antigravity?.model || mission.requests?.at(-1)?.model || resolved.apiModel;
      return finishEvidence(engine, mission, { workerId, leaseToken: fence.token, requestNumber: mission.requestCount || null, pack, evidence, rawText: text, key, mock: false });
    }
    if (state === "failed") {
      const detail = redactSecrets(String(interaction.error?.message || interaction.error || interaction.status || "unknown"));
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
