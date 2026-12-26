// Fix #4 — WhatsApp front door (2026-12-26). OFFICIAL route only: WhatsApp
// Business Platform Cloud API (Meta Graph API). Unofficial QR/linked-device
// bridges are NOT built: they violate WhatsApp terms and risk a permanent
// ban of Awais's number. Everything here works WITHOUT his number/token —
// webhook, command router, outbox, UI panel — and stays honest about what
// is missing: with no WHATSAPP_TOKEN/PHONE_NUMBER_ID, replies are recorded
// in the outbox as "not-configured", never fake-sent. Commands are
// deterministic code (zero model quota); only "run" spends a mission's
// normal one request, exactly like the Run-next button.
import { createHmac, timingSafeEqual } from "node:crypto";
import { FACTORIES, factoryBySlug } from "./config.js";
import { matchFactory } from "./voice.js";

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
  return {
    present, allowlistCount, missing,
    webhookPath: WHATSAPP_WEBHOOK_PATH,
    // "Configured" = can actually receive commands and send replies.
    configured: present.WHATSAPP_TOKEN && present.WHATSAPP_PHONE_NUMBER_ID && allowlistCount > 0,
    canSend: present.WHATSAPP_TOKEN && present.WHATSAPP_PHONE_NUMBER_ID,
    graphVersion: env.WHATSAPP_GRAPH_VERSION || "v21.0",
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
  "◆ Beast Factory — Main Office",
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
    : `◆ Beast Factory: ${all.length} missions (${Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(", ") || "none"})`;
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
    return ["◆ Aaj ki quota (Asia/Karachi din):",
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
    if (r.reason === "nothing_queued" || !r.mission) return `◆ ${factory ? factory + " mein " : ""}koi queued mission nahi. Pehle: task ${factory || "code"}: <kaam>`;
    const m = engine.store.get("missions", r.mission.id);
    return `◆ Mission ${m?.status || "blocked"} [${r.mission.factory}] "${r.mission.title}"\n${m?.blockedReason || r.detail || r.reason || ""}`;
  }
  return `Command samajh nahi aaya.\n\n${helpText()}`;
}

const trimLog = (store, coll, keep = 300) => {
  if (store.data[coll].length > keep) { store.data[coll] = store.data[coll].slice(-keep); store.save(); }
};

// Outbound: record FIRST (outbox), then send. No token/phone-id ->
// status "not-configured", visible in UI, never fake-sent. Graph errors
// recorded exactly (token never in the error text).
export async function sendWhatsAppText(store, { to, text, kind = "reply", missionId = null, env = process.env, fetchImpl = fetch }) {
  const cfg = whatsappConfig(env);
  const rec = store.insert("whatsappOutbox", {
    to: normalizeNumber(to), text: String(text).slice(0, 4096), kind, missionId,
    status: cfg.canSend ? "queued" : "not-configured",
    error: cfg.canSend ? null : `WhatsApp not configured: missing ${cfg.missing.join(", ")} — message recorded, NOT sent`,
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
    return store.update("whatsappOutbox", rec.id, { status: "sent", error: null, waMessageId: j?.messages?.[0]?.id || null });
  } catch (e) {
    const detail = String(e.message || e).split(String(env.WHATSAPP_TOKEN)).join("•••");
    return store.update("whatsappOutbox", rec.id, { status: "failed", error: detail.slice(0, 500) });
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
  const text = `${icon} [${mission.factory}] "${mission.title}" — ${event}` +
    (event === "done" && mission.evidence?.summary ? `\n${String(mission.evidence.summary).slice(0, 500)}` : "") +
    (event !== "done" && mission.blockedReason ? `\n${String(mission.blockedReason).slice(0, 500)}` : "");
  const out = [];
  for (const to of numbers) {
    if (store.all("whatsappOutbox", (o) => o.eventKey === eventKey && o.to === to).length) continue;
    const rec = await sendWhatsAppText(store, { to, text, kind: `mission-${event}`, missionId: mission.id, env, fetchImpl });
    out.push(store.update("whatsappOutbox", rec.id, { eventKey }));
  }
  return out;
}

// Full inbound processing (server calls this after signature check):
// log, dedupe by Meta message id, allowlist, route, reply via outbox.
export async function processInbound(engine, payload, { env = process.env, fetchImpl = fetch, runNextImpl = null, signatureVerified = null } = {}) {
  const store = engine.store;
  const { messages, ignored } = parseWebhook(payload);
  const results = [];
  for (const m of messages) {
    if (m.id && store.all("whatsappMessages", (x) => x.waId === m.id).length) {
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
    const reply = allowed
      ? await handleCommand(engine, m.text, { env, runNextImpl })
      : "◆ Beast Factory: ye number allowlist mein nahi hai. Owner se rabta karein.";
    const out = await sendWhatsAppText(store, { to: m.from, text: reply, kind: "reply", env, fetchImpl });
    results.push({ id: m.id, allowed, replyStatus: out.status });
  }
  return { processed: results.length, ignored, results };
}

// State for the control-room panel: names/booleans only, masked numbers,
// recent log. Never secret values.
export function whatsappPanelState(store, env = process.env) {
  const cfg = whatsappConfig(env);
  return {
    configured: cfg.configured, canSend: cfg.canSend, missing: cfg.missing,
    present: cfg.present, allowlistCount: cfg.allowlistCount, webhookPath: cfg.webhookPath,
    recentInbound: store.all("whatsappMessages").slice(-10).reverse()
      .map((m) => ({ at: m.createdAt, from: maskNumber(m.from), text: m.text, allowed: m.allowed, signatureVerified: m.signatureVerified })),
    recentOutbox: store.all("whatsappOutbox").slice(-10).reverse()
      .map((o) => ({ at: o.createdAt, to: maskNumber(o.to), text: o.text, status: o.status, kind: o.kind, error: o.error })),
    setupSteps: [
      "Meta for Developers par app banao + WhatsApp product add karo (WHATSAPP-SETUP.md)",
      "WhatsApp Business number register karo — WHATSAPP_PHONE_NUMBER_ID milega",
      "Permanent token (System User) banao — WHATSAPP_TOKEN",
      "App secret copy karo — WHATSAPP_APP_SECRET",
      "Apna verify token chuno — WHATSAPP_VERIFY_TOKEN (Meta webhook form mein wahi likho)",
      "Apna number allowlist mein dalo — WHATSAPP_ALLOWED_NUMBERS (country code ke saath)",
      "Meta webhook URL = is site ka /api/whatsapp/webhook, field: messages subscribe karo",
      "Ye sab Vercel env mein dalo, redeploy, phir WhatsApp se 'status' bhejo",
    ],
  };
}
