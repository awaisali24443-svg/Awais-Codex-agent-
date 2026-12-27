// M6a Workers / execution providers (Gemini + mission runner)
import { resolveModel, autoRecoveryFallback } from "../models/backend.js";
import { resolveApiKey } from "../auth-vault/backend.js";
import { buildContextPack, validateEvidence, parseEvidence, rawReplySnippet, buildPrompt, registerEvidenceArtifacts } from "../evidence/backend.js";
import { uniqueWorkerId } from "../missions/backend.js";
import { createAntigravityInteraction, pollAntigravityInteraction, summarizeSteps, interactionOutputText, interactionState, ANTIGRAVITY_AGENT_ID } from "../antigravity/backend.js";
export { encryptSecret, decryptSecret, resolveApiKey } from "../auth-vault/backend.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { buildPrompt, UPSTREAM_DEPENDENCIES, buildUpstreamArtifacts, formatUpstreamContext, buildContextPack, validateEvidence, parseEvidence, rawReplySnippet } from "../evidence/backend.js";
export { ANTIGRAVITY_AGENT_ID, summarizeSteps, interactionOutputText, interactionState, createAntigravityInteraction, pollAntigravityInteraction, ANTIGRAVITY_FILES_VARIANTS, downloadAntigravityFiles } from "../antigravity/backend.js";
// ---- model call ------------------------------------------------------------
export async function callGemini({ apiKey, model, pack, fetchImpl = fetch, timeoutMs = 40000 }) {
  const prompt = buildPrompt(pack);
  const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    // Structured JSON output (fix round 4: Study blocked live 2026-12-25 on
    // a non-JSON reply). responseMimeType only, no responseSchema: schema
    // support varies across the catalogue (Gemma / new Helium-Hydrogen), and
    // a schema rejection would burn the mission's one request. The prompt
    // contract + parseEvidence + validateEvidence carry the shape instead.
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4, responseMimeType: "application/json" } }),
    // Fail honestly inside the 60s serverless window instead of hanging
    // until the function is killed with the mission stuck in "running".
    signal: AbortSignal.timeout(Math.max(1000, Math.min(50000, timeoutMs))), // budget: first call + recovery must fit 60s window
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
}


export function mockEvidence(mission, skills = []) { // tests/demo ONLY, always labelled
  return {
    status: "done", mock: true,
    skills_applied: skills.map((s) => ({ skill: s.name, how: `[MOCK] applied ${s.name} (${s.purpose}) to structure this simulated output.` })),
    summary: `[MOCK] ${mission.factory} completed "${mission.title}" in mock mode — no model was called.`,
    artifacts: [`mock-artifact:${mission.factory}/${mission.id.slice(0, 8)}`],
    evidence: [`mock run for mission ${mission.id}`, `objective addressed: ${mission.objective.slice(0, 120)}`],
    risks: ["Mock output: not real work. Configure GEMINI_API_KEY for live missions."],
    next: "none",
  };
}

// ---- run one mission end to end -------------------------------------------
export async function runMission(engine, mission, { workerId = null, env = process.env, fetchImpl = fetch, simulateCrashAfterCheckpoint = false, pollWindowMs, pollIntervalMs } = {}) {
  workerId = workerId || mission.lease?.owner || uniqueWorkerId();
  const store = engine.store;
  if (engine.inFlight.has(mission.id)) return { ok: false, reason: "already_running", detail: "mission already running in this process — double-run refused" };
  engine.inFlight.add(mission.id);
  try { return await runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint, pollWindowMs, pollIntervalMs }); }
  finally { engine.inFlight.delete(mission.id); }
}
async function runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint, pollWindowMs = 40000, pollIntervalMs = 5000 }) {
  const deadline = Date.now() + 55000; // whole run incl. recovery < 60s serverless cap
  const store = engine.store;
  const mock = env.BEAST_MOCK === "1";
  const { key } = resolveApiKey(store, env);
  if (!mock && !key) {
    engine.blockMission(mission.id, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)");
    return { ok: false, reason: "key_not_configured" };
  }
  // BF-01: cross-instance claim gate before spending anything.
  const confirmed = await engine.confirmClaim(mission.id, mission.lease?.token);
  if (!confirmed) return { ok: false, reason: "claim_lost", detail: "another instance won this mission claim — no model call made" };
  mission = confirmed;
  const selected = resolveModel(store, { factory: mission.factory, mission }, env);
  const pack = buildContextPack(store, mission, env);
  // Antigravity resume: an interaction already exists for this attempt.
  // Poll it — NO new quota reservation, NO new request record, NO second
  // interaction. This is how a minutes-long sandbox build survives the
  // 60s serverless window.
  if (!mock && selected.engine === "antigravity" && mission.antigravity?.interactionId) {
    return pollAntigravityMission(engine, mission.id, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, internal: true });
  }
  const isRepair = (mission.requestCount || 0) >= 1;
  const reserve = engine.reserveQuota(mission, { reason: mission.providerRecovery?.approvedAt && (mission.requestCount || 0) >= 2 ? "provider-recovery: manual Flash Lite requeue after 503/timeout" : isRepair ? `repair round: ${mission.blockedReason || "verification failed"}` : "mission", lane: selected.lane, modelId: selected.modelId, model: selected.apiModel, modelRpd: selected.rpd });
  if (!reserve.ok) { engine.blockMission(mission.id, reserve.reason); return { ok: false, reason: "quota_cap", detail: reserve.reason }; }
  const confirmedQuota = await engine.confirmQuota(mission, reserve.entry.id);
  if (!confirmedQuota) { engine.blockMission(mission.id, "quota arbitration lost: a concurrent instance took the last quota unit — no model call made"); return { ok: false, reason: "quota_cap", detail: "quota arbitration lost" }; }
  reserve.entry = confirmedQuota;
  // Snapshot the resolved model only AFTER quota is reserved, so a
  // quota-blocked mission is not pinned to a model it never ran on.
  if (!mission.resolvedModelId)
    mission = store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: selected.source });
  store.update("missions", mission.id, { injectedSkills: pack.skills.map((x) => x.name) });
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
  const beat = setInterval(() => { try { engine.heartbeat(mission.id, workerId); } catch {} }, 30000);
  try {
    if (selected.engine === "antigravity") {
      let interaction;
      try { interaction = await createAntigravityInteraction({ apiKey: key, agent: model, pack, fetchImpl }); }
      catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "Antigravity", env, deadline }); }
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
        filesDownload: "documented variants tried in order; unverified live (root path 404 live 2026-12-26)" } });
      engine.checkpoint(mission.id, "antigravity-running", { interactionId: interaction.id, environmentId: interaction.environment_id || null });
      engine.spendQuota(mission); // the one request is made; polling is free
      return await pollAntigravityMission(engine, mission.id, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, firstInteraction: interaction });
    }
    let text;
    try { text = await callGemini({ apiKey: key, model, pack, fetchImpl, timeoutMs: Math.min(40000, deadline - Date.now() - 15000) }); }
    catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "model", env, deadline }); }
    const evidence = parseEvidence(text);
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
export function isAutoRecoverableError(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timed out";
  const msg = String(e?.message || "");
  if (/Gemini API 503\b/.test(msg) || /high demand/i.test(msg) || /\bUNAVAILABLE\b/.test(msg)) return "503";
  return null;
}
async function maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error, what, env = process.env, deadline = Date.now() + 55000 }) {
  const store = engine.store;
  const kind = isAutoRecoverableError(error);
  const fresh = store.get("missions", mission.id);
  // Only the FIRST request auto-recovers; a repair-round failure blocks
  // (the 2-request cap is absolute).
  if (!kind || (fresh.requestCount || 0) >= 2) return blockModelError(engine, mission, error, what);
  if (deadline - Date.now() < 15000) return blockModelError(engine, mission, error, what); // no time for fallback inside 60s: block honestly, repair stays available
  const fallback = autoRecoveryFallback(selected, env);
  if (!fallback) return blockModelError(engine, mission, error, what);
  engine.spendQuota(mission); // the failed first request is spent, honestly
  const reason = `auto-recovery: ${selected.modelId} ${kind}`;
  const reserve = engine.reserveQuota(fresh, { reason, lane: fallback.lane, modelId: fallback.modelId, model: fallback.apiModel, modelRpd: fallback.rpd });
  if (!reserve.ok) {
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery to ${fallback.name} not possible: ${reserve.reason}`);
    return { ok: false, reason: "quota_cap", detail: reserve.reason, autoRecovery: { from: selected.modelId, to: fallback.modelId, blocked: reserve.reason } };
  }
  const confirmedFallbackQuota = await engine.confirmQuota(fresh, reserve.entry.id);
  if (!confirmedFallbackQuota) { engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery quota arbitration lost, no fallback call made`); return { ok: false, reason: "quota_cap", detail: "quota arbitration lost" }; }
  engine.recordRequest(mission.id, { mock: false, model: fallback.apiModel, modelId: fallback.modelId, lane: fallback.lane, reason, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber });
  engine.dispatchQuota(mission);
  const autoRecovery = { fromModelId: selected.modelId, fromModel: selected.apiModel, toModelId: fallback.modelId, toModel: fallback.apiModel, cause: kind, reason, at: new Date().toISOString() };
  store.update("missions", mission.id, { autoRecovery, resolvedModelId: fallback.modelId, modelSource: "auto-recovery" });
  store.log("mission.autoRecovery", { missionId: mission.id, ...autoRecovery });
  engine.checkpoint(mission.id, "auto-recovery", autoRecovery);
  let text;
  try { text = await callGemini({ apiKey: key, model: fallback.apiModel, pack, fetchImpl, timeoutMs: deadline - Date.now() - 5000 }); }
  catch (e2) {
    engine.spendQuota(mission);
    const detail2 = e2.name === "TimeoutError" || e2.name === "AbortError" ? "fallback request timed out" : e2.message;
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery on ${fallback.name} also failed: ${detail2} (2 requests spent on provider failure — tap "Switch to 3.5 Flash Lite & requeue" for the one provider-recovery run)`);
    return { ok: false, reason: "model_error", detail: detail2, autoRecovery };
  }
  const evidence = parseEvidence(text);
  if (!evidence) { engine.spendQuota(mission); engine.blockMission(mission.id, `auto-recovery reply (${fallback.name}) was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence", autoRecovery }; }
  evidence.model = fallback.apiModel; evidence.modelId = fallback.modelId; evidence.autoRecovery = autoRecovery;
  const r = finishEvidence(engine, store.get("missions", mission.id), { workerId, pack, evidence, rawText: text, key, mock: false });
  return { ...r, autoRecovery };
}

function blockModelError(engine, mission, e, what) {
  engine.spendQuota(mission);
  const detail = e.name === "TimeoutError" || e.name === "AbortError" ? `${what} request timed out` : e.message;
  const quota429 = /Gemini API 429\b/.test(detail);
  const retry = detail.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/i)?.[1];
  const tierHint = quota429 ? ` — Google quota/rate limit (429)${retry ? `, retry after ~${retry}s` : ""}; daily quota resets midnight Pacific (~1pm PKT). Switch model or requeue after reset; no auto-retry burned`
    : /Gemini API (403|404|503)|timed out/.test(detail)
    ? " — recovery: tap \u201cSwitch to 3.5 Flash Lite & requeue\u201d on this card (switching spends no quota; the requeued run is the repair request)"
    : "";
  engine.blockMission(mission.id, `${what} request failed: ${detail}${tierHint}`);
  return { ok: false, reason: "model_error", detail };
}
function finishEvidence(engine, mission, { workerId, pack, evidence, rawText, key, mock }) {
  engine.spendQuota(mission);
  const v = validateEvidence(evidence, pack.skills);
  if (!v.ok) { engine.blockMission(mission.id, `evidence validation failed: ${v.errors.join("; ")}${rawText !== null ? ` — raw reply start: ${rawReplySnippet(rawText, key)}` : ""}`); return { ok: false, reason: "invalid_evidence", errors: v.errors }; }
  if (evidence.status === "blocked") {
    engine.blockMission(mission.id, `worker reported blocked: ${evidence.summary}`);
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
export async function pollAntigravityMission(engine, missionId, { workerId = null, env = process.env, fetchImpl = fetch, pollWindowMs = 50000, pollIntervalMs = 5000, pack = null, firstInteraction = null, internal = false } = {}) {
  const store = engine.store;
  // Never steal the lease from a runner active in this process (Helium
  // defect: poll overwrote lease without an inFlight check). The creating
  // runMission already holds inFlight when it hands off with firstInteraction.
  if (engine.inFlight.has(missionId) && !firstInteraction && !internal)
    return { ok: false, reason: "already_running", detail: "mission is already running in this process — poll not started", mission: store.get("missions", missionId) };
  let mission = store.get("missions", missionId);
  const pollErr = (statusCode, msg) => { const e = new Error(msg); e.statusCode = statusCode; return e; };
  if (!mission) throw pollErr(404, "mission not found");
  if (!mission.antigravity?.interactionId) throw pollErr(409, "mission has no Antigravity interaction to poll");
  if (mission.status !== "running") throw pollErr(409, `mission is ${mission.status}, not running — nothing to poll`);
  const { key } = resolveApiKey(store, env);
  if (!key) { engine.blockMission(missionId, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)"); return { ok: false, reason: "key_not_configured" }; }
  // Take/refresh the lease so completeToVerify's owner check passes and no
  // second runner claims it mid-poll.
  workerId = workerId || mission.lease?.owner || uniqueWorkerId();
  mission = store.update("missions", missionId, { lease: { ...(mission.lease || {}), owner: workerId, expiresAt: Date.now() + 120000, heartbeatAt: Date.now() } });
  pack = pack || buildContextPack(store, mission, env);
  const deadline = Date.now() + Math.max(0, pollWindowMs);
  let interaction = firstInteraction;
  for (;;) {
    if (!interaction) {
      try { interaction = await pollAntigravityInteraction({ apiKey: key, interactionId: mission.antigravity.interactionId, fetchImpl }); }
      catch (e) {
        // A poll failure is not a model failure: keep the mission running
        // and resumable, record the poll error honestly on the card.
        const detail = e.name === "TimeoutError" || e.name === "AbortError" ? "poll timed out" : e.message;
        mission = store.update("missions", missionId, { lease: null,
          antigravity: { ...mission.antigravity, status: "running", polls: (mission.antigravity.polls || 0) + 1, lastPollError: detail, lastPolledAt: new Date().toISOString() } });
        store.log("mission.antigravityPollError", { missionId, detail });
        return { ok: false, reason: "antigravity_poll_error", detail, mission };
      }
      mission = store.get("missions", missionId);
      mission = store.update("missions", missionId, { antigravity: { ...mission.antigravity,
        environmentId: interaction.environment_id || interaction.environmentId || mission.antigravity.environmentId,
        status: interactionState(interaction), ...summarizeSteps(interaction.steps),
        polls: (mission.antigravity.polls || 0) + 1, lastPollError: null, lastPolledAt: new Date().toISOString() } });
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
      engine.blockMission(missionId, `Antigravity interaction failed: ${String(detail).slice(0, 300)} — recovery: requeue to retry as the repair request, or tap \u201cSwitch to 3.5 Flash Lite & requeue\u201d`);
      return { ok: false, reason: "model_error", detail: String(detail) };
    }
    if (Date.now() >= deadline) {
      // Still building in the sandbox. Stay running with an expired lease
      // so run-next / UI auto-poll resumes polling — no new request.
      mission = store.update("missions", missionId, { lease: { ...(mission.lease || {}), owner: workerId, expiresAt: Date.now() - 1, heartbeatAt: Date.now() } });
      engine.checkpoint(missionId, "antigravity-running", { interactionId: mission.antigravity.interactionId, environmentId: mission.antigravity.environmentId, polls: mission.antigravity.polls || 0 });
      return { ok: false, reason: "antigravity_running", detail: "Antigravity sandbox still working — polling resumes automatically, no extra request spent", mission };
    }
    interaction = null;
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    try { engine.heartbeat(missionId, workerId); } catch {}
  }
}

export async function runNext(engine, opts = {}) {
  const mission = engine.claimNext(opts.workerId || uniqueWorkerId(), { factory: opts.factory || null, projectId: opts.projectId || null });
  if (!mission) return { ok: false, reason: "queue_empty" };
  return runMission(engine, mission, opts);
}
