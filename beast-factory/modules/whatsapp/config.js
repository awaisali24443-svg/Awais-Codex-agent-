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
