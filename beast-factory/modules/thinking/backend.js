// Live thinking (Awais order 2026-12-30): Helium/Hydrogen stay at HIGH
// thinking — never lowered. Instead the call streams
// (:streamGenerateContent?alt=sse) with includeThoughts, so Gemini's
// thought summaries (parts with thought:true — summaries, not raw chain
// of thought) arrive incrementally and the UI shows them live on the
// card. Idle timeout resets on every chunk: a model that is visibly
// thinking is never cut off mid-thought; only silence or the overall
// deadline ends the call.
import { redactSecrets } from "../security/backend.js";

export const BRAIN_MODELS = Object.freeze(["gemini-helium", "gemini-4-hydrogen"]);
export const isBrainModel = (model) => BRAIN_MODELS.includes(model);
// HIGH explicitly (owner order), summaries on. Other models omit the
// field entirely — supported levels differ and a 400 burns the request.
export const thinkingConfigFor = (model) => isBrainModel(model)
  ? { thinkingConfig: { thinkingLevel: "high", includeThoughts: true } } : {};

// Parse one SSE payload chunk buffer -> {events, rest}. Exported for tests.
export function parseSseBuffer(buffer) {
  const events = [];
  let rest = String(buffer || "");
  let idx;
  while ((idx = rest.indexOf("\n\n")) >= 0) {
    const block = rest.slice(0, idx); rest = rest.slice(idx + 2);
    for (const line of block.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const data = t.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try { events.push(JSON.parse(data)); } catch {}
    }
  }
  return { events, rest };
}
export function partsOf(event) {
  const parts = event?.candidates?.[0]?.content?.parts || [];
  let thought = "", text = "";
  for (const p of parts) {
    if (!p?.text) continue;
    if (p.thought) thought += p.text; else text += p.text;
  }
  return { thought, text, usage: event?.usageMetadata || null };
}

// Stream one Gemini call. onThought(fullThoughtSoFar, delta) and
// onText(fullTextSoFar, delta) fire per chunk (caller throttles UI
// persistence). Returns {text, thought, usage}. Non-streaming-shaped
// responses (test doubles with .json()) are handled as a single chunk.
export async function streamGemini({ apiKey, model, prompt, fetchImpl = fetch,
  generationConfig = {}, timeoutMs = 45000, idleMs = 25000,
  onThought = null, onText = null } = {}) {
  const controller = new AbortController();
  let idleTimer = null, overallTimer = null, timedOut = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { timedOut = "idle"; controller.abort(); },
      Math.max(1000, Math.min(idleMs, timeoutMs)));
  };
  overallTimer = setTimeout(() => { timedOut = "overall"; controller.abort(); },
    Math.max(1000, Math.min(180000, timeoutMs)));
  armIdle();
  let res;
  try {
    res = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { ...generationConfig, ...thinkingConfigFor(model) } }),
        signal: controller.signal,
      });
  } catch (e) {
    clearTimeout(idleTimer); clearTimeout(overallTimer);
    if (timedOut || e?.name === "TimeoutError" || e?.name === "AbortError") {
      const err = new Error(`stream timeout: ${model} ${timedOut === "idle" ? `sent nothing for ${idleMs}ms` : `did not finish within ${timeoutMs}ms`} (client abort, no HTTP status — not a quota/key rejection)`);
      err.name = "TimeoutError"; throw err;
    }
    throw e;
  }
  if (!res.ok) {
    clearTimeout(idleTimer); clearTimeout(overallTimer);
    const text = await res.text().catch(() => "");
    const e = new Error(redactSecrets(`Gemini API ${res.status}: ${text.slice(0, 300)}`, [apiKey]));
    e.status = res.status;
    const headerRetry = Number(res.headers?.get?.("retry-after"));
    const bodyRetry = text.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/i)?.[1];
    e.retryAfterSec = Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : null;
    e.retryDelaySec = bodyRetry ? Number(bodyRetry) : e.retryAfterSec;
    e.quotaId = text.match(/quotaId"?\s*[:=]\s*"?([A-Za-z0-9_.-]+)/i)?.[1] || null;
    e.perDayQuota = /PerDay|per[- ]day/i.test(text) || /PerDay/i.test(e.quotaId || "");
    throw e;
  }
  let thought = "", text = "", usage = null;
  const consume = (event) => {
    const p = partsOf(event);
    if (p.usage) usage = p.usage;
    if (p.thought) { thought += p.thought; try { onThought?.(thought, p.thought); } catch {} }
    if (p.text) { text += p.text; try { onText?.(text, p.text); } catch {} }
  };
  try {
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdle(); // visibly thinking/working: never cut off
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseBuffer(buffer);
        buffer = parsed.rest;
        parsed.events.forEach(consume);
      }
      buffer += decoder.decode();
      parseSseBuffer(buffer + "\n\n").events.forEach(consume);
    } else if (typeof res.text === "function") {
      const raw = await res.text();
      if (raw.trim().startsWith("data:") || raw.includes("\ndata:"))
        parseSseBuffer(raw + "\n\n").events.forEach(consume);
      else if (!raw.trim() && typeof res.json === "function") consume(await res.json());
      else if (raw.trim()) {
        let parsed = null; try { parsed = JSON.parse(raw); } catch {}
        if (parsed?.candidates) consume(parsed);
        else if (typeof res.json === "function") consume(await res.json());
      }
    } else if (typeof res.json === "function") {
      consume(await res.json());
    }
  } catch (e) {
    if (timedOut || e?.name === "AbortError") {
      const err = new Error(`stream timeout: ${model} ${timedOut === "idle" ? `sent nothing for ${idleMs}ms` : `did not finish within ${timeoutMs}ms`} (client abort, no HTTP status — not a quota/key rejection)`);
      err.name = "TimeoutError"; err.partialThought = thought; throw err;
    }
    throw e;
  } finally { clearTimeout(idleTimer); clearTimeout(overallTimer); }
  return { text, thought, usage };
}
