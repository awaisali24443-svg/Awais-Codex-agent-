// Fix #4 — WhatsApp front door (2026-12-26). OFFICIAL route only: WhatsApp
// Business Platform Cloud API (Meta Graph API). Unofficial QR/linked-device
// bridges are NOT built: they violate WhatsApp terms and risk a permanent
// ban of Awais's number. Everything here works WITHOUT his number/token —
// webhook, command router, outbox, UI panel — and stays honest about what
// is missing: with no WHATSAPP_TOKEN/PHONE_NUMBER_ID, replies are recorded
// in the outbox as "not-configured", never fake-sent. Commands are
// deterministic code (zero model quota); only "run" spends a mission's
// normal one request, exactly like the Run-next button.
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { FACTORIES, factoryBySlug } from "../../src/config.js";
import { matchFactory } from "../voice/backend.js";
import { decryptSecret } from "../auth-vault/backend.js";
import { redactSecrets } from "../security/backend.js";

export const WHATSAPP_WEBHOOK_PATH = "/api/whatsapp/webhook";
export const WHATSAPP_ENV_NAMES = [
  "WHATSAPP_VERIFY_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_ALLOWED_NUMBERS",
];

// Numbers compare digits-only: "+92 300-1234567" === "923001234567".
export const normalizeNumber = (n) => String(n || "").replace(/\D/g, "");
export const allowedNumbers = (env = process.env) =>
  String(env.WHATSAPP_ALLOWED_NUMBERS || "").split(",").map(normalizeNumber).filter((n) => n.length >= 7);
export const isAllowed = (from, env = process.env) => {
  const n = normalizeNumber(from);
  return n.length >= 7 && allowedNumbers(env).includes(n);
};
// UI/state never shows a full number (screenshots): 923•••4567.
export const maskNumber = (n) => {
  const d = normalizeNumber(n);
  return d.length <= 6 ? "•••" : `${d.slice(0, 3)}•••${d.slice(-4)}`;
};

export function whatsappConfig(env = process.env) {
  const present = Object.fromEntries(WHATSAPP_ENV_NAMES.map((k) => [k, Boolean(String(env[k] || "").trim())]));
  const allowlistCount = allowedNumbers(env).length;
  const missing = WHATSAPP_ENV_NAMES.filter((k) => !present[k] || (k === "WHATSAPP_ALLOWED_NUMBERS" && allowlistCount === 0));
  // Shape validation (hardening 2): graph version + phone-number id are
  // interpolated into the Graph URL path — anything but the documented
  // shapes (vNN.N, digits only) is a config error, never a URL injection.
  const graphVersion = String(env.WHATSAPP_GRAPH_VERSION || "v21.0").trim();
  const invalid = [];
  if (!/^v\d{1,3}\.\d{1,3}$/.test(graphVersion)) invalid.push("WHATSAPP_GRAPH_VERSION");
  if (present.WHATSAPP_PHONE_NUMBER_ID && !/^\d{1,20}$/.test(String(env.WHATSAPP_PHONE_NUMBER_ID).trim()))
    invalid.push("WHATSAPP_PHONE_NUMBER_ID");
  const shapeOk = invalid.length === 0;
  return {
    present, allowlistCount, missing, invalid,
    webhookPath: WHATSAPP_WEBHOOK_PATH,
    // "Configured" = can actually receive commands and send replies.
    configured: shapeOk && present.WHATSAPP_TOKEN && present.WHATSAPP_PHONE_NUMBER_ID && allowlistCount > 0,
    canSend: shapeOk && present.WHATSAPP_TOKEN && present.WHATSAPP_PHONE_NUMBER_ID,
    graphVersion: shapeOk ? graphVersion : "v21.0",
  };
}

// Meta signs webhook POSTs: X-Hub-Signature-256: sha256=<hmac of raw body
// with the app secret>. Verified only when WHATSAPP_APP_SECRET is set;
// when unset the caller records signatureVerified:null honestly.
export function verifySignature(rawBody, header, appSecret) {
  if (!appSecret) return null;
  const given = String(header || "").replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/i.test(given)) return false;
  const want = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(given.toLowerCase()), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Cloud API webhook payload -> flat inbound text messages. Statuses
// (sent/delivered/read receipts) and non-text types are counted, ignored.
export function parseWebhook(payload) {
  const messages = [];
  let ignored = 0;
  for (const entry of payload?.entry || [])
    for (const change of entry?.changes || []) {
      const v = change?.value || {};
      for (const m of v.messages || []) {
        if (m.type === "text" && typeof m.text?.body === "string")
          messages.push({ from: normalizeNumber(m.from), id: m.id || null, text: m.text.body, timestamp: m.timestamp || null });
        else ignored++;
      }
      ignored += (v.statuses || []).length;
    }
  return { messages, ignored };
}

export const helpText = () => [
  "◆ WAIS Studio — Main Office (owner-only control channel, not a public assistant)",
  "Commands (quota-free, sirf run mission ki 1 request leta hai):",
  "• status / hal — sab factories ka haal",
  "• status code — aik factory ka haal",
  "• factories — 10 factories ki list",
  "• quota — aaj ki model quota",
  "• task code: <kaam> — mission banao (factory badal sakte ho)",
  "• run code / chalao code — agla mission chalao",
  "• help / madad — ye list",
].join("\n");

const statusLine = (m) => `• [${m.factory}] ${m.title} — ${m.status}${m.status === "blocked" && m.blockedReason ? `: ${String(m.blockedReason).slice(0, 120)}` : ""}`;

export function statusText(engine, factory = null) {
  const all = engine.store.all("missions", (m) => !factory || m.factory === factory);
  const counts = {};
  for (const m of all) counts[m.status] = (counts[m.status] || 0) + 1;
  const active = all.filter((m) => ["queued", "running", "verify", "blocked", "failed"].includes(m.status)).slice(-10);
  const head = factory
    ? `◆ ${factoryBySlug(factory)?.name || factory}: ${all.length} missions (${Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(", ") || "none"})`
    : `◆ WAIS Studio: ${all.length} missions (${Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(", ") || "none"})`;
  return [head, ...(active.length ? active.map(statusLine) : ["Koi active mission nahi."])].join("\n");
}

// Deterministic command router. Returns reply text; "run" delegates to the
// injected runNext (workers.js) so this module stays quota-honest and
// testable. Throws only on programmer error — user errors become replies.
export async function handleCommand(engine, rawText, { env = process.env, runNextImpl = null } = {}) {
  const text = String(rawText || "").trim();
  const t = text.toLowerCase();
  if (!t || /^(help|madad|menu|\?|salam|salaam|assalam|hello|hi|hey)\b/.test(t)) return helpText();
  if (/^(factories|factory list|factoryan)\b/.test(t))
    return ["◆ 10 Factories:", ...FACTORIES.map((f) => {
      const n = engine.store.all("missions", (m) => m.factory === f.slug && ["queued", "running", "verify"].includes(m.status)).length;
      return `• ${f.slug} — ${f.name}${n ? ` (${n} active)` : ""}`;
    })].join("\n");
  if (/^(quota|limit|limits)\b/.test(t))
    return ["◆ Aaj ki quota (Google Pacific din, reset ~1pm PKT):",
      ...engine.quotaMeters().map((q) => `• ${q.label}: ${q.used}/${q.budget.toLocaleString()} used, ${q.remaining.toLocaleString()} left`)].join("\n");
  if (/^(status|hal|haal|report|kya hua)\b/.test(t) || /\b(status|hal|haal)\s*$/.test(t))
    return statusText(engine, matchFactory(t));
  const task = text.match(/^(?:task|kaam|mission)\s+([^:]{1,40}):\s*(.+)$/is);
  if (task) {
    const factory = matchFactory(task[1]) || (factoryBySlug(task[1].trim().toLowerCase()) ? task[1].trim().toLowerCase() : null);
    if (!factory) return `Factory samajh nahi aayi: "${task[1].trim()}". Misal: task code: clinic app banao\n\n${helpText()}`;
    const objective = task[2].trim().slice(0, 4000);
    const title = objective.length > 100 ? objective.slice(0, 97) + "…" : objective;
    try {
      const r = engine.createMission({ factory, title, objective, context: "Created via WhatsApp front door." });
      return r.deduplicated
        ? `◆ Ye mission pehle se hai [${factory}] "${r.mission.title}" — ${r.mission.status}. Dobara nahi banaya.`
        : `◆ Mission ban gaya [${factory}] "${r.mission.title}" — queued. Chalane ke liye: run ${factory}`;
    } catch (e) { return `Mission nahi bana: ${e.message}`; }
  }
  if (/^(run|chalao|chala do|shuru karo)\b/.test(t)) {
    const factory = matchFactory(t.replace(/^(run|chalao|chala do|shuru karo)\b/, ""));
    if (!runNextImpl) return "Run abhi available nahi hai is deployment par.";
    const r = await runNextImpl(engine, { factory, env });
    if (r.ok) return `◆ Mission verify mein hai [${r.mission.factory}] "${r.mission.title}"\n${r.evidence?.summary || ""}\nControl room mein Verify & close karna baqi hai.`;
    if (r.reason === "antigravity_running") return `◆ Antigravity sandbox chal raha hai [${r.mission?.factory || factory || ""}] — background polling jaari hai, quota sirf 1 request. Thodi dair baad: status`;
    if (r.reason === "queue_empty" || !r.mission) return `◆ ${factory ? factory + " mein " : ""}koi queued mission nahi. Pehle: task ${factory || "code"}: <kaam>`;
    const m = engine.store.get("missions", r.mission.id);
    return `◆ Mission ${m?.status || "blocked"} [${r.mission.factory}] "${r.mission.title}"\n${m?.blockedReason || r.detail || r.reason || ""}`;
  }
  return `Command samajh nahi aaya.\n\n${helpText()}`;
}

// BF-04: dedupe lives in its own collection (cap 5000, merge-union by
// key), separate from the 300-entry display history — an old signed
// webhook replay can never become processable again after trimming.
// Check+insert is one synchronous mutation; cross-instance merge unions.
export function claimDedupe(store, key, { ttlMs = 45 * 24 * 3600 * 1000, now = Date.now() } = {}) {
  if (!key) return true;
  const existing = store.all("whatsappDedupe", (d) => d.key === key)[0];
  if (existing) {
    const exp = existing.expiresAt ? Date.parse(existing.expiresAt)
      : Date.parse(existing.claimedAt || existing.createdAt || "") + ttlMs;
    const stalePending = existing.state === "pending" && now - Date.parse(existing.claimedAt || "") > 120000;
    if (!(exp <= now) && !stalePending) return false;
    store.update("whatsappDedupe", existing.id, { state: "pending", claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString() });
    return true; // expired, or crashed-before-complete: reprocess, never lose the task
  }
  store.insert("whatsappDedupe", { key, state: "pending", claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString() });
  return true;
}
export function completeDedupe(store, key) { const d = store.all("whatsappDedupe", (x) => x.key === key)[0]; if (d) store.update("whatsappDedupe", d.id, { state: "done", completedAt: new Date().toISOString() }); }
const trimLog = (store, coll, keep = 300) => {
  if (store.data[coll].length > keep) { store.data[coll] = store.data[coll].slice(-keep); store.save(); }
};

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

// State for the control-room panel: names/booleans only, masked numbers,
// recent log. Never secret values.
export function whatsappPanelState(store, env = process.env) {
  const cfg = whatsappConfig(env);
  return {
    agent: agentPanelState(store, env),
    configured: cfg.configured, canSend: cfg.canSend, missing: cfg.missing, invalid: cfg.invalid,
    present: cfg.present, allowlistCount: cfg.allowlistCount, webhookPath: cfg.webhookPath,
    recentInbound: store.all("whatsappMessages").slice(-10).reverse()
      .map((m) => ({ at: m.createdAt, from: m.channel === "agent" ? "creator (agent)" : maskNumber(m.from), text: m.text, allowed: m.allowed, signatureVerified: m.signatureVerified, channel: m.channel || "cloud" })),
    recentOutbox: store.all("whatsappOutbox").slice(-10).reverse()
      .map((o) => ({ at: o.createdAt, to: o.channel === "agent" ? "creator (agent)" : maskNumber(o.to), text: o.text, status: o.status, kind: o.kind, error: o.error, channel: o.channel || "cloud" })),
    setupSteps: [
      "Create an app on Meta for Developers and add the WhatsApp product (WHATSAPP-SETUP.md)",
      "Register a WhatsApp Business number — you get WHATSAPP_PHONE_NUMBER_ID",
      "Create a permanent token (System User) — WHATSAPP_TOKEN",
      "Copy the app secret — WHATSAPP_APP_SECRET",
      "Choose your verify token — WHATSAPP_VERIFY_TOKEN (enter the same value in the Meta webhook form)",
      "Add your number to the allowlist — WHATSAPP_ALLOWED_NUMBERS (with country code)",
      "Meta webhook URL = this site's /api/whatsapp/webhook; subscribe to the messages field",
      "Put all of these in Vercel env, redeploy, then send 'status' from WhatsApp",
    ],
  };
}

// ---- WhatsApp Personal Agents API (Settings -> Agents, late 2026) --------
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

async function agentSend(store, { key, text, quotedId = null, kind = "reply", fetchImpl, base, existingId = null }) {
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
