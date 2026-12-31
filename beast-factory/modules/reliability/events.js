// Autonomy caps + append-only mission events + metrics.
import { redactSecrets } from "../security/backend.js";

export const AUTONOMY_CAPS = Object.freeze({
  maxSteps: 25,          // mission attempts/transitions budget (server-side)
  maxModelCalls: 6,      // provider ladder hard cap already; named here
  maxTokensPerMission: 120000, // estimate ceiling, objective+context capped lower
  maxCostUsdPerDay: null,      // env WAIS_DAILY_COST_CAP_USD; enforced vs estimateCostUsd ledger
  deadlineMs: 55000,     // one run invocation, inside 60s serverless window
  maxParallel: 3,        // running missions across the studio
  evaluatorIters: 3,     // verify-reject/repair rounds ceiling
});
export const estimateTokens = (text) => Math.ceil(String(text || "").length / 4);

// ---- mission_events (append-only trace) -----------------------------------
export function appendMissionEvent(store, missionId, type, detail = {}) {
  if (!store.data.missionEvents) store.data.missionEvents = [];
  const seq = store.data.missionEvents.filter((e) => e.missionId === missionId).length + 1;
  const clean = {};
  for (const [k, v] of Object.entries(detail || {}))
    clean[k] = typeof v === "string" ? redactSecrets(v).slice(0, 500) : v;
  return store.insert("missionEvents", { missionId, seq, type, ...clean });
}
export function missionMetrics(store) {
  const missions = store.all("missions");
  const events = store.data.missionEvents || [];
  const quota = store.all("quotaLedger", (q) => q.status !== "released");
  const done = missions.filter((m) => m.status === "done").length;
  const terminal = missions.filter((m) => ["done", "failed", "superseded"].includes(m.status)).length;
  const providerFailures = missions.filter((m) => m.lastProviderFailure || m.providerFailure);
  const countKind = (kind) => providerFailures.filter((m) => (m.lastProviderFailure || m.providerFailure)?.kind === kind).length;
  return {
    missions: missions.length, done, terminal,
    successRate: terminal ? Number((done / terminal).toFixed(3)) : null,
    events: events.length,
    modelRequests: quota.length,
    estTokens: quota.reduce((s, q) => s + (q.estTokens || 0), 0),
    estCostUsd: Number(quota.reduce((s, q) => s + (q.estCostUsd || 0), 0).toFixed(6)),
    provider429: countKind("429") + countKind("429-short"),
    provider503: countKind("503"),
    fallbacks: missions.filter((m) => m.autoRecovery || m.providerRecovery).length,
    approvals: store.all("approvals").length,
    githubPushes: store.all("projects", (p) => p.github?.commitSha).length,
    prsOpened: store.all("projects", (p) => p.github?.pr?.number).length,
  };
}
