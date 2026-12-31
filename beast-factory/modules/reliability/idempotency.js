// Idempotency keys (Stripe pattern) + cross-instance confirm gate.
import { createHash } from "node:crypto";
import { redactSecrets } from "../security/backend.js";

export const stableStringify = (v) => Array.isArray(v) ? `[${v.map(stableStringify).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null";
export const payloadHash = (v) => createHash("sha256").update(stableStringify(v)).digest("hex");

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
// Cross-instance gate (audit P1): claimIdempotency is synchronous (its
// HTTP callers use the result inline), so two instances can each insert
// a pending record for the same key before either write lands. Before
// executing the side effect the caller awaits this: flush our claim,
// refresh, then verify our record is the deterministic survivor
// (earliest createdAt, then id) among live records for scope+key.
// Loser: replay if the survivor finished with the same payload, else
// 409 in-flight/mismatch — the side effect must NOT run twice.
// Degraded storage (claim not durable) also refuses: 503 storage_wait.
export async function confirmIdempotency(store, claim, { now = Date.now() } = {}) {
  // No-key claim is { claimed: true, record: null }: the record is
  // legitimately null and must NOT fall through to the claim object
  // itself (claim?.record ?? claim did exactly that, so every keyless
  // mutation searched for key===undefined, found no survivor, and
  // 503'd storage_wait on a healthy local store).
  const record = claim && typeof claim === "object" && "record" in claim ? claim.record : claim;
  if (!record) return { claimed: true, record: null };
  const degraded = () => { const e = new Error("storage temporarily unavailable — idempotency claim was not durable, side effect not executed; retry after the storage probe");
    e.statusCode = 503; e.code = "storage_wait"; return e; };
  try { await store.flush?.(); } catch { throw degraded(); }
  if (store.degraded) throw degraded();
  try { await store.refresh?.(true); } catch { throw degraded(); }
  if (store.degraded) throw degraded();
  const live = store.all("idempotencyKeys", (r) => r.key === record.key && r.scope === record.scope
      && r.status !== "failed" && now - Date.parse(r.createdAt) < IDEMPOTENCY_TTL_MS
      && !(r.status === "pending" && now - Date.parse(r.createdAt) >= IDEMPOTENCY_PENDING_STALE_MS && r.id !== record.id))
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id)));
  const survivor = live[0];
  if (!survivor) throw degraded(); // our claim vanished in merge: not durable, do not execute
  if (survivor.id === record.id) return { claimed: true, record: survivor };
  if (survivor.payloadHash !== record.payloadHash) {
    const e = new Error("idempotency key reused with a different payload — use a new key for a new action");
    e.statusCode = 409; e.code = "idempotency_payload_mismatch"; throw e;
  }
  if (survivor.status === "done") return { claimed: false, replay: true, result: survivor.result, record: survivor };
  const e = new Error("same action already in flight (idempotency key) — wait for it to finish, do not retry yet");
  e.statusCode = 409; e.code = "idempotency_in_flight"; throw e;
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
