// WhatsApp outbox, notifications, inbound processing (split from backend.js; backend.js re-exports).
import { redactSecrets } from "../security/backend.js";
import { normalizeNumber, allowedNumbers, isAllowed, maskNumber, whatsappConfig, parseWebhook } from "./config.js";
import { handleCommand } from "./commands.js";
import { claimDedupe, completeDedupe, trimLog } from "./dedupe.js";
import { resolveAgentKey, validateAgentBase, agentSend } from "./agent.js";
// Outbound: record FIRST (outbox), then send. No token/phone-id ->
// status "not-configured", visible in UI, never fake-sent. Graph errors
// recorded exactly (token never in the error text).
export async function sendWhatsAppText(store, { to, text, kind = "reply", missionId = null, eventKey = null, env = process.env, fetchImpl = fetch, existingId = null }) {
  const cfg = whatsappConfig(env);
  const existing = existingId ? store.get("whatsappOutbox", existingId) : null;
  const rec = existing
    ? store.update("whatsappOutbox", existing.id, { status: cfg.canSend ? "queued" : "not-configured", attempts: (existing.attempts || 1) + 1, nextRetryAt: null })
    : store.insert("whatsappOutbox", {
      to: normalizeNumber(to), text: redactSecrets(String(text), [env.WHATSAPP_TOKEN]).slice(0, 4096), kind, missionId, eventKey,
      status: cfg.canSend ? "queued" : "not-configured", attempts: 1, nextRetryAt: null,
      error: cfg.canSend ? null : `WhatsApp not configured: ${cfg.invalid.length ? `invalid shape ${cfg.invalid.join(", ")}` : `missing ${cfg.missing.join(", ")}`} — message recorded, NOT sent`,
      waMessageId: null,
    });
  trimLog(store, "whatsappOutbox");
  if (!cfg.canSend) return rec;
  try {
    const r = await fetchImpl(`https://graph.facebook.com/${cfg.graphVersion}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.WHATSAPP_TOKEN}` },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: rec.to, type: "text", text: { body: rec.text } }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Graph API ${r.status}: ${j?.error?.message || JSON.stringify(j).slice(0, 200)}`);
    return store.update("whatsappOutbox", rec.id, { status: "sent", error: null, nextRetryAt: null, waMessageId: j?.messages?.[0]?.id || null });
  } catch (e) {
    const detail = redactSecrets(e.message || e, [env.WHATSAPP_TOKEN]);
    const attempts = rec.attempts || 1;
    // BF-18 retry queue: failed sends retry with backoff (1m,5m,25m,2h),
    // driven by the agent-poll cron / retryFailedNotifications. After 5
    // attempts it stays failed, visible in the outbox — never fake-sent.
    const backoff = [60, 300, 1500, 7200][Math.min(attempts - 1, 3)] * 1000;
    return store.update("whatsappOutbox", rec.id, { status: "failed", error: detail.slice(0, 500),
      nextRetryAt: attempts >= 5 ? null : new Date(Date.now() + backoff).toISOString() });
  }
}

// Mission done/blocked/failed -> notify every allowlisted number. Deduped
// per mission+event+attempts+requests so replays/merges don't double-send.
// No allowlist -> nothing queued (honest: nobody to notify).
export async function notifyMissionEvent(store, mission, event, { env = process.env, fetchImpl = fetch } = {}) {
  if (!["done", "blocked", "failed"].includes(event)) return [];
  const numbers = allowedNumbers(env);
  if (!numbers.length) return [];
  const eventKey = `${mission.id}:${event}:${mission.attempts || 0}:${mission.requestCount || 0}`;
  const icon = event === "done" ? "✅" : "⛔";
  const text = redactSecrets(`${icon} [${mission.factory}] "${mission.title}" — ${event}` +
    (event === "done" && mission.evidence?.summary ? `\n${String(mission.evidence.summary).slice(0, 500)}` : "") +
    (event !== "done" && mission.blockedReason ? `\n${String(mission.blockedReason).slice(0, 500)}` : ""), [env.WHATSAPP_TOKEN]);
  const out = [];
  for (const to of numbers) {
    const prior = store.all("whatsappOutbox", (o) => o.eventKey === eventKey && o.to === to)[0];
    if (prior && prior.status === "failed" && (prior.attempts || 1) < 5) {
      out.push(await sendWhatsAppText(store, { to, text: prior.text, kind: prior.kind, missionId: mission.id, eventKey, env, fetchImpl, existingId: prior.id }));
      continue;
    }
    if (prior) continue;
    if (!claimDedupe(store, `notify:${eventKey}:${to}`)) continue;
    out.push(await sendWhatsAppText(store, { to, text, kind: `mission-${event}`, missionId: mission.id, eventKey, env, fetchImpl }));
  }
  return out;
}

// BF-18: drive due failed outbox retries (called from agent-poll cron).
const retryInFlight = new WeakSet(); // per-store: concurrent drivers in one process
export async function retryFailedNotifications(store, { env = process.env, fetchImpl = fetch, now = Date.now(), force = false } = {}) {
  // Concurrent retry claim guard: two drivers (poll cron + webhook +
  // /api/state) must not double-send. In-process WeakSet + per-record
  // retryClaim timestamp (stale after 2m, so a crashed claim frees).
  if (retryInFlight.has(store)) return [];
  retryInFlight.add(store);
  try {
    const due = store.all("whatsappOutbox", (o) => o.status === "failed" &&
      (o.attempts || 1) < 5 && (force || !o.nextRetryAt || Date.parse(o.nextRetryAt) <= now) &&
      !(o.retryClaim && now - Date.parse(o.retryClaim) < 120000));
    const out = [];
    for (const o of due) {
      store.update("whatsappOutbox", o.id, { retryClaim: new Date(now).toISOString() });
      if (o.channel === "agent") {
        const { key } = resolveAgentKey(store, env);
        if (!key) { store.update("whatsappOutbox", o.id, { retryClaim: null }); continue; }
        const vb = validateAgentBase(env);
        if (!vb.ok) { store.update("whatsappOutbox", o.id, { retryClaim: null, error: vb.error }); continue; }
        out.push(await agentSend(store, { key, text: o.text, kind: o.kind, fetchImpl, base: vb.base, existingId: o.id }));
      } else {
        const r = await sendWhatsAppText(store, { to: o.to, text: o.text, kind: o.kind, missionId: o.missionId, eventKey: o.eventKey, env, fetchImpl, existingId: o.id });
        out.push(store.update("whatsappOutbox", r.id, { retryClaim: null }));
      }
    }
    return out;
  } finally { retryInFlight.delete(store); }
}

// Full inbound processing (server calls this after signature check):
// log, dedupe by Meta message id, allowlist, route, reply via outbox.
export const WHATSAPP_WEBHOOK_MAX_MESSAGES = 20;
export async function processInbound(engine, payload, { env = process.env, fetchImpl = fetch, runNextImpl = null, signatureVerified = null } = {}) {
  const store = engine.store;
  const parsed = parseWebhook(payload);
  // Cap per payload: a flooded/batched webhook can never run unbounded
  // commands (each "run" spends a mission request).
  const messages = parsed.messages.slice(0, WHATSAPP_WEBHOOK_MAX_MESSAGES);
  const truncated = parsed.messages.length - messages.length;
  const ignored = parsed.ignored;
  const results = [];
  for (const m of messages) {
    if (m.id && !claimDedupe(store, `cloud:${m.id}`)) {
      results.push({ id: m.id, duplicate: true }); // Meta retries webhooks; never run a command twice
      continue;
    }
    const allowed = isAllowed(m.from, env);
    store.insert("whatsappMessages", {
      waId: m.id, from: m.from, text: m.text.slice(0, 2000), allowed, signatureVerified,
      receivedAt: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString(),
    });
    trimLog(store, "whatsappMessages");
    store.log("whatsapp.inbound", { from: maskNumber(m.from), allowed, signatureVerified });
    if (!allowed) {
      // Non-allowlisted senders are dropped WITHOUT reply: no data, no
      // confirmation the number is live, no outbox spam.
      if (m.id) completeDedupe(store, `cloud:${m.id}`);
      results.push({ id: m.id, allowed: false, dropped: true });
      continue;
    }
    let reply;
    try {
      reply = await handleCommand(engine, m.text, { env, runNextImpl });
    } catch (e) {
      // A throwing command (e.g. runNext blowing up) must NEVER lose the
      // inbound message: its dedupe key is already claimed, so a webhook
      // 500 + Meta retry would be swallowed as "duplicate" and the command
      // would vanish silently. Reply with the honest error instead.
      reply = `◆ WAIS Studio: command run nahi ho saka — ${redactSecrets(e?.message || e).slice(0, 300)}`;
      store.log("whatsapp.commandError", { from: maskNumber(m.from), error: redactSecrets(e?.message || e).slice(0, 300) });
    }
    const out = await sendWhatsAppText(store, { to: m.from, text: reply, kind: "reply", env, fetchImpl });
    if (m.id) completeDedupe(store, `cloud:${m.id}`);
    results.push({ id: m.id, allowed, replyStatus: out.status });
  }
  return { processed: results.length, ignored, truncated, results };
}
