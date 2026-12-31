// WhatsApp Personal Agents API (split from backend.js; backend.js re-exports).
import { createHash } from "node:crypto";
import { decryptSecret } from "../auth-vault/backend.js";
import { redactSecrets } from "../security/backend.js";
import { handleCommand } from "./commands.js";
import { claimDedupe, completeDedupe, trimLog } from "./dedupe.js";
// Awais's chosen front door: a third-party agent on his OWN WhatsApp
// account. No official public dev docs; shape below is REPORTED by two
// integrators (base api.whatsapp.com/agent/v1, Bearer agent key, long-poll
// GET /updates, POST /messages, POST /statuses) — treat as unverified
// until his real key completes a live poll. Agent can only message its
// creator, so no allowlist is needed on this channel; dedupe still runs.
// Chats with the agent are NOT end-to-end encrypted (plain warning in UI).
// Limits reported: send <=12/min, fetch <=15/min, text <=4096, up to 5
// agents, limited-country rollout. Key: env WHATSAPP_AGENT_API_KEY or
// Settings paste (AES-256-GCM vault, only ••••last4 ever shown/logged).
export const WHATSAPP_AGENT_BASE = "https://api.whatsapp.com/agent/v1";
export const WHATSAPP_AGENT_MAX_UPDATES = 20;

export function resolveAgentKey(store, env = process.env) {
  if (String(env.WHATSAPP_AGENT_API_KEY || "").trim())
    return { key: String(env.WHATSAPP_AGENT_API_KEY).trim(), source: "env", hint: "••••" + String(env.WHATSAPP_AGENT_API_KEY).trim().slice(-4) };
  const cipher = store.data.settings.whatsappAgentKeyCipher;
  if (cipher && env.BEAST_VAULT_SECRET) {
    try { return { key: decryptSecret(cipher, env.BEAST_VAULT_SECRET), source: "vault", hint: store.data.settings.whatsappAgentKeyHint }; }
    catch { return { key: null, source: "vault-error", hint: store.data.settings.whatsappAgentKeyHint }; }
  }
  return { key: null, source: cipher ? "vault-no-secret" : "none", hint: store.data.settings.whatsappAgentKeyHint || null };
}

export function agentPanelState(store, env = process.env) {
  const { key, source, hint } = resolveAgentKey(store, env);
  const st = store.data.settings.whatsappAgentState || {};
  const vb = validateAgentBase(env);
  return {
    configured: Boolean(key) && vb.ok, keySource: source, keyHint: hint,
    baseValid: vb.ok, baseError: vb.ok ? null : vb.error,
    blocked: st.blocked || null, lastPollAt: st.lastPollAt || null,
    lastPollResult: st.lastPollResult || null,
    setupSteps: [
      "Open WhatsApp → Settings → Agents (limited-country rollout; Pakistan rolling out)",
      "Add agent → name it 'WAIS Studio'",
      "Open the agent → View API key → copy the key",
      "Paste the key in Settings here (saved encrypted, only the last 4 digits are shown) — never send it in chat",
      "Tap Poll now, then send 'status' to the WAIS Studio agent in WhatsApp — a reply is live proof",
      "For background polling, the parent Muse cron calls the poll endpoint every minute; with this page open, the auto-poll toggle also works",
    ],
  };
}

const agentHeaders = (key) => ({ "content-type": "application/json", authorization: `Bearer ${key}` });
const redactKey = (s, key) => redactSecrets(s, [key]).slice(0, 500);

// Hardening 2: the agent key travels as a Bearer header to
// WHATSAPP_AGENT_BASE — https only, so a typo'd/hostile base can never
// receive the key over plaintext or an unexpected scheme. Plain http
// is allowed ONLY for localhost dev. Returns {ok, base} or {ok:false,error}.
export function validateAgentBase(env = process.env) {
  const raw = String(env.WHATSAPP_AGENT_BASE || WHATSAPP_AGENT_BASE).trim().replace(/\/$/, "");
  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: "WHATSAPP_AGENT_BASE is not a valid URL — poll refused, key not sent" }; }
  const local = ["localhost", "127.0.0.1", "::1"].includes(u.hostname);
  if (u.protocol === "https:") return { ok: true, base: raw };
  if (u.protocol === "http:" && local) return { ok: true, base: raw };
  return { ok: false, error: `WHATSAPP_AGENT_BASE must be https (http only for localhost dev); got ${u.protocol}//${u.hostname} — poll refused, key not sent` };
}

// Reported update shapes vary by integrator; accept flat or nested.
export function parseAgentUpdates(payload) {
  const list = Array.isArray(payload) ? payload : payload?.updates || payload?.data || payload?.results || [];
  return (Array.isArray(list) ? list : []).map((u) => {
    const m = u?.message && typeof u.message === "object" ? u.message : u;
    const text = typeof m?.text === "string" ? m.text : typeof m?.text?.body === "string" ? m.text.body
      : typeof m?.body === "string" ? m.body : null;
    return {
      id: m?.id || m?.message_id || u?.id || u?.update_id || null,
      timestamp: m?.timestamp || m?.created_at || u?.timestamp || u?.created_at || null,
      type: m?.type || (text != null ? "text" : "unknown"),
      text, from: m?.from || u?.from || "creator",
    };
  });
}

export async function agentSend(store, { key, text, quotedId = null, kind = "reply", fetchImpl, base, existingId = null }) {
  const existing = existingId ? store.get("whatsappOutbox", existingId) : null;
  const rec = existing
    ? store.update("whatsappOutbox", existing.id, { status: "queued", attempts: (existing.attempts || 1) + 1, nextRetryAt: null, retryClaim: null })
    : store.insert("whatsappOutbox", {
      to: "creator", text: redactSecrets(String(text), [key]).slice(0, 4096), kind, missionId: null,
      channel: "agent", status: "queued", attempts: 1, nextRetryAt: null, error: null, waMessageId: null,
    });
  trimLog(store, "whatsappOutbox");
  const post = (body) => fetchImpl(`${base}/messages`, {
    method: "POST", headers: agentHeaders(key), body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  try {
    let r = await post(quotedId ? { text: rec.text, quoted_message_id: quotedId } : { text: rec.text });
    if (!r.ok && quotedId && r.status === 400) r = await post({ text: rec.text }); // quoted field shape unreported; plain retry
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`WhatsApp Agent API ${r.status}: ${j?.error?.message || j?.message || JSON.stringify(j).slice(0, 200)}`);
    return store.update("whatsappOutbox", rec.id, { status: "sent", error: null, waMessageId: j?.id || j?.message_id || null });
  } catch (e) {
    const attempts = rec.attempts || 1;
    const backoff = [60, 300, 1500, 7200][Math.min(attempts - 1, 3)] * 1000;
    return store.update("whatsappOutbox", rec.id, { status: "failed", error: redactKey(e.message || e, key),
      nextRetryAt: attempts >= 5 ? null : new Date(Date.now() + backoff).toISOString() });
  }
}

// One long-poll cycle. Background trigger = parent Muse cron calling
// POST /api/whatsapp/agent/poll every minute; UI auto-poll chains the same
// endpoint while the page is open. 25s long-poll fits the 60s Vercel limit.
export async function pollWhatsAppAgent(engine, { env = process.env, fetchImpl = fetch, runNextImpl = null, timeoutSec = 20, now = Date.now } = {}) {
  const store = engine.store;
  const { key } = resolveAgentKey(store, env);
  const setState = (patch) => {
    store.data.settings.whatsappAgentState = { ...(store.data.settings.whatsappAgentState || {}), ...patch };
    store.save();
  };
  if (!key) return { ok: false, reason: "agent_key_not_configured", detail: "WhatsApp Agent API key not configured: paste it in Settings or set WHATSAPP_AGENT_API_KEY" };
  const timeout = Math.min(25, Math.max(0, Number(timeoutSec) || 0));
  const vb = validateAgentBase(env);
  if (!vb.ok) {
    setState({ lastPollAt: new Date().toISOString(), lastPollResult: vb.error });
    return { ok: false, reason: "agent_base_invalid", detail: vb.error };
  }
  const base = vb.base;
  let r;
  try {
    r = await fetchImpl(`${base}/updates?timeout=${timeout}`, {
      headers: agentHeaders(key), signal: AbortSignal.timeout((timeout + 10) * 1000),
    });
  } catch (e) {
    const detail = redactKey(e.message || e, key);
    setState({ lastPollAt: new Date().toISOString(), lastPollResult: `fetch failed: ${detail}` });
    return { ok: false, reason: "agent_fetch_failed", detail };
  }
  if (r.status === 409) { // one poll at a time; another cycle is running
    setState({ lastPollAt: new Date().toISOString(), lastPollResult: "already-polling (409)" });
    return { ok: false, reason: "already-polling", detail: "another agent poll is already running (409)" };
  }
  if (r.status === 401 || r.status === 403) {
    const detail = `WhatsApp Agent API ${r.status}: key rejected — WhatsApp Settings → Agents mein key regenerate karke yahan dobara paste karo`;
    setState({ lastPollAt: new Date().toISOString(), lastPollResult: detail, blocked: { at: new Date().toISOString(), error: detail } });
    store.log("whatsapp.agent.authFailed", { status: r.status });
    return { ok: false, reason: "agent_auth_failed", detail };
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const detail = redactKey(`WhatsApp Agent API ${r.status}: ${j?.error?.message || j?.message || JSON.stringify(j).slice(0, 200)}`, key);
    setState({ lastPollAt: new Date().toISOString(), lastPollResult: detail });
    return { ok: false, reason: "agent_fetch_failed", detail };
  }
  const allUpdates = parseAgentUpdates(j);
  // Cap per poll (hardening 2, mirrors webhook cap): a flooded batch
  // can never run unbounded commands (each "run" spends a request).
  // Truncated updates are NOT dedupe-claimed and the count is reported
  // honestly; the next poll picks up whatever the provider redelivers.
  const updates = allUpdates.slice(0, WHATSAPP_AGENT_MAX_UPDATES);
  const truncated = allUpdates.length - updates.length;
  const results = [];
  for (const u of updates) {
    // Missing id: dedupe on content hash so a redelivered update (30-day
    // retention) never runs its command twice (Helium defect).
    // BF-16: content-hash dedupe must not suppress a legitimately
    // repeated command ("status" again later). With a provider
    // timestamp, hash includes it (redelivery = same ts, repeat = new
    // ts). Without one, bucket by a short 2-minute window (redelivery
    // bursts land inside it; a human repeat after it runs — a 15-minute
    // bucket suppressed real repeats too long).
    const hashSeed = u.timestamp ? `${u.type}:${u.from}:${u.timestamp}:${u.text || ""}`
      : `${u.type}:${u.from}:${Math.floor(now() / 120000)}:${u.text || ""}`;
    const waId = u.id ? `agent:${u.id}`
      : `agent:hash:${createHash("sha256").update(hashSeed).digest("hex").slice(0, 24)}`;
    if (!claimDedupe(store, waId)) {
      results.push({ id: u.id, duplicate: true }); continue; // updates kept 30d; never run twice
    }
    const isText = u.type === "text" && typeof u.text === "string" && u.text.trim();
    store.insert("whatsappMessages", {
      waId, from: "creator", channel: "agent", type: u.type,
      text: isText ? u.text.slice(0, 2000) : `[${u.type}]`,
      allowed: true, signatureVerified: null, receivedAt: new Date().toISOString(),
    });
    trimLog(store, "whatsappMessages");
    store.log("whatsapp.agent.inbound", { type: u.type });
    let reply;
    try {
      if (isText) {
        if (/^(run|chalao|chala do|shuru karo)\b/i.test(u.text.trim())) {
          // Best-effort typing indicator before a long run; failure is silent.
          try {
            await fetchImpl(`${base}/statuses`, { method: "POST", headers: agentHeaders(key),
              body: JSON.stringify({ status: "typing", message_id: u.id }), signal: AbortSignal.timeout(5000) });
          } catch {}
        }
        reply = await handleCommand(engine, u.text, { env, runNextImpl });
      } else {
        reply = "◆ WAIS Studio: abhi sirf text commands chalte hain (status, quota, task code: …, run code, madad). Voice/photo baad mein.";
      }
    } catch (e) {
      // Per-update isolation: one bad command must not abort the whole poll
      // (remaining updates would be stranded and this update's dedupe key
      // already claimed). Reply honestly and keep processing the batch.
      reply = `◆ WAIS Studio: command run nahi ho saka — ${redactSecrets(e?.message || e).slice(0, 300)}`;
      store.log("whatsapp.agent.commandError", { error: redactSecrets(e?.message || e).slice(0, 300) });
    }
    const out = await agentSend(store, { key, text: reply, quotedId: u.id, fetchImpl, base });
    completeDedupe(store, waId);
    results.push({ id: u.id, type: u.type, replyStatus: out.status });
  }
  setState({ lastPollAt: new Date().toISOString(), blocked: null,
    lastPollResult: `ok: ${updates.length} update(s), ${results.filter((x) => !x.duplicate).length} processed${truncated ? `, ${truncated} truncated (cap ${WHATSAPP_AGENT_MAX_UPDATES}/poll)` : ""}` });
  return { ok: true, updates: updates.length, truncated, results };
}
