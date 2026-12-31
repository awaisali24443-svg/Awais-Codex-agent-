// WhatsApp panel state (split from backend.js; backend.js re-exports).
import { maskNumber, whatsappConfig } from "./config.js";
import { agentPanelState } from "./agent.js";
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
