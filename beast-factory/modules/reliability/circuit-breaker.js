// Per-model circuit breaker (state in settings, survives via doc merge).

// ---- per-model circuit breaker (research §2) ------------------------------
// 3 consecutive provider failures -> open 60s. State in settings so it
// survives serverless instances via the document merge. Success closes.
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_OPEN_MS = 60_000;
const breakers = (store) => (store.data.settings.circuitBreakers ||= {});
export function circuitState(store, modelId, now = Date.now()) {
  const b = breakers(store)[modelId];
  if (!b) return { open: false, failures: 0 };
  return { open: Boolean(b.openUntil && now < b.openUntil), failures: b.failures || 0, openUntil: b.openUntil || null };
}
export function recordProviderOutcome(store, modelId, ok, now = Date.now()) {
  if (!modelId) return null;
  const all = breakers(store);
  if (ok) { if (all[modelId]) { delete all[modelId]; store.save(); } return { open: false, failures: 0 }; }
  const b = all[modelId] || { failures: 0 };
  b.failures = (b.failures || 0) + 1;
  b.lastFailureAt = new Date(now).toISOString();
  if (b.failures >= CIRCUIT_FAILURE_THRESHOLD) b.openUntil = now + CIRCUIT_OPEN_MS;
  all[modelId] = b; store.save();
  return circuitState(store, modelId, now);
}
