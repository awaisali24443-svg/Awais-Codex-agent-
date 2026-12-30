// Reliability primitives from research round 2 (2026-12-27): bounded
// autonomy caps, idempotency keys for side effects, append-only mission
// events, per-model circuit breaker, quota/cost ledger summary, metrics.
// Whole-document store stays; these records live in collections so the
// versioned conditional write + merge in storage/backend.js protects them.
import { createHash } from "node:crypto";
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
export const stableStringify = (v) => Array.isArray(v) ? `[${v.map(stableStringify).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null";
export const payloadHash = (v) => createHash("sha256").update(stableStringify(v)).digest("hex");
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

// ---- idempotency keys (Stripe pattern, research §1) -----------------------
// Same key + same payload -> replay stored result. Same key + different
// payload -> 409. In-flight -> 409. Records retained 24h+.
export const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
// A pending claim older than this belongs to a killed invocation (the
// longest legitimate action fits the 60s serverless window + GitHub
// push); reclaim it instead of wedging the key for 24h.
export const IDEMPOTENCY_PENDING_STALE_MS = 180_000;
export function claimIdempotency(store, { key, scope, payload, now = Date.now() }) {
  if (!key) return { claimed: true, record: null };
  const rawKey = String(key);
  const cleanKey = rawKey.length > 200 ? `sha256:${payloadHash(rawKey)}` : rawKey;
  if (!store.data.idempotencyKeys) store.data.idempotencyKeys = [];
  const hash = payloadHash(payload ?? {});
  const existing = store.all("idempotencyKeys", (r) => r.key === cleanKey && r.scope === scope)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  const existingAge = now - Date.parse(existing?.createdAt);
  const stalePending = existing?.status === "pending" && existingAge >= IDEMPOTENCY_PENDING_STALE_MS;
  if (existing && existing.status !== "failed" && !stalePending && existingAge < IDEMPOTENCY_TTL_MS) {
    if (existing.payloadHash !== hash) {
      const e = new Error("idempotency key reused with a different payload — use a new key for a new action");
      e.statusCode = 409; e.code = "idempotency_payload_mismatch"; throw e;
    }
    if (existing.status === "done") return { claimed: false, replay: true, result: existing.result, record: existing };
    const e = new Error("same action already in flight (idempotency key) — wait for it to finish, do not retry yet");
    e.statusCode = 409; e.code = "idempotency_in_flight"; throw e;
  }
  const record = store.insert("idempotencyKeys", { key: cleanKey, scope, payloadHash: hash, status: "pending", result: null });
  return { claimed: true, record };
}
export function completeIdempotency(store, record, result) {
  if (!record) return null;
  // Result must be JSON-safe and secret-free; callers pass public shapes.
  const safe = JSON.parse(redactSecrets(JSON.stringify(result ?? null)));
  return store.update("idempotencyKeys", record.id, { status: "done", result: safe, completedAt: new Date().toISOString() });
}
export function failIdempotency(store, record, error) {
  if (!record) return null;
  // Failed side effect may be retried with the same key: mark failed and
  // expire immediately so the next claim starts fresh (never replay error
  // as success, never wedge the key for 24h).
  return store.update("idempotencyKeys", record.id, { status: "failed", error: redactSecrets(String(error?.message || error)).slice(0, 300), failedAt: new Date().toISOString() });
}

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
