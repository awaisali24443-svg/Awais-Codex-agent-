// Mission runner: runMission end-to-end, provider auto-recovery ladder,
// runNext (claim + run). Polling in poll.js, evidence finish in evidence-finish.js.
import { resolveModel, autoRecoveryFallback, rotationCandidates } from "../models/backend.js";
import { resolveApiKey } from "../auth-vault/backend.js";
import { buildContextPack, parseEvidence, rawReplySnippet, buildPrompt, extractHtmlBody } from "../evidence/backend.js";
import { uniqueWorkerId, PROVIDER_RETRY_CAP, isPlanningMission, isLeaseExpired } from "../missions/backend.js";
import { isProductionEnv, mockAllowed } from "../../src/config.js";
import { createAntigravityInteraction, summarizeSteps, interactionState } from "../antigravity/backend.js";
import { redactSecrets } from "../security/backend.js";
import { circuitState, recordProviderOutcome, appendMissionEvent } from "../reliability/backend.js";
import { sleep, callGemini, liveThinkingWriter, ANTIGRAVITY_INPUT_CHAR_CAP, compactPack, mockEvidence, classifyProviderError, isAutoRecoverableError } from "./provider-call.js";
import { blockModelError, finishEvidence } from "./evidence-finish.js";
import { pollAntigravityMission } from "./poll.js";
import { primaryTimeoutMs, fallbackTimeoutMs, switchDelayMs, chainEligible, isPageMission } from "./provider-chain.js";
import { templateFallbackEvidence } from "./template-fallback.js";

// Renew our own lease for its ORIGINAL duration (capped 120s): a
// confirm/backoff delay must not eat the lease, but renewal must not
// stretch a deliberately short lease either (expiry-resume relies on it).
function renewOwnLease(engine, missionId, fence) {
  const lease = engine.store.get("missions", missionId)?.lease;
  const dur = lease?.expiresAt && lease?.claimedAt
    ? Math.min(300000, Math.max(1, lease.expiresAt - lease.claimedAt)) : 300000;
  try { engine.heartbeat(missionId, fence.workerId, dur, fence.token); } catch {}
}

// ---- run one mission end to end -------------------------------------------
export async function runMission(engine, mission, { workerId = null, env = process.env, fetchImpl = fetch, simulateCrashAfterCheckpoint = false, pollWindowMs, pollIntervalMs, sleepImpl = sleep, random = Math.random, now = Date.now } = {}) {
  workerId = workerId || mission.lease?.owner || uniqueWorkerId();
  const store = engine.store;
  if (engine.inFlight.has(mission.id)) return { ok: false, reason: "already_running", detail: "mission already running in this process — double-run refused" };
  engine.inFlight.add(mission.id);
  try { return await runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint, pollWindowMs, pollIntervalMs, sleepImpl, random, now }); }
  finally { engine.inFlight.delete(mission.id); }
}
async function runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint, pollWindowMs = 40000, pollIntervalMs = 2500, sleepImpl = sleep, random = Math.random, now = Date.now }) {
  // Autonomy deadline enforced: mission budget deadlineMs (default 55s)
  // bounds the whole run incl. recovery, inside the 60s serverless cap.
  const serverless = env.VERCEL === "1" || env.BEAST_SERVERLESS === "1";
  const deadlineMs = Math.min(serverless ? 55000 : 180000,
    Math.max(5000, mission.budget?.deadlineMs || (serverless ? 55000 : 150000)));
  const deadline = Date.now() + deadlineMs;
  if (isPlanningMission(mission)) {
    // Never run unplanned: hand it back to queued for plan-first/replan.
    // Only the lease holder hands it back; a stale snapshot must not
    // transition a planning mission another runner now owns.
    if (mission.status === "running" && engine.leaseFenceOk(mission.id, { workerId, token: mission.lease?.token || null }))
      { try { engine.transition(engine.store.get("missions", mission.id), "queued", { lease: null }); } catch {} }
    return { ok: false, reason: "planning_incomplete", detail: "mission has no plan yet (planning) — plan/replan first, no model call made" };
  }
  const store = engine.store;
  // BEAST_MOCK is refused in production (fail closed): mock evidence must
  // never be produced on the live deployment, whatever the env says.
  const mock = mockAllowed(env);
  const { key } = resolveApiKey(store, env);
  // BF-01: cross-instance claim gate before spending anything — and
  // before BLOCKING anything: the missing-key block used to fire on a
  // mission this runner might not own (audit P1). Confirm first.
  const confirmed = await engine.confirmClaim(mission.id, mission.lease?.token);
  if (!confirmed && store.degraded) {
    // Hand back ONLY our own claim: a stale snapshot whose lease was
    // taken over must never requeue (steal) the live owner's run just
    // because storage is degraded. Fence = exact worker + token.
    const cur = store.get("missions", mission.id);
    if (cur?.status === "running"
        && engine.leaseFenceOk(mission.id, { workerId, token: mission.lease?.token || null }))
      { try { engine.transition(cur, "queued", { lease: null }); } catch {} }
    return { ok: false, reason: "storage_wait", detail: "Postgres is temporarily unavailable — claim was not durable, so no model call was made; server supervisor retries after the storage probe", mission: store.get("missions", mission.id) };
  }
  if (!confirmed) return { ok: false, reason: "claim_lost", detail: "another instance won this mission claim — no model call made" };
  mission = confirmed;
  // Runner fence for every side effect below (block/spend/checkpoint/
  // record): if the lease is taken over mid-run, this runner goes inert.
  const fence = { workerId, token: mission.lease?.token || null };
  // Renew immediately: confirmClaim's flush/refresh may have eaten most
  // of the claim lease, and a lapsed lease invites a second runner.
  renewOwnLease(engine, mission.id, fence); mission = store.get("missions", mission.id);
  // Paid-interaction resume FIRST, before the missing-key block, model
  // resolution, circuit-breaker skip, oversized-input routing and quota
  // rotation: an interaction already created (and paid for) is polled to
  // completion whatever model would be resolved now. Routing first
  // abandoned the sandbox build and spent a second request. A missing
  // key is handled inside poll as resumable, never as a block (a block
  // + requeue clears the interaction id and loses the paid work).
  if (!mock && mission.antigravity?.interactionId) {
    const pack = buildContextPack(store, mission, env);
    return pollAntigravityMission(engine, mission.id, { workerId, leaseToken: fence.token, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, internal: true });
  }
  if (!mock && !key) {
    engine.blockMission(mission.id, String(env.BEAST_MOCK ?? "").trim() === "1" && isProductionEnv(env)
      ? "key not configured: BEAST_MOCK is refused in production and GEMINI_API_KEY is not set on the server"
      : "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)", fence);
    return { ok: false, reason: "key_not_configured" };
  }
  let selected = resolveModel(store, { factory: mission.factory, mission }, env);
  // Circuit breaker (research P0-3): model with 3 straight provider
  // failures is skipped for 60s in favour of the fallback, recorded.
  if (!mock && circuitState(store, selected.modelId).open) {
    const fb = autoRecoveryFallback(selected, env);
    if (fb) { appendMissionEvent(store, mission.id, "circuit_open_skip", { from: selected.modelId, to: fb.modelId }); selected = fb; }
  }
  let pack = buildContextPack(store, mission, env);
  // Quota/input-aware builder routing BEFORE reserve: an oversized
  // Antigravity input is a predictable 400/429 dead end. Route the same
  // mission to the fallback model with a compact pack, within caps.
  if (!mock && selected.engine === "antigravity" && buildPrompt(pack).length > ANTIGRAVITY_INPUT_CHAR_CAP) {
    const fb = autoRecoveryFallback(selected, env);
    if (fb) {
      appendMissionEvent(store, mission.id, "builder_input_routed", { from: selected.modelId, to: fb.modelId, promptChars: buildPrompt(pack).length, cap: ANTIGRAVITY_INPUT_CHAR_CAP });
      selected = fb; pack = compactPack(pack);
      store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: "input-limit-routing" });
      mission = store.get("missions", mission.id);
    } else pack = compactPack(pack, ANTIGRAVITY_INPUT_CHAR_CAP);
  }
  // (Antigravity resume is handled above, before model routing: polling
  // an existing interaction spends NO quota and creates NO second one.)
  // Attempt/request 3+ provider ladder is automatic, not manual Reclaim:
  // record bounded approval before reserve when last failure was quota/input.
  if ((mission.requestCount || 0) >= 2 && (mission.requestCount || 0) < PROVIDER_RETRY_CAP
      && ["429", "429-short", "429-perday", "input-limit", "503", "timeout"].includes(mission.providerFailure?.kind || "")
      && !(mission.nextRetryAt && Date.parse(mission.nextRetryAt) > now())) {
    const nextRequest = (mission.requestCount || 0) + 1;
    store.update("missions", mission.id, { providerRecovery: {
      approvedAt: new Date(now()).toISOString(), usedAt: new Date(now()).toISOString(),
      approvedForRequest: nextRequest, providerRetryCount: (mission.providerRetryCount || 0) + 1,
      rotationFrom: mission.requests?.at(-1)?.modelId || selected.modelId,
      fromRequestCount: mission.requestCount || 0, cause: mission.providerFailure.kind,
      modelId: selected.modelId, automatic: true },
      providerRetryCount: (mission.providerRetryCount || 0) + 1, nextRetryAt: null });
    mission = store.get("missions", mission.id);
  }
  // Quota-aware rotation BEFORE reserve (Phase0: Helium 20/20, Design
  // blocked on a dead model instead of rotating). If the selected model
  // or its lane is exhausted today, walk the rotation chain to the first
  // model with ledger room — same key, same caps, recorded on the card.
  if (!mock && !(selected.engine === "antigravity" && mission.antigravity?.interactionId)
      && !engine.quotaRoomFor(selected)) {
    const next = rotationCandidates(selected, env).find((c) => engine.quotaRoomFor(c));
    if (next) {
      appendMissionEvent(store, mission.id, "quota_rotation",
        { from: selected.modelId, to: next.modelId, reason: "selected model/lane quota exhausted today" });
      if (selected.engine === "antigravity") pack = compactPack(pack);
      selected = next;
      store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: "quota-rotation" });
      mission = store.get("missions", mission.id);
    }
  }
  const isRepair = (mission.requestCount || 0) >= 1;
  const approvedFor = mission.providerRecovery?.approvedForRequest || ((mission.requestCount || 0) + 1);
  // reserveQuota itself is unfenced: a runner that lost the lease during
  // routing must not reserve (or later spend) against the new owner.
  if (!engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost before quota reservation — no model call made" };
  const reserve = engine.reserveQuota(mission, { reason: mission.workerRepair?.approvedAt && mission.workerRepair.approvedForRequest === (mission.requestCount || 0) + 1
      ? `worker-blocked repair round ${mission.workerRepair.round}/${mission.workerRepair.cap}: corrected context after worker-reported block`
      : mission.providerRecovery?.approvedAt && (mission.requestCount || 0) >= 2
      ? (approvedFor >= 4 ? `provider-retry-${mission.providerRetryCount || approvedFor - 2}: bounded ladder after provider failure (cap ${PROVIDER_RETRY_CAP})`
        : "provider-recovery: manual requeue after provider failure (rotated model)")
      : isRepair ? `repair round: ${mission.blockedReason || "verification failed"}` : "mission", lane: selected.lane, modelId: selected.modelId, model: selected.apiModel, modelRpd: selected.rpd });
  if (!reserve.ok) { engine.blockMission(mission.id, reserve.reason, fence); return { ok: false, reason: "quota_cap", detail: reserve.reason }; }
  const confirmedQuota = await engine.confirmQuota(mission, reserve.entry.id);
  if (!confirmedQuota) { engine.blockMission(mission.id, "quota arbitration lost: a concurrent instance took the last quota unit — no model call made", fence); return { ok: false, reason: "quota_cap", detail: "quota arbitration lost" }; }
  reserve.entry = confirmedQuota;
  // Snapshot the resolved model only AFTER quota is reserved, so a
  // quota-blocked mission is not pinned to a model it never ran on.
  if (!mission.resolvedModelId)
    mission = store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: selected.source });
  store.update("missions", mission.id, { injectedSkills: pack.skills.map((x) => x.name), loadedSkills: (pack.loadedSkills || []).map((x) => x.id) });
  if (pack.loadedSkills?.length) appendMissionEvent(store, mission.id, "skills_loaded", { skills: pack.loadedSkills.map((x) => x.id) });
  if (!engine.checkpoint(mission.id, "context-packed", { lane: selected.lane, mock, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, modelId: selected.modelId, model: selected.apiModel, modelSource: selected.source }, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost before the model call — no model call made" };
  if (simulateCrashAfterCheckpoint) throw new Error("simulated crash after checkpoint");
  if (mock) {
    engine.recordRequest(mission.id, { mock: true, model: selected.apiModel, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, ...fence });
    if (selected.engine === "antigravity")
      store.update("missions", mission.id, { antigravity: { interactionId: `mock-interaction-${mission.id.slice(0, 8)}`, environmentId: `mock-env-${mission.id.slice(0, 8)}`, status: "completed", stepsCount: 0, stepTypes: {}, polls: 0, mock: true, modelId: selected.modelId, model: selected.apiModel, filesDownload: "mock: no sandbox files" } });
    const evidence = mockEvidence(mission, pack.skills); evidence.model = selected.apiModel; evidence.modelId = selected.modelId;
    return finishEvidence(engine, mission, { workerId, leaseToken: fence.token, requestNumber: reserve.requestNumber, pack, evidence, rawText: null, key, mock });
  }
  const model = selected.apiModel; // the ONE request uses the selected model/agent
  // Exactly ONE model request for the complete task. Recorded before the
  // call so even a failed call is counted honestly; no follow-up calls.
  if (!engine.recordRequest(mission.id, { mock: false, model, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, ...fence }))
    return { ok: false, reason: "claim_lost", detail: "lease lost before the model call — no model call made" };
  if (!engine.dispatchQuota(mission, { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id }))
    return { ok: false, reason: "claim_lost", detail: "lease lost before the model call — no model call made" }; // reserved -> dispatched before the call goes out
  // Flush-before-spend (audit P1): request record + dispatched quota
  // must be DURABLE before the provider call. Coalesced save (800ms)
  // left a crash window where the call was spent but the record was
  // lost, so resume could spend again. Flush failure = no call; the
  // dispatched reservation is reused on resume, never double-spent.
  try { await store.flush(); }
  catch (e) { return { ok: false, reason: "storage_wait", detail: `storage flush failed before the model call (${redactSecrets(e.message)}) — no model call made; supervisor retries after the storage probe`, mission: store.get("missions", mission.id) }; }
  if (store.degraded || !engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: store.degraded ? "storage_wait" : "claim_lost", detail: "claim/storage not durable before the model call — no model call made", mission: store.get("missions", mission.id) };
  const beat = setInterval(() => { renewOwnLease(engine, mission.id, fence); }, 60000); // coalesced save persists; no whole-doc flush per beat
  try {
    if (selected.engine === "antigravity") {
      let interaction;
      try { interaction = await createAntigravityInteraction({ apiKey: key, agent: model, pack, fetchImpl }); }
      catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "Antigravity", env, deadline, sleepImpl, random, now }); }
      if (!interaction?.id) {
        engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id });
        engine.blockMission(mission.id, `Antigravity interaction create returned no id — raw reply start: ${rawReplySnippet(JSON.stringify(interaction || {}), key)}`, fence);
        return { ok: false, reason: "invalid_evidence" };
      }
      // Lease lost while creating: the new owner may already have its
      // own interaction stored — writing ours over it would orphan
      // theirs and steal the mission back. Log the paid id for manual
      // recovery and go inert instead of overwriting.
      if (!engine.leaseFenceOk(mission.id, fence)) {
        store.log("mission.antigravityOrphaned", { missionId: mission.id, interactionId: interaction.id,
          environmentId: interaction.environment_id || interaction.environmentId || null, workerId });
        return { ok: false, reason: "claim_lost", interactionId: interaction.id,
          detail: "lease lost while creating the Antigravity interaction — paid interaction id logged (mission.antigravityOrphaned), new owner's state untouched",
          mission: store.get("missions", mission.id) };
      }
      // Store ids IMMEDIATELY: any later crash/resume polls this same
      // interaction instead of creating (and paying for) a second one.
      // Creator model is persisted so completion is attributed to the
      // model that actually ran, not whatever resolves at poll time.
      store.update("missions", mission.id, { antigravity: {
        interactionId: interaction.id, environmentId: interaction.environment_id || interaction.environmentId || null,
        status: interactionState(interaction), ...summarizeSteps(interaction.steps), polls: 0,
        modelId: selected.modelId, model,
        startedAt: new Date().toISOString(), lastProgressAt: new Date().toISOString(),
        filesDownload: "documented variants tried in order; unverified live (root path 404 live 2026-12-26)" } });
      const cp = engine.checkpoint(mission.id, "antigravity-running", { interactionId: interaction.id, environmentId: interaction.environment_id || null }, fence);
      engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id }); // the one request is made; polling is free
      if (!cp) return { ok: false, reason: "claim_lost", interactionId: interaction.id,
        detail: "lease lost after storing the Antigravity interaction — the stored id is polled by the new owner, paid work not abandoned",
        mission: store.get("missions", mission.id) };
      // Flush the interaction id durably BEFORE polling (audit P1): a
      // crash that loses it would resume by creating (and paying for) a
      // second interaction. Best-effort only here — the id is already
      // spent and held in memory, so a flush failure must not abandon
      // the live interaction; polling it to completion is safer.
      try { await store.flush(); } catch (e) { store.log("mission.antigravityIdFlushFailed", { missionId: mission.id, detail: redactSecrets(e.message).slice(0, 200) }); }
      return await pollAntigravityMission(engine, mission.id, { workerId, leaseToken: fence.token, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, firstInteraction: interaction });
    }
    let text;
    try { text = await callGemini({ apiKey: key, model, pack, fetchImpl, timeoutMs: primaryTimeoutMs({ deadline, serverless }), onThought: liveThinkingWriter(engine, mission.id, model) }); }
    catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "model", env, deadline, sleepImpl, random, now }); }
    let evidence = parseEvidence(text);
    if (!evidence && extractHtmlBody(text)) // real body, broken wrapper: salvage, don't burn a repair round
      evidence = { status: "done", summary: "Model returned a complete HTML file outside valid evidence JSON; body salvaged verbatim.", artifacts: [{ name: "index.html", content: extractHtmlBody(text), summary: "salvaged HTML body" }], evidence: ["complete HTML document extracted from raw reply"], risks: ["evidence wrapper was invalid JSON; QA must check the salvaged body"], next: "none", skills_applied: [], salvagedWrapper: true };
    if (!evidence) { engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id }); engine.blockMission(mission.id, `model reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`, fence); return { ok: false, reason: "invalid_evidence" }; }
    evidence.model = model; evidence.modelId = selected.modelId;
    return finishEvidence(engine, mission, { workerId, leaseToken: fence.token, requestNumber: reserve.requestNumber, pack, evidence, rawText: text, key, mock });
  } finally { clearInterval(beat); }
}

// Chain exhausted on a page mission: deliver the deterministic WAIS
// template page (preview/publish work) instead of a dead block.
// Non-page work still blocks honestly. Phase0: 5/5 blocked, no page.
function templateOrBlock(engine, mission, { workerId, pack, key, error, what, tried = [], now = Date.now, random = Math.random }) {
  const fresh = engine.store.get("missions", mission.id) || mission;
  if (isPageMission(fresh) && classifyProviderError(error)) {
    const evidence = templateFallbackEvidence(fresh, {
      cause: `${what} ${classifyProviderError(error).kind}`, modelsTried: tried });
    const r = finishEvidence(engine, fresh, { workerId, leaseToken: mission.lease?.token || null,
      requestNumber: fresh.requestCount || null, pack, evidence, rawText: null, key, mock: false });
    return { ...r, templateFallback: true };
  }
  return blockModelError(engine, mission, error, what, { now, random });
}

async function maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error, what, env = process.env, deadline = Date.now() + 55000, sleepImpl = sleep, random = Math.random, now = Date.now, attemptsThisRun = 1, tried = null }) {
  tried = tried || [selected.modelId];
  const store = engine.store;
  const fence = { workerId, token: mission.lease?.token || null }; // snapshot token, never the store's current owner token
  // Lease taken over during the failed call: go inert. Blocking,
  // template-finishing or reserving fallback quota now would act on
  // the new owner's run. An expired-but-still-ours lease is renewed.
  if (!engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost during the provider call — stale runner did not block, finish or spend on this mission", mission: store.get("missions", mission.id) };
  renewOwnLease(engine, mission.id, fence);
  const kind = isAutoRecoverableError(error);
  const fresh = store.get("missions", mission.id);
  // Provider failures use the bounded ladder to PROVIDER_RETRY_CAP, even
  // at attempt/request 3. Each fallback is a different model and still
  // passes reserveQuota/model-RPD/cost caps; no unbounded retry.
  if (!kind || (fresh.requestCount || 0) >= PROVIDER_RETRY_CAP
      || ((fresh.requestCount || 0) >= 2 && !["429", "429-short", "429-perday", "input-limit", "503", "timeout", "timed out"].includes(kind))) // 503/timeout rotate through the bounded ladder too (Security 503 froze chai)
    return templateOrBlock(engine, mission, { workerId, pack, key, error, what, tried, now, random });
  if (deadline - Date.now() < 15000) return templateOrBlock(engine, mission, { workerId, pack, key, error, what, tried, now, random }); // no time for another model: page now, not a block
  const fbFirst = autoRecoveryFallback(selected, env);
  const fallback = (fbFirst && !tried.includes(fbFirst.modelId) && engine.quotaRoomFor(fbFirst)) ? fbFirst
    : rotationCandidates(selected, env).find((c) => !tried.includes(c.modelId) && engine.quotaRoomFor(c))
    || (fbFirst && !tried.includes(fbFirst.modelId) ? fbFirst : null);
  if (!fallback) return templateOrBlock(engine, mission, { workerId, pack, key, error, what, tried, now, random });
  // Delayed fallback (Google: exponential backoff + jitter, transient
  // only): on 503 sleep 2-5s+jitter before the fallback call when the
  // deadline still leaves >=15s; 429-short sleeps its retryDelay (capped
  // to the window). Injectable sleep — tests never really wait. The
  // 1+1(+provider ladder) request ledger is unchanged: this is timing,
  // not an extra request.
  const pf = classifyProviderError(error);
  let delayMs = 0;
  if (kind === "503") delayMs = switchDelayMs(random); // different model: switch fast
  else if (kind === "429-short") delayMs = Math.min(Math.max((pf?.retryDelaySec || 2) * 1000, 1000), 10000);
  else if (kind === "429") delayMs = Math.min(Math.max((pf?.retryDelaySec || 5) * 1000, 1000), 10000);
  const cappedDelay = Math.min(delayMs, Math.max(0, deadline - Date.now() - 15000));
  if (cappedDelay >= 500) await sleepImpl(cappedDelay); // sleep only if >=15s remains after it
  // The backoff sleep above is a takeover window: re-fence before any
  // unfenced write (providerRecovery) or quota reservation below.
  if (!engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost during provider backoff — no fallback call made", mission: store.get("missions", mission.id) };
  renewOwnLease(engine, mission.id, fence);
  recordProviderOutcome(store, selected.modelId, false, now()); // breaker sees primary failure even when fallback rescues
  engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: fresh.requestCount || null }); // the failed request is spent, honestly
  if (kind === "input-limit") pack = compactPack(pack);
  const nextRequest = (fresh.requestCount || 0) + 1;
  if (nextRequest > 2) store.update("missions", mission.id, { providerRecovery: {
    approvedAt: new Date(now()).toISOString(), usedAt: new Date(now()).toISOString(),
    approvedForRequest: nextRequest, providerRetryCount: (fresh.providerRetryCount || 0) + 1,
    rotationFrom: selected.modelId, fromRequestCount: fresh.requestCount || 0,
    cause: kind, modelId: fallback.modelId, automatic: true },
    providerRetryCount: (fresh.providerRetryCount || 0) + 1 });
  const reason = `auto-recovery: ${selected.modelId} ${kind}`;
  const reserve = engine.reserveQuota(fresh, { reason, lane: fallback.lane, modelId: fallback.modelId, model: fallback.apiModel, modelRpd: fallback.rpd });
  if (!reserve.ok) {
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery to ${fallback.name} not possible: ${reserve.reason}`,
      { providerFailure: classifyProviderError(error), now: now(), random, ...fence });
    return { ok: false, reason: "quota_cap", detail: reserve.reason, autoRecovery: { from: selected.modelId, to: fallback.modelId, blocked: reserve.reason } };
  }
  const confirmedFallbackQuota = await engine.confirmQuota(fresh, reserve.entry.id);
  if (!confirmedFallbackQuota) { engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery quota arbitration lost, no fallback call made`, { providerFailure: classifyProviderError(error), now: now(), random, ...fence }); return { ok: false, reason: "quota_cap", detail: "quota arbitration lost" }; }
  if (!engine.recordRequest(mission.id, { mock: false, model: fallback.apiModel, modelId: fallback.modelId, lane: fallback.lane, reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, ...fence })
      || !engine.dispatchQuota(mission, { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id }))
    return { ok: false, reason: "claim_lost", detail: "lease lost before the fallback call — no fallback call made" };
  const autoRecovery = { fromModelId: selected.modelId, fromModel: selected.apiModel, toModelId: fallback.modelId, toModel: fallback.apiModel, cause: kind, reason, at: new Date().toISOString() };
  store.update("missions", mission.id, { autoRecovery, resolvedModelId: fallback.modelId, modelSource: "auto-recovery" });
  store.log("mission.autoRecovery", { missionId: mission.id, ...autoRecovery });
  if (!engine.checkpoint(mission.id, "auto-recovery", autoRecovery, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost before the fallback call — no fallback call made" };
  // Flush-before-spend, same rule as the primary call: fallback request
  // record + dispatched quota durable before the provider call.
  try { await store.flush(); }
  catch (e) { return { ok: false, reason: "storage_wait", detail: `storage flush failed before the fallback call (${redactSecrets(e.message)}) — no fallback call made; supervisor retries after the storage probe`, mission: store.get("missions", mission.id), autoRecovery }; }
  if (store.degraded || !engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: store.degraded ? "storage_wait" : "claim_lost", detail: "claim/storage not durable before the fallback call — no fallback call made", mission: store.get("missions", mission.id), autoRecovery };
  let text;
  try { text = await callGemini({ apiKey: key, model: fallback.apiModel, pack, fetchImpl, timeoutMs: fallbackTimeoutMs({ deadline }), onThought: liveThinkingWriter(engine, mission.id, fallback.apiModel) }); }
  catch (e2) {
    const kind2 = isAutoRecoverableError(e2);
    const fresh2 = store.get("missions", mission.id);
    // Chain: 503/timeout switches to the NEXT model in the same window
    // (max 3 models/run, tried excluded, cap + deadline bounded) —
    // Phase0 blocked after one fallback while 6 models sat unused.
    if (kind2 && chainEligible({ kind: kind2, attemptsThisRun: attemptsThisRun + 1,
          requestCount: fresh2.requestCount || 0, cap: PROVIDER_RETRY_CAP })
        && deadline - Date.now() > 20000) {
      return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl,
        selected: fallback, error: e2, what, env, deadline, sleepImpl, random, now,
        attemptsThisRun: attemptsThisRun + 1, tried: [...tried, fallback.modelId] });
    }
    if (classifyProviderError(e2)) recordProviderOutcome(store, fallback.modelId, false, now()); // breaker sees fallback failure
    engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id });
    const detail2 = e2.name === "TimeoutError" || e2.name === "AbortError" ? "fallback request timed out" : e2.message;
    if (isPageMission(fresh2) && classifyProviderError(e2)) {
      const r = templateOrBlock(engine, mission, { workerId, pack, key, error: e2, what,
        tried: [...tried, fallback.modelId], now, random });
      return { ...r, autoRecovery };
    }
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery on ${fallback.name} also failed: ${detail2} (${fresh2.requestCount || 2} requests spent on provider failure — provider-recovery requeue rotates to the next model; bounded ladder cap ${PROVIDER_RETRY_CAP})`,
      { providerFailure: classifyProviderError(e2), now: now(), random, ...fence });
    return { ok: false, reason: "model_error", detail: detail2, autoRecovery };
  }
  const evidence = parseEvidence(text);
  if (!evidence) { engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: reserve.requestNumber, entryId: reserve.entry.id }); engine.blockMission(mission.id, `auto-recovery reply (${fallback.name}) was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`, fence); return { ok: false, reason: "invalid_evidence", autoRecovery }; }
  evidence.model = fallback.apiModel; evidence.modelId = fallback.modelId; evidence.autoRecovery = autoRecovery;
  const r = finishEvidence(engine, mission, { workerId, leaseToken: fence.token, requestNumber: reserve.requestNumber, pack, evidence, rawText: text, key, mock: false });
  return { ...r, autoRecovery };
}

export async function runNext(engine, opts = {}) {
  // Run-by-mission: claim THAT specific queued mission (lease/quota rules
  // unchanged). Not queued -> 409; unknown -> 404. Composer/UI uses this so
  // "run this task" never runs whatever happens to be next in the queue.
  if (opts.missionId) {
    const existing = engine.store.get("missions", opts.missionId);
    if (!existing) { const e = new Error("mission not found"); e.statusCode = 404; throw e; }
    if (opts.factory && existing.factory !== opts.factory) { const e = new Error(`mission belongs to ${existing.factory}, not ${opts.factory}`); e.statusCode = 409; throw e; }
    if (opts.projectId && existing.projectId !== opts.projectId) { const e = new Error("mission belongs to another project"); e.statusCode = 409; throw e; }
    if (isPlanningMission(existing)) { const e = new Error("mission is still being planned — plan/replan first, never run unplanned"); e.statusCode = 409; e.code = "planning_incomplete"; throw e; }
    // Lease-expired running mission is reclaimable (killed runner): claim
    // fences the old attempt; Antigravity resume polls, no new request.
    if (existing.status !== "queued" && !isLeaseExpired(existing)) { const e = new Error(`mission is ${existing.status}, not queued — run-by-mission only claims queued or lease-expired running missions`); e.statusCode = 409; e.code = existing.status === "running" ? "already_running" : "mission_not_queued"; throw e; }
    const claimed = engine.claimMission(opts.missionId, opts.workerId || uniqueWorkerId());
    if (!claimed) { const e = new Error("mission could not be claimed (lease held, already running, or code sole-writer rule)"); e.statusCode = 409; e.code = "claim_conflict"; throw e; }
    return runMission(engine, claimed, opts);
  }
  const mission = engine.claimNext(opts.workerId || uniqueWorkerId(), { factory: opts.factory || null, projectId: opts.projectId || null });
  if (!mission) return { ok: false, reason: "queue_empty" };
  return runMission(engine, mission, opts);
}
