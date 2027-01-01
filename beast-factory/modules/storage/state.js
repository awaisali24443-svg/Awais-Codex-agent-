// Storage state shape: collections, caps, normalization, quota day.
export const COLLECTIONS = ["clients", "projects", "missions", "runLog", "quotaLedger", "approvals", "checkpoints", "changeRequests", "skillStates", "whatsappMessages", "whatsappOutbox", "serviceRequests", "artifacts", "whatsappDedupe", "missionEvents", "idempotencyKeys", "deployments", "appRecords"];
// Growth caps (BF-14/audit): bounded collections trim oldest; missions/
// projects/quota are never auto-deleted (data loss worse than growth).
export const COLLECTION_CAPS = { checkpoints: 200, artifacts: 300, whatsappDedupe: 5000, serviceRequests: 500, missionEvents: 1000, idempotencyKeys: 1000, deployments: 200, appRecords: 5000, runLog: 500 };
export const emptyState = () => ({ ...Object.fromEntries(COLLECTIONS.map((c) => [c, []])), settings: { globalKeyHint: null, globalKeyCipher: null, globalModelId: null, factoryModels: {}, voice: null, factoryVoice: {}, whatsappAgentKeyHint: null, whatsappAgentKeyCipher: null, whatsappAgentState: null, circuitBreakers: {}, agentKeys: {} } });
export const empty = emptyState;
// Coerce any loaded document (JSON file or Postgres jsonb) into full shape.
export function normalizeState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty();
  const data = { ...empty(), ...raw, settings: { ...empty().settings, ...(raw.settings || {}) } };
  for (const c of COLLECTIONS) if (!Array.isArray(data[c])) data[c] = [];
  return data;
}

export const DEDUPE_TTL_MS = 45 * 24 * 3600 * 1000;
export function pruneDedupe(rows, now = Date.now()) {
  return (rows || []).filter((r) => {
    const exp = r.expiresAt ? Date.parse(r.expiresAt) : (r.claimedAt || r.createdAt ? Date.parse(r.claimedAt || r.createdAt) + DEDUPE_TTL_MS : Infinity);
    return !(exp <= now);
  });
}
// Quota day = Google free-tier day: resets midnight Pacific
// (America/Los_Angeles, DST-aware; ~13:00 PKT winter / 12:00 summer).
// Karachi-midnight accounting let Beast spend past Google's real reset.
export const today = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
