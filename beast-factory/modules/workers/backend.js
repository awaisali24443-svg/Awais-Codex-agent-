// M6a Workers / execution providers (Gemini + mission runner)
import { resolveModel, autoRecoveryFallback, rotationCandidates } from "../models/backend.js";
import { resolveApiKey } from "../auth-vault/backend.js";
import { buildContextPack, validateEvidence, parseEvidence, rawReplySnippet, buildPrompt, registerEvidenceArtifacts, salvageArtifactBodies, normalizeEvidence, EVIDENCE_SCHEMA, extractHtmlBody } from "../evidence/backend.js";
import { uniqueWorkerId, isProductionEnv, PROVIDER_RETRY_CAP, isPlanningMission, isLeaseExpired, recoveryEligible } from "../missions/backend.js";
import { createAntigravityInteraction, pollAntigravityInteraction, summarizeSteps, interactionOutputText, interactionState, ANTIGRAVITY_AGENT_ID } from "../antigravity/backend.js";
export { encryptSecret, decryptSecret, resolveApiKey } from "../auth-vault/backend.js";
import { redactSecrets } from "../security/backend.js";
import { streamGemini } from "../thinking/backend.js";
import { createServiceRequest } from "../team-bus/backend.js";
import { circuitState, recordProviderOutcome, appendMissionEvent } from "../reliability/backend.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { buildPrompt, UPSTREAM_DEPENDENCIES, buildUpstreamArtifacts, formatUpstreamContext, buildContextPack, validateEvidence, parseEvidence, rawReplySnippet } from "../evidence/backend.js";
export { ANTIGRAVITY_AGENT_ID, summarizeSteps, interactionOutputText, interactionState, createAntigravityInteraction, pollAntigravityInteraction, ANTIGRAVITY_FILES_VARIANTS, downloadAntigravityFiles } from "../antigravity/backend.js";
// ---- model call ------------------------------------------------------------
export async function callGemini({ apiKey, model, pack, fetchImpl = fetch, timeoutMs = 45000, onThought = null }) {
  const prompt = buildPrompt(pack);
  // Streaming + HIGH thinking for Helium/Hydrogen (owner order: never
  // lower thinking; show thought summaries live instead). Idle timeout
  // resets per chunk inside streamGemini.
  const { text, usage } = await streamGemini({ apiKey, model, prompt, fetchImpl,
    timeoutMs: Math.max(1000, Math.min(120000, timeoutMs)), onThought,
    generationConfig: { responseMimeType: "application/json" } }); // no responseSchema: catalogue support varies, a 400 burns the one request
  if (usage) callGemini.lastUsage = { promptTokens: usage.promptTokenCount || null, outputTokens: usage.candidatesTokenCount || null, totalTokens: usage.totalTokenCount || null };
  return text;
}


// Persist thought summaries on the mission (throttled flush) so the
// card timeline shows live thinking via the normal state poll.
export function liveThinkingWriter(engine, missionId, model) {
  let last = 0;
  return (thought) => {
    const now = Date.now();
    if (now - last < 1200) return; // UI polls 2s; faster writes only burn DB quota
    last = now;
    try {
      const lt = { model, text: String(thought).slice(-4000), at: new Date().toISOString(), live: true, seq: (globalThis.__thinkSeq=(globalThis.__thinkSeq||0)+1) };
      engine.store.update("missions", missionId, { liveThinking: lt });
      const m = engine.store.get("missions", missionId);
      if (m?.rootMissionId && m.rootMissionId !== missionId)
        engine.store.update("missions", m.rootMissionId, { liveThinking: { ...lt, fromFactory: m.factory } });
      // NO flush: flush forces a whole-document Neon UPDATE per tick
      // (~2.5/s at 400ms — quota burn). Coalesced save (800ms) carries it.
    } catch {}
  };
}
export const ANTIGRAVITY_INPUT_CHAR_CAP = 48000;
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
export function compactPack(pack, capChars = 24000) {
  const clip = (v, n) => String(v || "").slice(0, n);
  const compact = { skills: [], loadedSkills: [], rules: [], ...pack,
    objective: clip(pack.objective, 4000), context: clip(pack.context, 6000),
    checkTarget: clip(pack.checkTarget, 6000), planText: clip(pack.planText, 5000),
    upstreamContext: "", teamContext: "", upstreamArtifacts: [], teamResponses: [],
    skillsGuidance: clip(pack.skillsGuidance, 3000),
    outputContract: clip(pack.outputContract, 2500), compactedForInputLimit: true };
  // Deterministic shrink until the rendered prompt fits; never truncate
  // the objective first (it is the task), shrink context/check/plan.
  const promptLength = () => { try { return buildPrompt(compact).length; }
    catch { return [compact.objective, compact.context, compact.checkTarget, compact.planText, compact.skillsGuidance, compact.outputContract].join("").length; } };
  for (const field of ["context", "checkTarget", "planText", "skillsGuidance"]) {
    while (promptLength() > capChars && compact[field].length > 500)
      compact[field] = compact[field].slice(0, Math.floor(compact[field].length / 2));
  }
  return compact;
}
export function mockEvidence(mission, skills = []) { // tests/demo ONLY, always labelled
  return {
    status: "done", mock: true,
    skills_applied: skills.map((s) => ({ skill: s.name, how: `[MOCK] applied ${s.name} (${s.purpose}) to structure this simulated output.` })),
    summary: `[MOCK] ${mission.factory} completed "${mission.title}" in mock mode — no model was called.`,
    artifacts: /\b(landing page|website|web ?app|html|page|app)\b/i.test(`${mission.title} ${mission.objective}`)
      ? [{ name: "index.html", summary: "[MOCK] landing page body",
          content: `<!doctype html><html><head><title>${mission.title}</title></head><body><h1>${mission.title}</h1><p>[MOCK] ${mission.objective}</p>${"<p>Mock section — no model was called.</p>".repeat(24)}</body></html>` }]
      : [`mock-artifact:${mission.factory}/${mission.id.slice(0, 8)}`],
    evidence: [`mock run for mission ${mission.id}`, `objective addressed: ${mission.objective.slice(0, 120)}`],
    risks: ["Mock output: not real work. Configure GEMINI_API_KEY for live missions."],
    next: "none",
  };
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
    if (mission.status === "running") { try { engine.transition(mission, "queued", { lease: null }); } catch {} }
    return { ok: false, reason: "planning_incomplete", detail: "mission has no plan yet (planning) — plan/replan first, no model call made" };
  }
  const store = engine.store;
  // BEAST_MOCK is refused in production (fail closed): mock evidence must
  // never be produced on the live deployment, whatever the env says.
  const mock = env.BEAST_MOCK === "1" && !isProductionEnv(env);
  const { key } = resolveApiKey(store, env);
  if (!mock && !key) {
    engine.blockMission(mission.id, env.BEAST_MOCK === "1" && isProductionEnv(env)
      ? "key not configured: BEAST_MOCK is refused in production and GEMINI_API_KEY is not set on the server"
      : "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)");
    return { ok: false, reason: "key_not_configured" };
  }
  // BF-01: cross-instance claim gate before spending anything.
  const confirmed = await engine.confirmClaim(mission.id, mission.lease?.token);
  if (!confirmed && store.degraded) {
    const cur = store.get("missions", mission.id);
    if (cur?.status === "running") { try { engine.transition(cur, "queued", { lease: null }); } catch {} }
    return { ok: false, reason: "storage_wait", detail: "Postgres is temporarily unavailable — claim was not durable, so no model call was made; server supervisor retries after the storage probe", mission: store.get("missions", mission.id) };
  }
  if (!confirmed) return { ok: false, reason: "claim_lost", detail: "another instance won this mission claim — no model call made" };
  mission = confirmed;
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
  // Antigravity resume: an interaction already exists for this attempt.
  // Poll it — NO new quota reservation, NO new request record, NO second
  // interaction. This is how a minutes-long sandbox build survives the
  // 60s serverless window.
  if (!mock && selected.engine === "antigravity" && mission.antigravity?.interactionId) {
    return pollAntigravityMission(engine, mission.id, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, internal: true });
  }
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
  const reserve = engine.reserveQuota(mission, { reason: mission.workerRepair?.approvedAt && mission.workerRepair.approvedForRequest === (mission.requestCount || 0) + 1
      ? `worker-blocked repair round ${mission.workerRepair.round}/${mission.workerRepair.cap}: corrected context after worker-reported block`
      : mission.providerRecovery?.approvedAt && (mission.requestCount || 0) >= 2
      ? (approvedFor >= 4 ? `provider-retry-${mission.providerRetryCount || approvedFor - 2}: bounded ladder after provider failure (cap ${PROVIDER_RETRY_CAP})`
        : "provider-recovery: manual requeue after provider failure (rotated model)")
      : isRepair ? `repair round: ${mission.blockedReason || "verification failed"}` : "mission", lane: selected.lane, modelId: selected.modelId, model: selected.apiModel, modelRpd: selected.rpd });
  if (!reserve.ok) { engine.blockMission(mission.id, reserve.reason); return { ok: false, reason: "quota_cap", detail: reserve.reason }; }
  const confirmedQuota = await engine.confirmQuota(mission, reserve.entry.id);
  if (!confirmedQuota) { engine.blockMission(mission.id, "quota arbitration lost: a concurrent instance took the last quota unit — no model call made"); return { ok: false, reason: "quota_cap", detail: "quota arbitration lost" }; }
  reserve.entry = confirmedQuota;
  // Snapshot the resolved model only AFTER quota is reserved, so a
  // quota-blocked mission is not pinned to a model it never ran on.
  if (!mission.resolvedModelId)
    mission = store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: selected.source });
  store.update("missions", mission.id, { injectedSkills: pack.skills.map((x) => x.name), loadedSkills: (pack.loadedSkills || []).map((x) => x.id) });
  if (pack.loadedSkills?.length) appendMissionEvent(store, mission.id, "skills_loaded", { skills: pack.loadedSkills.map((x) => x.id) });
  engine.checkpoint(mission.id, "context-packed", { lane: selected.lane, mock, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, modelId: selected.modelId, model: selected.apiModel, modelSource: selected.source });
  if (simulateCrashAfterCheckpoint) throw new Error("simulated crash after checkpoint");
  if (mock) {
    engine.recordRequest(mission.id, { mock: true, model: selected.apiModel, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber });
    if (selected.engine === "antigravity")
      store.update("missions", mission.id, { antigravity: { interactionId: `mock-interaction-${mission.id.slice(0, 8)}`, environmentId: `mock-env-${mission.id.slice(0, 8)}`, status: "completed", stepsCount: 0, stepTypes: {}, polls: 0, mock: true, filesDownload: "mock: no sandbox files" } });
    const evidence = mockEvidence(mission, pack.skills); evidence.model = selected.apiModel; evidence.modelId = selected.modelId;
    return finishEvidence(engine, mission, { workerId, pack, evidence, rawText: null, key, mock });
  }
  const model = selected.apiModel; // the ONE request uses the selected model/agent
  // Exactly ONE model request for the complete task. Recorded before the
  // call so even a failed call is counted honestly; no follow-up calls.
  engine.recordRequest(mission.id, { mock: false, model, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber });
  engine.dispatchQuota(mission); // reserved -> dispatched before the call goes out
  const beat = setInterval(() => { try { engine.heartbeat(mission.id, workerId); } catch {} }, 20000); // coalesced save persists; no whole-doc flush per beat
  try {
    if (selected.engine === "antigravity") {
      let interaction;
      try { interaction = await createAntigravityInteraction({ apiKey: key, agent: model, pack, fetchImpl }); }
      catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "Antigravity", env, deadline, sleepImpl, random, now }); }
      if (!interaction?.id) {
        engine.spendQuota(mission);
        engine.blockMission(mission.id, `Antigravity interaction create returned no id — raw reply start: ${rawReplySnippet(JSON.stringify(interaction || {}), key)}`);
        return { ok: false, reason: "invalid_evidence" };
      }
      // Store ids IMMEDIATELY: any later crash/resume polls this same
      // interaction instead of creating (and paying for) a second one.
      store.update("missions", mission.id, { antigravity: {
        interactionId: interaction.id, environmentId: interaction.environment_id || interaction.environmentId || null,
        status: interactionState(interaction), ...summarizeSteps(interaction.steps), polls: 0,
        startedAt: new Date().toISOString(), lastProgressAt: new Date().toISOString(),
        filesDownload: "documented variants tried in order; unverified live (root path 404 live 2026-12-26)" } });
      engine.checkpoint(mission.id, "antigravity-running", { interactionId: interaction.id, environmentId: interaction.environment_id || null });
      engine.spendQuota(mission); // the one request is made; polling is free
      return await pollAntigravityMission(engine, mission.id, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, firstInteraction: interaction });
    }
    let text;
    try { text = await callGemini({ apiKey: key, model, pack, fetchImpl, timeoutMs: Math.max(5000, Math.min(serverless ? 45000 : 120000, deadline - Date.now() - 8000)), onThought: liveThinkingWriter(engine, mission.id, model) }); }
    catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "model", env, deadline, sleepImpl, random, now }); }
    let evidence = parseEvidence(text);
    if (!evidence && extractHtmlBody(text)) // real body, broken wrapper: salvage, don't burn a repair round
      evidence = { status: "done", summary: "Model returned a complete HTML file outside valid evidence JSON; body salvaged verbatim.", artifacts: [{ name: "index.html", content: extractHtmlBody(text), summary: "salvaged HTML body" }], evidence: ["complete HTML document extracted from raw reply"], risks: ["evidence wrapper was invalid JSON; QA must check the salvaged body"], next: "none", skills_applied: [], salvagedWrapper: true };
    if (!evidence) { engine.spendQuota(mission); engine.blockMission(mission.id, `model reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence" }; }
    evidence.model = model; evidence.modelId = selected.modelId;
    return finishEvidence(engine, mission, { workerId, pack, evidence, rawText: text, key, mock });
  } finally { clearInterval(beat); }
}

// ---- Fix #3: 503 auto-recovery (2026-12-26) --------------------------------
// A 503 / high-demand / timeout BEFORE any output retries ONCE on the
// fallback model, recorded as the mission's repair request (requestCount
// 2, both requests in the ledger, reason "auto-recovery: <model> 503").
// Never for auth/quota/validation errors, never a third request: if the
// fallback also fails, or its per-model RPD is exhausted, the mission
// blocks honestly with both errors. Client-pipeline missions run through
// this same path, so they get the same recovery.
// Structured provider-failure classification — the ONLY source of the
// mission.providerFailure flag. 429 PerDay never retries; 429 with a short
// retryDelay (<=60s) is "429-short" (ladder-eligible, delayed fallback when
// <=10s fits the window); other 429s are first-recovery only.
export function classifyProviderError(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return { kind: "timeout" };
  const msg = String(e?.message || "");
  const status = e?.status || Number(msg.match(/Gemini API (\d{3})\b/)?.[1]) || null;
  const retryDelaySec = e?.retryDelaySec ?? (msg.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/i)?.[1] ? Number(msg.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/i)[1]) : null);
  const perDay = Boolean(e?.perDayQuota) || /PerDay|per[- ]day/i.test(msg) || /PerDay/i.test(e?.quotaId || "");
  if (/input.*(token|limit|too large|exceed)|token count.*exceed|prompt.*too long|context length/i.test(msg))
    return { kind: "input-limit", retryDelaySec, quotaId: e?.quotaId || null };
  if (status === 503 || /high demand/i.test(msg) || /\bUNAVAILABLE\b/.test(msg)) return { kind: "503", retryDelaySec };
  if (status === 429) {
    if (perDay) return { kind: "429-perday", retryDelaySec, quotaId: e?.quotaId || null }; // never retry SAME model; fallback model may still have quota
    if (retryDelaySec != null && retryDelaySec <= 60) return { kind: "429-short", retryDelaySec, quotaId: e?.quotaId || null };
    return { kind: "429", retryDelaySec, quotaId: e?.quotaId || null };
  }
  if (/timed out|timeout/i.test(msg) && /request|Gemini|Antigravity/i.test(msg)) return { kind: "timeout" };
  return null;
}
export function isAutoRecoverableError(e) {
  const pf = classifyProviderError(e);
  if (!pf) return null;
  if (pf.kind === "timeout") return "timed out";
  if (pf.kind === "503") return "503";
  if (pf.kind === "429-short" && pf.retryDelaySec <= 10) return "429-short";
  if (["429", "429-perday", "input-limit"].includes(pf.kind)) return pf.kind;
  return null;
}
async function maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error, what, env = process.env, deadline = Date.now() + 55000, sleepImpl = sleep, random = Math.random, now = Date.now }) {
  const store = engine.store;
  const kind = isAutoRecoverableError(error);
  const fresh = store.get("missions", mission.id);
  // Provider failures use the bounded ladder to PROVIDER_RETRY_CAP, even
  // at attempt/request 3. Each fallback is a different model and still
  // passes reserveQuota/model-RPD/cost caps; no unbounded retry.
  if (!kind || (fresh.requestCount || 0) >= PROVIDER_RETRY_CAP
      || ((fresh.requestCount || 0) >= 2 && !["429", "429-short", "429-perday", "input-limit", "503", "timeout"].includes(kind))) // 503/timeout rotate through the bounded ladder too (Security 503 froze chai)
    return blockModelError(engine, mission, error, what, { now, random });
  if (deadline - Date.now() < 15000) return blockModelError(engine, mission, error, what, { now, random }); // visible blocked+backoff; auto-recovery eligibility remains
  const fbFirst = autoRecoveryFallback(selected, env);
  const fallback = (fbFirst && engine.quotaRoomFor(fbFirst)) ? fbFirst
    : rotationCandidates(selected, env).find((c) => engine.quotaRoomFor(c)) || fbFirst;
  if (!fallback) return blockModelError(engine, mission, error, what, { now, random });
  // Delayed fallback (Google: exponential backoff + jitter, transient
  // only): on 503 sleep 2-5s+jitter before the fallback call when the
  // deadline still leaves >=15s; 429-short sleeps its retryDelay (capped
  // to the window). Injectable sleep — tests never really wait. The
  // 1+1(+provider ladder) request ledger is unchanged: this is timing,
  // not an extra request.
  const pf = classifyProviderError(error);
  let delayMs = 0;
  if (kind === "503") delayMs = 2000 + Math.floor(random() * 3000);
  else if (kind === "429-short") delayMs = Math.min(Math.max((pf?.retryDelaySec || 2) * 1000, 1000), 10000);
  else if (kind === "429") delayMs = Math.min(Math.max((pf?.retryDelaySec || 5) * 1000, 1000), 10000);
  const cappedDelay = Math.min(delayMs, Math.max(0, deadline - Date.now() - 15000));
  if (cappedDelay >= 500) await sleepImpl(cappedDelay); // sleep only if >=15s remains after it
  recordProviderOutcome(store, selected.modelId, false, now()); // breaker sees primary failure even when fallback rescues
  engine.spendQuota(mission); // the failed request is spent, honestly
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
      { providerFailure: classifyProviderError(error), now: now(), random });
    return { ok: false, reason: "quota_cap", detail: reserve.reason, autoRecovery: { from: selected.modelId, to: fallback.modelId, blocked: reserve.reason } };
  }
  const confirmedFallbackQuota = await engine.confirmQuota(fresh, reserve.entry.id);
  if (!confirmedFallbackQuota) { engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery quota arbitration lost, no fallback call made`, { providerFailure: classifyProviderError(error), now: now(), random }); return { ok: false, reason: "quota_cap", detail: "quota arbitration lost" }; }
  engine.recordRequest(mission.id, { mock: false, model: fallback.apiModel, modelId: fallback.modelId, lane: fallback.lane, reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber });
  engine.dispatchQuota(mission);
  const autoRecovery = { fromModelId: selected.modelId, fromModel: selected.apiModel, toModelId: fallback.modelId, toModel: fallback.apiModel, cause: kind, reason, at: new Date().toISOString() };
  store.update("missions", mission.id, { autoRecovery, resolvedModelId: fallback.modelId, modelSource: "auto-recovery" });
  store.log("mission.autoRecovery", { missionId: mission.id, ...autoRecovery });
  engine.checkpoint(mission.id, "auto-recovery", autoRecovery);
  let text;
  try { text = await callGemini({ apiKey: key, model: fallback.apiModel, pack, fetchImpl, timeoutMs: deadline - Date.now() - 5000, onThought: liveThinkingWriter(engine, mission.id, fallback.apiModel) }); }
  catch (e2) {
    if (classifyProviderError(e2)) recordProviderOutcome(store, fallback.modelId, false, now()); // breaker sees fallback failure
    engine.spendQuota(mission);
    const detail2 = e2.name === "TimeoutError" || e2.name === "AbortError" ? "fallback request timed out" : e2.message;
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery on ${fallback.name} also failed: ${detail2} (2 requests spent on provider failure — provider-recovery requeue rotates to the next model; bounded ladder cap ${PROVIDER_RETRY_CAP})`,
      { providerFailure: classifyProviderError(e2), now: now(), random });
    return { ok: false, reason: "model_error", detail: detail2, autoRecovery };
  }
  const evidence = parseEvidence(text);
  if (!evidence) { engine.spendQuota(mission); engine.blockMission(mission.id, `auto-recovery reply (${fallback.name}) was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence", autoRecovery }; }
  evidence.model = fallback.apiModel; evidence.modelId = fallback.modelId; evidence.autoRecovery = autoRecovery;
  const r = finishEvidence(engine, store.get("missions", mission.id), { workerId, pack, evidence, rawText: text, key, mock: false });
  return { ...r, autoRecovery };
}

function blockModelError(engine, mission, e, what, { now = Date.now, random = Math.random } = {}) {
  const lastModelId = engine.store.get("missions", mission.id)?.requests?.at(-1)?.modelId;
  if (classifyProviderError(e)) recordProviderOutcome(engine.store, lastModelId, false, now());
  engine.spendQuota(mission);
  const detail = redactSecrets(e.name === "TimeoutError" || e.name === "AbortError" ? `${what} request timed out` : e.message);
  const pf = classifyProviderError(e);
  const quota429 = /Gemini API 429\b/.test(detail);
  const retry = e.retryDelaySec ?? detail.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/i)?.[1];
  const tierHint = quota429 && e.perDayQuota ? ` — Google daily quota (429 PerDay${e.quotaId ? `, quotaId ${e.quotaId}` : ""}); same model resets midnight Pacific (~1pm PKT), auto-recovery rotates to a different fallback model within caps`
    : quota429 ? ` — Google quota/rate limit (429)${retry ? `, retry after ~${retry}s` : ""}; auto-recovery rotates model (bounded ladder cap ${PROVIDER_RETRY_CAP})`
    : pf?.kind === "input-limit" ? " — input limit: auto-recovery compacts context and rotates model within caps"
    : pf || /Gemini API (403|404)/.test(detail)
    ? " — recovery: provider-recovery requeue on this card rotates to the next model (switching spends no quota)"
    : "";
  engine.blockMission(mission.id, `${what} request failed: ${detail}${tierHint}`,
    { providerFailure: pf, now: now(), random });
  return { ok: false, reason: "model_error", detail };
}
function finishEvidence(engine, mission, { workerId, pack, evidence, rawText, key, mock }) {
  if (!mock && evidence.modelId) recordProviderOutcome(engine.store, evidence.modelId, true);
  engine.spendQuota(mission);
  // Real body first: salvage complete HTML emitted outside content, then
  // the build gate refuses done-with-summary-only (blocked + repair).
  normalizeEvidence(evidence, pack.skills); salvageArtifactBodies(evidence, rawText);
  const v = validateEvidence(evidence, pack.skills, mission);
  if (!v.ok) {
    engine.blockMission(mission.id, `evidence validation failed: ${v.errors.join("; ")}${rawText !== null ? ` — raw reply start: ${rawReplySnippet(rawText, key)}` : ""}`);
    // Bounded autonomous Team Bus (hardening 2): this ONE explicit
    // trigger — evidence-validation failure — lets Main Office auto-file
    // a single QA regression-check request for the blocked mission.
    // Recorded (trigger + history), depth-capped + cycle-checked by
    // createServiceRequest, deduped per mission, and NOT executed:
    // spending the helper's request stays a human/Main Office action.
    // Any refusal (qa self-loop, max depth, cycle) is logged, never
    // thrown — the mission is already honestly blocked.
    let autoQaRequest = null;
    const already = engine.store.all("serviceRequests",
      (r) => r.parentMissionId === mission.id && r.trigger === "auto-evidence-validation")[0];
    if (already) autoQaRequest = { id: already.id, deduplicated: true };
    else {
      try {
        const { request } = createServiceRequest(engine, {
          missionId: mission.id, serviceId: "qa.regression-check",
          trigger: "auto-evidence-validation",
          need: `Evidence validation failed for mission "${mission.title}" (${mission.factory}): ${v.errors.join("; ").slice(0, 500)}. Fresh-context check: what is wrong with the returned evidence/output and what exact fix makes it valid?`,
        });
        autoQaRequest = { id: request.id, status: request.status };
        engine.store.log("team.autoQaRequested", { missionId: mission.id, requestId: request.id, trigger: "auto-evidence-validation" });
      } catch (e) {
        engine.store.log("team.autoQaSkipped", { missionId: mission.id, reason: redactSecrets(e.message).slice(0, 200) });
      }
    }
    return { ok: false, reason: "invalid_evidence", errors: v.errors, autoQaRequest };
  }
  if (evidence.status === "blocked") {
    // Structured worker-blocked flag + the worker's own next/risks, so UI
    // and pipeline can classify repair vs human decision without parsing
    // prose alone (2026-12-27: Deploy blocked, no control, loop toast).
    engine.blockMission(mission.id, `worker reported blocked: ${evidence.summary}`, {
      workerBlocked: { summary: String(evidence.summary || "").slice(0, 1000),
        next: String(evidence.next || "").slice(0, 1000),
        risks: (evidence.risks || []).slice(0, 10).map((r) => String(r).slice(0, 500)),
        at: new Date().toISOString() } });
    return { ok: false, reason: "model_blocked", evidence };
  }
  engine.checkpoint(mission.id, "evidence-validated", { status: evidence.status, mock });
  const artifacts = registerEvidenceArtifacts(engine.store, mission, evidence);
  const m = engine.completeToVerify(mission.id, workerId, evidence, mission.lease?.token || engine.store.get("missions", mission.id)?.lease?.token || null);
  if (artifacts.length) engine.store.log("artifact.registered", { missionId: mission.id, count: artifacts.length });
  return { ok: true, mission: m, evidence };
}
// Poll an existing Antigravity interaction until it completes, fails, or
// the poll window ends (mission stays running, resumable). Polling never
// reserves quota and never increments requestCount.
export async function pollAntigravityMission(engine, missionId, { workerId = null, env = process.env, fetchImpl = fetch, pollWindowMs = 50000, pollIntervalMs = 2500, pack = null, firstInteraction = null, internal = false } = {}) {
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
  try { return await pollAntigravityInner(engine, missionId, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, firstInteraction }); }
  finally { if (joinInFlight) engine.inFlight.delete(missionId); }
}
async function pollAntigravityInner(engine, missionId, { workerId = null, env = process.env, fetchImpl = fetch, pollWindowMs = 50000, pollIntervalMs = 5000, pack = null, firstInteraction = null } = {}) {
  const store = engine.store;
  let mission = store.get("missions", missionId);
  const pollErr = (statusCode, msg) => { const e = new Error(msg); e.statusCode = statusCode; return e; };
  if (!mission) throw pollErr(404, "mission not found");
  if (!mission.antigravity?.interactionId) throw pollErr(409, "mission has no Antigravity interaction to poll");
  if (mission.status !== "running") throw pollErr(409, `mission is ${mission.status}, not running — nothing to poll`);
  const { key } = resolveApiKey(store, env);
  if (!key) { engine.blockMission(missionId, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)"); return { ok: false, reason: "key_not_configured" }; }
  const abandonStaleSandbox = () => {
    const stale = sandboxStale(store.get("missions", missionId), Date.now(), env);
    if (!stale) return null;
    const cur = store.get("missions", missionId);
    store.update("missions", missionId, { antigravity: { ...cur.antigravity, status: "timeout",
      staleTimeout: { ...stale, at: new Date().toISOString() } } });
    const detail = `Antigravity sandbox stale timeout (${stale.reason}, polls ${stale.polls}) — interaction abandoned, provider ladder rotates to a text fallback automatically; no manual Reclaim needed`;
    engine.blockMission(missionId, detail, { providerFailure: { kind: "timeout" } });
    store.log("mission.antigravityStaleTimeout", { missionId, ...stale });
    return { ok: false, reason: "sandbox_stale_timeout", detail, mission: store.get("missions", missionId) };
  };
  // Take/refresh the lease so completeToVerify's owner check passes and no
  // second runner claims it mid-poll.
  workerId = workerId || mission.lease?.owner || uniqueWorkerId();
  // Lease only as long as this poll window (+grace): a fixed 120s lease
  // froze the card for ~2min when the serverless function was killed
  // mid-poll — UI saw a "live" child and never resumed polling.
  const leaseMs = Math.min(120000, Math.max(15000, Math.max(0, pollWindowMs) + 15000));
  mission = store.update("missions", missionId, { lease: { ...(mission.lease || {}), owner: workerId, expiresAt: Date.now() + leaseMs, heartbeatAt: Date.now() } });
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
      if (!evidence) { engine.blockMission(missionId, `Antigravity reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence" }; }
      const resolved = resolveModel(store, { factory: mission.factory, mission }, env); evidence.model = resolved.apiModel; evidence.modelId = resolved.modelId;
      return finishEvidence(engine, mission, { workerId, pack, evidence, rawText: text, key, mock: false });
    }
    if (state === "failed") {
      const detail = interaction.error?.message || interaction.error || interaction.status || "unknown";
      engine.blockMission(missionId, `Antigravity interaction failed: ${String(detail).slice(0, 300)} — recovery: requeue to retry as the repair request, or provider-recovery requeue (rotated model)`,
        { providerFailure: classifyProviderError(new Error(`Antigravity request failed: ${String(detail).slice(0, 300)}`)) });
      return { ok: false, reason: "model_error", detail: String(detail) };
    }
    const staleResult = abandonStaleSandbox();
    if (staleResult) return staleResult;
    if (Date.now() >= deadline) {
      // Still building in the sandbox. Stay running with an expired lease
      // so run-next / UI auto-poll resumes polling — no new request.
      mission = store.update("missions", missionId, { lease: { ...(mission.lease || {}), owner: workerId, expiresAt: Date.now() - 1, heartbeatAt: Date.now() },
        antigravity: { ...mission.antigravity, polls, lastPolledAt: new Date().toISOString() } });
      engine.checkpoint(missionId, "antigravity-running", { interactionId: mission.antigravity.interactionId, environmentId: mission.antigravity.environmentId, polls });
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
      try { engine.heartbeat(missionId, workerId, leaseMs); } catch {}
  }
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
