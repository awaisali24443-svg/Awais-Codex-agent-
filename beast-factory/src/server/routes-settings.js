// Settings/voice/WhatsApp-poll/skills routes (split from src/server.js).
import { randomUUID } from "node:crypto";
import { resolveModel, validateModelChoice } from "../../modules/models/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { parseVoiceCommand, resolveVoiceSettings, sanitizeVoiceSettings } from "../../modules/voice/backend.js";
import { pollWhatsAppAgent, retryFailedNotifications } from "../../modules/whatsapp/backend.js";
import { encryptSecret, runNext } from "../../modules/workers/backend.js";
import { FACTORIES, factoryBySlug } from "../config.js";

// Every response here is authenticated/private (settings, key hints,
// voice-note audio, poll results): never let a browser or shared cache
// store it. Passed explicitly so this does not depend on the json()
// helper's default cache header.
const NO_STORE = { "cache-control": "private, no-store" };
const MAX_API_KEY_CHARS = 4096;
const MAX_VOICE_NOTES = 20;
const MAX_VOICE_NOTE_CHARS = 3_000_000; // ~2MB audio, base64-inflated
// Voice-note audio lives inline in the whole state document, which is
// refreshed/flushed per request — cap the TOTAL per mission, not just
// each note, or 20 notes could bloat every poll/flush to ~60MB.
const MAX_VOICE_NOTES_TOTAL_CHARS = 6_000_000;
// Reflected user input in errors: redacted AND length-capped, so a
// pasted secret or a megabyte-long "factory" never echoes back whole.
const reflected = (v) => redactSecrets(String(v ?? "").slice(0, 200));
const validApiKey = (v) => {
  if (typeof v !== "string") return null;
  const key = v.trim();
  return key.length >= 10 && key.length <= MAX_API_KEY_CHARS && !/[\s\u0000-\u001f\u007f]/.test(key) ? key : null;
};
const KNOWN_POST_PATHS = new Set([
  "/api/settings/model", "/api/settings/voice", "/api/voice/command",
  "/api/settings/global-key", "/api/settings/global-key/clear",
  "/api/settings/agent-key", "/api/settings/agent-key/clear",
  "/api/settings/whatsapp-agent-key", "/api/settings/whatsapp-agent-key/clear",
  "/api/whatsapp/agent/poll", "/api/skills/state",
]);

export async function handleSettingsRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, AGENT_KEYS_NOTE, json, body, storeEphemeral, skillsData } = ctx;
  const reply = (code, obj, headers) => json(res, code, obj, { ...NO_STORE, ...(headers || {}) });
  const readBody = async () => {
    const b = await body(req);
    return b && typeof b === "object" && !Array.isArray(b) ? b : {};
  };
  if (path === "/api/settings/model" && req.method === "POST") {
    const b = await readBody();
    const modelId = validateModelChoice(b.modelId ?? null); // allowlist
    if (b.scope === "factory") {
      if (!factoryBySlug(b.factory)) return reply(400, { error: `unknown factory: ${reflected(b.factory)}` });
      store.data.settings.factoryModels = { ...(store.data.settings.factoryModels || {}), [b.factory]: modelId };
    } else if (b.scope === "global") {
      store.data.settings.globalModelId = modelId;
    } else return reply(400, { error: "scope must be global or factory" });
    store.save(); store.log("settings.model", { scope: b.scope, factory: b.factory || null, modelId });
    return reply(200, { ok: true, scope: b.scope, factory: b.factory || null, modelId,
      effective: b.scope === "factory" ? resolveModel(store, { factory: b.factory }, env) : null,
      effectiveModels: Object.fromEntries(FACTORIES.map((f) => [f.slug, resolveModel(store, { factory: f.slug }, env)])) });
  }
  if (path === "/api/settings/voice" && req.method === "POST") {
    const b = await readBody();
    if (b.voice !== undefined && (!b.voice || typeof b.voice !== "object" || Array.isArray(b.voice)))
      return reply(400, { error: "voice must be an object" });
    if (b.scope === "factory") {
      if (!factoryBySlug(b.factory)) return reply(400, { error: `unknown factory: ${reflected(b.factory)}` });
      store.data.settings.factoryVoice = { ...(store.data.settings.factoryVoice || {}),
        [b.factory]: sanitizeVoiceSettings(b.voice || {}, resolveVoiceSettings(store, b.factory)) };
    } else if (b.scope === "global") {
      store.data.settings.voice = sanitizeVoiceSettings(b.voice || {}, resolveVoiceSettings(store, null));
    } else return reply(400, { error: "scope must be global or factory" });
    store.save(); store.log("settings.voice", { scope: b.scope, factory: b.factory || null });
    return reply(200, { ok: true, voice: resolveVoiceSettings(store, b.scope === "factory" ? b.factory : null) });
  }
  if (path === "/api/voice/command" && req.method === "POST") {
    const b = await readBody();
    if (b.text !== undefined && typeof b.text !== "string") return reply(400, { error: "text must be a string" });
    return reply(200, { command: parseVoiceCommand(typeof b.text === "string" ? b.text.slice(0, 500) : "") }); // deterministic, no model call
  }
  const noteMatch = path.match(/^\/api\/missions\/([\w-]+)\/voice-notes(?:\/([\w-]+))?$/);
  if (noteMatch && req.method === "POST" && !noteMatch[2]) {
    const b = await readBody();
    const m = store.get("missions", noteMatch[1]);
    if (!m) return reply(404, { error: "mission not found" });
    const notes = Array.isArray(m.voiceNotes) ? m.voiceNotes : [];
    if (notes.length >= MAX_VOICE_NOTES) return reply(409, { error: "voice note limit reached (max 20 per mission)" });
    if (b.dataUrl !== undefined && b.dataUrl !== null && typeof b.dataUrl !== "string")
      return reply(400, { error: "voice note audio must be a data:audio/...;base64 URL" });
    if (b.transcript !== undefined && b.transcript !== null && typeof b.transcript !== "string")
      return reply(400, { error: "transcript must be a string" });
    if (!b.dataUrl && !String(b.transcript || "").trim())
      return reply(400, { error: "voice note needs audio or a transcript" });
    if (b.dataUrl && b.dataUrl.length > MAX_VOICE_NOTE_CHARS) return reply(400, { error: "voice note too large (max ~2MB audio)" });
    const storedChars = notes.reduce((sum, n) => sum + String(n?.dataUrl || "").length, 0);
    if (storedChars + String(b.dataUrl || "").length > MAX_VOICE_NOTES_TOTAL_CHARS)
      return reply(409, { error: "voice note storage limit reached for this mission (audio is stored in the state document)" });
    // Only real audio data URLs are stored — anything else (e.g. a quote
    // breakout) is rejected, never rendered back into the page.
    const dataUrlMatch = b.dataUrl ? /^data:(audio\/[\w.+-]+)(;codecs=[\w.+-]+)?;base64,[A-Za-z0-9+/=]+$/.exec(b.dataUrl) : null;
    if (b.dataUrl && !dataUrlMatch)
      return reply(400, { error: "voice note audio must be a data:audio/...;base64 URL" });
    if (b.mime !== undefined && b.mime !== null && (typeof b.mime !== "string" || !/^audio\/[\w.+-]+$/.test(b.mime)))
      return reply(400, { error: "mime must be an audio/* type" });
    if (dataUrlMatch && b.mime && b.mime !== dataUrlMatch[1])
      return reply(400, { error: "mime does not match the audio data URL" });
    if (b.durationSec !== undefined && b.durationSec !== null &&
        (typeof b.durationSec === "boolean" || !Number.isFinite(Number(b.durationSec)) || Number(b.durationSec) < 0))
      return reply(400, { error: "durationSec must be a non-negative number" });
    const mime = b.mime || dataUrlMatch?.[1] || "audio/webm";
    const note = { id: randomUUID(), at: new Date().toISOString(),
      mime, durationSec: Math.min(3600, Math.max(0, Number(b.durationSec) || 0)) || null,
      transcript: String(b.transcript || "").slice(0, 4000), // browser recognition only; no quota spent
      dataUrl: b.dataUrl || null };
    store.update("missions", m.id, { voiceNotes: [...notes, note] });
    store.log("mission.voiceNote", { missionId: m.id, noteId: note.id, hasAudio: Boolean(note.dataUrl), hasTranscript: Boolean(note.transcript) });
    const { dataUrl, ...pub } = note;
    return reply(201, { note: { ...pub, hasAudio: Boolean(dataUrl) },
      storage: store.kind === "postgres" ? "postgres: audio persists in the state document" : storeEphemeral() ? "ephemeral-serverless: audio may reset on cold start until DATABASE_URL (Postgres) is set" : "local store" });
  }
  if (noteMatch && req.method === "GET" && noteMatch[2]) {
    const m = store.get("missions", noteMatch[1]);
    const note = m?.voiceNotes?.find((n) => n.id === noteMatch[2]);
    if (!note) return reply(404, { error: "voice note not found" });
    // Allowlist shape: only the fields the player needs, never whatever
    // else a legacy/corrupt stored note happens to carry.
    return reply(200, { note: { id: note.id, at: note.at || null, mime: note.mime || "audio/webm",
      durationSec: note.durationSec ?? null, transcript: String(note.transcript || ""),
      dataUrl: typeof note.dataUrl === "string" ? note.dataUrl : null,
      hasAudio: Boolean(note.dataUrl) } });
  }
  if (path === "/api/settings/global-key" && req.method === "POST") {
    const b = await readBody();
    const apiKey = validApiKey(b.apiKey);
    if (!apiKey) return reply(400, { error: "apiKey looks too short, too long, or contains spaces — paste the key exactly" });
    if (!env.BEAST_VAULT_SECRET) return reply(400, { error: "BEAST_VAULT_SECRET not set on server: set GEMINI_API_KEY in server env instead. Key was NOT stored." });
    store.data.settings.globalKeyCipher = encryptSecret(apiKey, env.BEAST_VAULT_SECRET);
    store.data.settings.globalKeyHint = "••••" + apiKey.slice(-4);
    store.save(); store.log("settings.globalKeySet", { hint: store.data.settings.globalKeyHint });
    return reply(200, { ok: true, hint: store.data.settings.globalKeyHint,
      note: env.GEMINI_API_KEY
        ? "Saved encrypted, BUT GEMINI_API_KEY in server env overrides it — the env key is the one being used."
        : "One global key for all factories. Per-factory keys remain inactive." });
  }
  if (path === "/api/settings/global-key/clear" && req.method === "POST") {
    await readBody();
    store.data.settings.globalKeyCipher = null; store.data.settings.globalKeyHint = null;
    store.save(); store.log("settings.globalKeyCleared", {});
    return reply(200, { ok: true, note: env.GEMINI_API_KEY ? "Vault key cleared. GEMINI_API_KEY in server env is still active." : "Vault key cleared. No global key configured now." });
  }
  if (path === "/api/settings/agent-key" && req.method === "POST") {
    const b = await readBody();
    if (!factoryBySlug(b.factory)) return reply(400, { error: `unknown factory: ${reflected(b.factory)}` });
    const apiKey = validApiKey(b.apiKey);
    if (!apiKey) return reply(400, { error: "apiKey looks too short, too long, or contains spaces — paste the key exactly" });
    if (!env.BEAST_VAULT_SECRET) return reply(400, { error: "BEAST_VAULT_SECRET not set on server: per-agent key cannot be stored encrypted. Key was NOT stored." });
    // Organization-only (see AGENT_KEYS_NOTE): stored encrypted with a
    // hint, NEVER used to run that factory, never returned.
    store.data.settings.agentKeys = { ...(store.data.settings.agentKeys || {}),
      [b.factory]: { cipher: encryptSecret(apiKey, env.BEAST_VAULT_SECRET), hint: "••••" + apiKey.slice(-4) } };
    store.save(); store.log("settings.agentKeySet", { factory: b.factory, hint: store.data.settings.agentKeys[b.factory].hint });
    return reply(200, { ok: true, factory: b.factory, configured: true,
      hint: store.data.settings.agentKeys[b.factory].hint, note: AGENT_KEYS_NOTE });
  }
  if (path === "/api/settings/agent-key/clear" && req.method === "POST") {
    const b = await readBody();
    if (!factoryBySlug(b.factory)) return reply(400, { error: `unknown factory: ${reflected(b.factory)}` });
    if (store.data.settings.agentKeys) delete store.data.settings.agentKeys[b.factory];
    store.save(); store.log("settings.agentKeyCleared", { factory: b.factory });
    return reply(200, { ok: true, factory: b.factory, configured: false, hint: null, note: AGENT_KEYS_NOTE });
  }
  if (path === "/api/settings/whatsapp-agent-key" && req.method === "POST") {
    const b = await readBody();
    const apiKey = validApiKey(b.apiKey);
    if (!apiKey) return reply(400, { error: "apiKey looks too short, too long, or contains spaces — paste the agent key exactly" });
    if (!env.BEAST_VAULT_SECRET) return reply(400, { error: "BEAST_VAULT_SECRET not set on server: set WHATSAPP_AGENT_API_KEY in server env instead. Key was NOT stored." });
    store.data.settings.whatsappAgentKeyCipher = encryptSecret(apiKey, env.BEAST_VAULT_SECRET);
    store.data.settings.whatsappAgentKeyHint = "••••" + apiKey.slice(-4);
    store.data.settings.whatsappAgentState = { ...(store.data.settings.whatsappAgentState || {}), blocked: null };
    store.save(); store.log("settings.whatsappAgentKeySet", { hint: store.data.settings.whatsappAgentKeyHint });
    return reply(200, { ok: true, hint: store.data.settings.whatsappAgentKeyHint,
      note: env.WHATSAPP_AGENT_API_KEY
        ? "Saved encrypted, BUT WHATSAPP_AGENT_API_KEY in server env overrides it — the env key is the one being used."
        : "Agent key saved encrypted. Poll now dabao, phir WhatsApp mein Awais Codex ko 'status' bhejo." });
  }
  if (path === "/api/settings/whatsapp-agent-key/clear" && req.method === "POST") {
    await readBody();
    store.data.settings.whatsappAgentKeyCipher = null; store.data.settings.whatsappAgentKeyHint = null;
    store.save(); store.log("settings.whatsappAgentKeyCleared", {});
    return reply(200, { ok: true, note: env.WHATSAPP_AGENT_API_KEY ? "Vault agent key cleared. WHATSAPP_AGENT_API_KEY in server env is still active." : "Agent key cleared. Personal Agent front door off hai." });
  }
  if (path === "/api/whatsapp/agent/poll" && req.method === "POST") {
    const b = await readBody();
    // One long-poll cycle (<=25s). Background trigger: parent Muse
    // cron every minute; UI auto-poll chains this while page is open.
    // Validate + clamp at the route: an unvalidated huge timeoutSec
    // would hold the connection past the serverless function limit.
    if (b.timeoutSec !== undefined && b.timeoutSec !== null &&
        (typeof b.timeoutSec === "boolean" || b.timeoutSec === "" || !Number.isFinite(Number(b.timeoutSec))))
      return reply(400, { error: "timeoutSec must be a number of seconds (0-25)" });
    const timeoutSec = Math.min(25, Math.max(0, Number(b.timeoutSec ?? 20)));
    await retryFailedNotifications(store, { env, fetchImpl }).catch(() => []);
    const r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec,
      runNextImpl: (eng, opts) => runNext(eng, { ...opts, fetchImpl }) });
    broadcast("whatsapp-agent-poll", { ok: r.ok, reason: r.reason || null, updates: r.updates ?? null });
    return reply(200, r);
  }
  if (path === "/api/skills/state" && req.method === "POST") {
    const b = await readBody();
    if (!["shelf", "vetting", "adopted", "rejected"].includes(b.state)) return reply(400, { error: "bad state" });
    if (!factoryBySlug(b.factory)) return reply(400, { error: `unknown factory: ${reflected(b.factory)}` });
    if (typeof b.skillName !== "string" || !b.skillName || b.skillName.length > 200)
      return reply(400, { error: "skillName must be a non-empty string (max 200 chars)" });
    if (!skillsData.skills.some((s) => s.factory === b.factory && s.name === b.skillName))
      return reply(400, { error: `unknown skill for ${b.factory}: ${reflected(b.skillName)}` });
    // No await between lookup and insert, so same-instance requests
    // cannot race; duplicates can still arrive via cross-instance
    // store merges — converge every duplicate to the new state.
    const existing = store.all("skillStates", (s) => s.factory === b.factory && s.skillName === b.skillName);
    const rec = existing.length
      ? existing.map((row) => store.update("skillStates", row.id, { state: b.state }))[0]
      : store.insert("skillStates", { factory: b.factory, skillName: b.skillName, state: b.state });
    return reply(200, { skillState: rec });
  }
  // Known settings path, wrong method: say so (405 + Allow) instead of
  // falling through to an unrelated handler / misleading 404.
  if (KNOWN_POST_PATHS.has(path) || /^\/api\/missions\/[\w-]+\/voice-notes$/.test(path))
    return reply(405, { error: "method not allowed" }, { allow: "POST" });
  if (/^\/api\/missions\/[\w-]+\/voice-notes\/[\w-]+$/.test(path))
    return reply(405, { error: "method not allowed" }, { allow: "GET" });
}
