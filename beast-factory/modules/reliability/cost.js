// Cost planning estimate + daily/task cost caps + cost ledgers.

// ---- cost cap --------------------------------------------------------------
// Planning estimate ONLY (not billing, not a price quote): free-tier use
// costs $0, but a $0 ledger made WAIS_DAILY_COST_CAP_USD a dead claim that
// could never trip. Default $0.0001/1k tokens ($0.10/1M) is a conservative
// non-zero planning rate; override with WAIS_EST_COST_PER_1K_TOKENS_USD
// (set 0 only if you also accept the cap can never trip).
export function estimateCostUsd(estTokens, env = process.env) {
  const tokens = Math.max(0, Number(estTokens) || 0);
  if (!tokens) return 0;
  const raw = Number(env.WAIS_EST_COST_PER_1K_TOKENS_USD);
  const ratePer1k = Number.isFinite(raw) && raw >= 0 ? raw : 0.0001;
  if (!ratePer1k) return 0;
  return Math.max(0.000001, Number(((tokens / 1000) * ratePer1k).toFixed(6)));
}
export function dailyCostCapUsd(env = process.env) {
  const n = Number(env.WAIS_DAILY_COST_CAP_USD);
  return Number.isFinite(n) && n > 0 ? n : null;
}
// Rule 8 (final plan): EVERY task has a hard cost cap — not only when an
// env var happens to be set. Default $0.05 planning-estimate per root task
// (~500k tokens at the default rate); WAIS_TASK_COST_CAP_USD overrides.
// Invalid/zero values fall back to the default: the cap cannot be
// accidentally switched off by a typo.
export const DEFAULT_TASK_COST_CAP_USD = 0.05;
export function taskCostCapUsd(env = process.env) {
  const n = Number(env.WAIS_TASK_COST_CAP_USD);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TASK_COST_CAP_USD;
}
// Whole root task = root mission + its orchestration children.
export function costLedgerForTask(store, mission) {
  const rootId = mission?.rootMissionId || mission?.parentMissionId || mission?.id;
  const ids = new Set(store.all("missions",
    (m) => m.id === rootId || m.rootMissionId === rootId || m.parentMissionId === rootId).map((m) => m.id));
  ids.add(mission?.id);
  const seen = new Set();
  const rows = store.all("quotaLedger", (q) => ids.has(q.missionId) && q.status !== "released")
    .filter((q) => { const k = q.idempotencyKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; });
  return { rootId, requests: rows.length, estTokens: rows.reduce((s, q) => s + (q.estTokens || 0), 0),
    estCostUsd: Number(rows.reduce((s, q) => s + (q.estCostUsd || 0), 0).toFixed(6)) };
}
export function costLedgerToday(store, day) {
  const seen = new Set();
  const rows = store.all("quotaLedger", (q) => q.day === day && q.status !== "released")
    .filter((q) => { const k = q.idempotencyKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; });
  return { requests: rows.length, estTokens: rows.reduce((s, q) => s + (q.estTokens || 0), 0),
    estCostUsd: Number(rows.reduce((s, q) => s + (q.estCostUsd || 0), 0).toFixed(6)) };
}
