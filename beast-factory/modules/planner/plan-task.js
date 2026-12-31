// Planner ladder execution + model call (split from backend.js; backend.js re-exports).
import { modelById, apiModelFor } from "../models/backend.js";
import { redactSecrets } from "../security/backend.js";
import { streamGemini } from "../thinking/backend.js";
import { PLANNER_MODEL, PLANNER_LADDER, PLAN_CAPS, cap, buildPlannerPrompt } from "./prompt.js";
import { parsePlan } from "./validate.js";
import { deterministicPlan } from "./deterministic.js";
import { classifyIntent, clarifyBrief } from "./intent.js";
import { isSimpleOnePageBuild } from "./fast-path.js";
// Auth/validation failures (401/403/400) will fail identically on every
// ladder model (same key, same prompt shape) — retrying only burns quota
// and time. Stop the ladder immediately; deterministic plan, honestly labelled.
export const isNonRetryablePlannerError = (e) => {
  const status = e?.status || Number(String(e?.message || "").match(/Gemini API (\d{3})\b/)?.[1]) || null;
  return [400, 401, 403].includes(status);
};
// planTask: Hydrogen first, ladder on error/unparseable, deterministic last.
// fallbacks[] records each failed attempt {model, error} in order.
// onAttempt(modelId, ok, error) fires per real attempt (breaker recording).
export const isTransientPlannerError = (e) => {
  const status = e?.status || Number(String(e?.message || "").match(/Gemini API (\d{3})\b/)?.[1]) || null;
  const msg = String(e?.message || e || "");
  if (/PerDay|per[- ]day/i.test(msg) || /PerDay/i.test(e?.quotaId || "")) return false;
  return status === 503 || status === 429 || e?.name === "TimeoutError" || e?.name === "AbortError"
    || /high demand|\bUNAVAILABLE\b|overloaded|planner timeout|timed out/i.test(msg);
};
const plannerSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function planTask({ objective, context = "", factories = [], skills = [], callModel, requestedFactory = null, onAttempt = null, maxModelCalls = 6, sleepImpl = plannerSleep, random = Math.random, ladder: ladderOverride = null } = {}) {
  const fallbacks = [];
  if (typeof callModel !== "function") {
    return deterministicPlan({ objective, factories, skills, requestedFactory,
      fallbacks: [{ model: PLANNER_MODEL, error: "no model caller configured" }] });
  }
  const prompt = buildPlannerPrompt({ objective, context, factories, skills, requestedFactory });
  // Speed: simple one-page plan does not need the middle ladder model;
// Hydrogen -> Flash-Lite -> deterministic bounds worst-case planner wait.
  const baseLadder = Array.isArray(ladderOverride) && ladderOverride.length ? ladderOverride
    : isSimpleOnePageBuild(objective) ? PLANNER_LADDER.filter((id) => id !== "helium") : PLANNER_LADDER;
  const ladder = baseLadder.slice(0, Math.max(1, maxModelCalls));
  let attempts = 0;
  const attempt = async (modelId) => {
    attempts++;
    const text = await callModel(modelId, prompt);
    const plan = parsePlan(text, { objective, factories, skills, requestedFactory });
    try { onAttempt?.(modelId, true, null); } catch {}
    return { ...plan, intent: classifyIntent(objective), clarify: clarifyBrief(objective),
      planner: { requested: PLANNER_MODEL, used: modelId, fallbacks, deterministic: false },
      createdAt: new Date().toISOString() };
  };
  for (let i = 0; i < ladder.length; i++) {
    const modelId = ladder[i];
    try { return await attempt(modelId); }
    catch (e) {
      try { onAttempt?.(modelId, false, e); } catch {}
      fallbacks.push({ model: modelId,
        error: cap(redactSecrets(e?.message || e), PLAN_CAPS.error) || "planner call failed" });
      if (e?.plannerFatal || isNonRetryablePlannerError(e)) break;
      // Gemini 503/timeout is transient: bounded exponential backoff +
      // jitter before the next ladder model, never an instant hammer and
      // never an unbounded retry loop inside the serverless window.
      if (isTransientPlannerError(e) && i < ladder.length - 1)
        await sleepImpl(Math.min(2000, 500 * (2 ** i)) + Math.floor(random() * 250));
    }
  }
  // One last bounded retry of the fast model after backoff when every
  // ladder failure was transient (503 storm) and call budget remains.
  if (fallbacks.length && fallbacks.length === ladder.length
      && attempts < Math.max(1, maxModelCalls)
      && fallbacks.every((f) => isTransientPlannerError({ message: f.error }))) {
    await sleepImpl(1500 + Math.floor(random() * 500));
    try { return await attempt(ladder[ladder.length - 1]); }
    catch (e) {
      try { onAttempt?.(ladder[ladder.length - 1], false, e); } catch {}
      fallbacks.push({ model: ladder[ladder.length - 1],
        error: cap(redactSecrets(e?.message || e), PLAN_CAPS.error) || "planner retry failed" });
    }
  }
  return deterministicPlan({ objective, factories, skills, fallbacks, requestedFactory });
}

// Per-attempt timeout budget (live 2026-12-30): Hydrogen and Helium each
// burned ~30s/23s and Flash-Lite never got a turn ("time budget
// exhausted"). Reserve time for every later ladder model so the fast
// fallback is always actually attempted inside the 55s window.
// HIGH thinking stays (owner order): Hydrogen gets the big window and
// streams thought summaries live; idle timeout resets per chunk, so a
// visibly-thinking model is not cut off. Ladder still fits 55s.
export const PLANNER_ATTEMPT_TIMEOUT_MS = Object.freeze({
  hydrogen: 30000, helium: 12000, "flash-lite-3-5": 10000,
});
export function plannerTimeoutMs(modelId, remainingMs) {
  const idx = PLANNER_LADDER.indexOf(modelId);
  const later = idx >= 0 ? PLANNER_LADDER.slice(idx + 1) : [];
  const reserve = later.reduce((n, id) => n + (PLANNER_ATTEMPT_TIMEOUT_MS[id] || 12000) + 1000, 0);
  const cap = PLANNER_ATTEMPT_TIMEOUT_MS[modelId] || 15000;
  return Math.max(0, Math.min(cap, remainingMs - reserve - 2000));
}

// Raw generateContent call for the planner (server passes the ONE global
// key + fetchImpl). Model id is a catalogue key, resolved to its API model
// here — a client-supplied model string never reaches the API.
export async function callPlannerModel({ apiKey, modelId, prompt, fetchImpl = fetch,
  env = process.env, timeoutMs = 35000, onThought = null } = {}) {
  const entry = modelById(modelId);
  if (!entry || !entry.callable) throw new Error(`unknown planner model: ${modelId}`);
  const apiModel = apiModelFor(entry, env);
  try {
    const { text } = await streamGemini({ apiKey, model: apiModel, prompt, fetchImpl,
      timeoutMs: Math.max(1000, Math.min(50000, timeoutMs)), onThought,
      generationConfig: { responseMimeType: "application/json", maxOutputTokens: 6000 } });
    return text;
  } catch (e) {
    if (e?.name === "TimeoutError")
      throw new Error(`planner timeout: ${apiModel} did not reply within ${timeoutMs}ms (client abort, no HTTP status — not a quota/key rejection)`);
    throw e;
  }
}
