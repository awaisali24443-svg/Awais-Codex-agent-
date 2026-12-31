// Shim — implementation split into config.js / commands.js / dedupe.js /
// messaging.js / panel.js / agent.js.
export { WHATSAPP_WEBHOOK_PATH, WHATSAPP_ENV_NAMES, normalizeNumber, allowedNumbers,
  isAllowed, maskNumber, whatsappConfig, verifySignature, parseWebhook } from "./config.js";
export { helpText, statusText, handleCommand } from "./commands.js";
export { claimDedupe, completeDedupe } from "./dedupe.js";
export { sendWhatsAppText, notifyMissionEvent, retryFailedNotifications,
  WHATSAPP_WEBHOOK_MAX_MESSAGES, processInbound } from "./messaging.js";
export { whatsappPanelState } from "./panel.js";
export { WHATSAPP_AGENT_BASE, WHATSAPP_AGENT_MAX_UPDATES, resolveAgentKey,
  agentPanelState, validateAgentBase, parseAgentUpdates, pollWhatsAppAgent } from "./agent.js";
