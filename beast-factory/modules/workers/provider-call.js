// Provider call layer: Gemini call, live-thinking writer, pack compaction,
// mock evidence, provider-error classification.
import { buildPrompt } from "../evidence/backend.js";
import { streamGemini } from "../thinking/backend.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
