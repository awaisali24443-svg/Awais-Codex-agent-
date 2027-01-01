// Idempotency keys (Stripe pattern) + cross-instance confirm gate.
import { createHash, randomUUID } from "node:crypto";
import { redactSecrets } from "../security/backend.js";

export const stableStringify = (v) => Array.isArray(v) ? `[${v.map(stableStringify).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null";
export const payloadHash = (v) => createHash("sha256").update(stableStringify(v)).digest("hex");

// ---- idempotency keys (Stripe pattern, research §1) -----------------------
// Same key + same payload -> replay stored result. Same key + different
// payload -> 409. In-flight -> 409. Records retained 24h+.
export const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
// A pending claim whose last activity (claim, then confirm/heartbeat
// renewal) is older than this belongs to a killed invocation (the
// longest legitimate action fits the 60s serverless window + GitHub
// push); reclaim it instead of wedging the key for 24h. Reclaiming is
// only safe because the stale owner can no longer confirm (below):
// its delayed confirm finds the reclaimer's live/done record and
// replays or 409s instead of executing a second time.
export const IDEMPOTENCY_PENDING_STALE_MS = 180_000;

const parseTs = (v) => {
  if (v == null || v === "") return null; // absent, not corrupt
  const t = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? t : NaN; // present but unparseable = corrupt
};
// Latest trustworthy activity stamp. Any present-but-corrupt stamp makes
// the record corrupt (NaN): callers fail closed (treat as live) instead
// of letting NaN ages bypass the stale/TTL checks and insert a duplicate
// claim beside a record whose age is unknown.
function activityTs(r) {
  let latest = null;
  for (const v of [r.createdAt, r.confirmedAt]) {
    const t = parseTs(v);
    if (Number.isNaN(t)) return NaN;
    if (t != null) latest = latest == null ? t : Math.max(latest, t);
  }
  return latest ?? NaN;
}
function doneTs(r) {
  let latest = null;
  for (const v of [r.createdAt, r.completedAt]) {
    const t = parseTs(v);
    if (Number.isNaN(t)) return NaN;
    if (t != null) latest = latest == null ? t : Math.max(latest, t);
  }
  return latest ?? NaN;
}
// "liveDone" | "livePending" | "stalePending" | "expiredDone" | "failed".
// Corrupt/future stamps and unknown statuses are live (fail closed):
// blocking a retry is recoverable, a duplicate side effect is not.
function classify(r, now) {
  if (r.status === "failed") return "failed";
  if (r.status === "done") {
    const t = doneTs(r);
    return Number.isNaN(t) || now - t < IDEMPOTENCY_TTL_MS ? "liveDone" : "expiredDone";
  }
  const t = activityTs(r);
  return Number.isNaN(t) || now - t < IDEMPOTENCY_PENDING_STALE_MS ? "livePending" : "stalePending";
}
// Deterministic survivor order: earliest createdAt, corrupt stamps first
// (fail closed — a corrupt record blocks rather than being leapfrogged),
// then id.
const bySurvivor = (a, b) => {
  const ta = parseTs(a.createdAt), tb = parseTs(b.createdAt);
  const ka = ta == null || Number.isNaN(ta) ? -Infinity : ta;
  const kb = tb == null || Number.isNaN(tb) ? -Infinity : tb;
  return ka - kb || String(a.id).localeCompare(String(b.id));
};
const mismatchError = () => { const e = new Error("idempotency key reused with a different payload — use a new key for a new action");
  e.statusCode = 409; e.code = "idempotency_payload_mismatch"; return e; };
const inFlightError = () => { const e = new Error("same action already in flight (idempotency key) — wait for it to finish, do not retry yet");
  e.statusCode = 409; e.code = "idempotency_in_flight"; return e; };
const staleClaimError = () => { const e = new Error("idempotency claim expired before confirmation — side effect not executed; retry with the same key to re-claim");
  e.statusCode = 409; e.code = "idempotency_claim_stale"; return e; };

export function claimIdempotency(store, { key, scope, payload, now = Date.now() }) {
  if (!key) return { claimed: true, record: null, claimToken: null };
  const rawKey = String(key);
  const cleanKey = rawKey.length > 200 ? `sha256:${payloadHash(rawKey)}` : rawKey;
  if (!store.data.idempotencyKeys) store.data.idempotencyKeys = [];
  const hash = payloadHash(payload ?? {});
  // Consider EVERY record for scope+key, not just the latest: a stale
  // pending record sitting beside a live done record must replay the
  // done result, never insert a fresh claim that re-executes it.
  const records = store.all("idempotencyKeys", (r) => r.key === cleanKey && r.scope === scope)
    .map((r) => ({ r, cls: classify(r, now) })).sort((a, b) => bySurvivor(a.r, b.r));
  const done = records.find((x) => x.cls === "liveDone")?.r;
  if (done) {
    if (done.payloadHash !== hash) throw mismatchError();
    return { claimed: false, replay: true, result: done.result, record: { ...done }, claimToken: null };
  }
  const pending = records.find((x) => x.cls === "livePending")?.r;
  if (pending) {
    if (pending.payloadHash !== hash) throw mismatchError();
    throw inFlightError();
  }
  // Only stale-pending / failed / TTL-expired records remain: reclaim.
  // The fencing token identifies THIS claim across merges (storage merge
  // may collapse scope+key rows keeping another row's id); confirm and
  // complete/fail check it, so a superseded owner cannot execute or
  // overwrite the reclaimer's outcome. The returned record is a snapshot
  // so a later in-place merge cannot rewrite the caller's token/stamps.
  const claimToken = randomUUID();
  const record = store.insert("idempotencyKeys", { key: cleanKey, scope, payloadHash: hash, status: "pending", result: null,
    claimToken, claimExpiresAt: new Date(now + IDEMPOTENCY_PENDING_STALE_MS).toISOString() });
  return { claimed: true, record: { ...record }, claimToken };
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
//
// Stale-claim fencing (bugfix4-07): our own record gets NO exemption
// from stale-pending exclusion. If confirmation was delayed past the
// stale window, another instance may already have reclaimed the key
// and executed; exempting our record made it the earliest survivor and
// executed again. Now a stale own claim either replays the reclaimer's
// done result, 409s in-flight against its live claim, or — when nobody
// reclaimed — 409s idempotency_claim_stale so the caller retries with
// the same key and re-claims through the normal path. A winning confirm
// renews the claim (confirmedAt = now, flushed + refreshed + rechecked)
// so the stale window runs from execution start, not claim time; call
// heartbeatIdempotency during any side effect that may approach the
// window, and stop if it throws/replays (ownership was lost).
export async function confirmIdempotency(store, claim, { now = Date.now() } = {}) {
  // No-key claim is { claimed: true, record: null }: the record is
  // legitimately null and must NOT fall through to the claim object
  // itself (claim?.record ?? claim did exactly that, so every keyless
  // mutation searched for key===undefined, found no survivor, and
  // 503'd storage_wait on a healthy local store).
  const record = claim && typeof claim === "object" && "record" in claim ? claim.record : claim;
  if (!record) return { claimed: true, record: null, claimToken: null };
  const claimToken = (claim && typeof claim === "object" ? claim.claimToken : null) ?? record.claimToken ?? null;
  // Ownership is the fencing token when either side has one; legacy
  // tokenless claims (pre-fencing records) fall back to record id. A row
  // whose token was overwritten by a merge collapse is NOT ours even if
  // it kept our id.
  const isOwn = (r) => claimToken || r.claimToken
    ? Boolean(claimToken) && r.claimToken === claimToken
    : r.id === record.id;
  const degraded = () => { const e = new Error("storage temporarily unavailable — idempotency claim was not durable, side effect not executed; retry after the storage probe");
    e.statusCode = 503; e.code = "storage_wait"; return e; };
  const syncGate = async () => {
    try { await store.flush?.(); } catch { throw degraded(); }
    if (store.degraded) throw degraded();
    try { await store.refresh?.(true); } catch { throw degraded(); }
    if (store.degraded) throw degraded();
  };
  await syncGate();
  // Round 0 decides; a win renews + flushes + refreshes and round 1
  // re-decides, so a reclaimer that appeared while our renewal was in
  // flight still stops us before the side effect runs.
  for (let round = 0; round < 2; round++) {
    const records = store.all("idempotencyKeys", (r) => r.key === record.key && r.scope === record.scope);
    const live = records.filter((r) => ["liveDone", "livePending"].includes(classify(r, now))).sort(bySurvivor);
    const survivor = live[0];
    if (!survivor) {
      // No live record: our claim vanished in merge (not durable — do
      // not execute), or it is stale/failed/TTL-expired and must be
      // re-claimed via claimIdempotency rather than executed on an
      // expired claim that a reclaimer may be about to take.
      if (!records.some(isOwn)) throw degraded();
      throw staleClaimError();
    }
    if (!isOwn(survivor)) {
      if (survivor.payloadHash !== record.payloadHash) throw mismatchError();
      if (survivor.status === "done") return { claimed: false, replay: true, result: survivor.result, record: { ...survivor }, claimToken: null };
      throw inFlightError();
    }
    if (survivor.status === "done") // already executed (e.g. double confirm): replay, never re-run
      return { claimed: false, replay: true, result: survivor.result, record: { ...survivor }, claimToken: null };
    if (survivor.status !== "pending") throw inFlightError(); // unknown status: fail closed
    if (round === 1) return { claimed: true, record: { ...survivor }, claimToken };
    const renewed = store.update("idempotencyKeys", survivor.id, {
      confirmedAt: new Date(now).toISOString(),
      claimExpiresAt: new Date(now + IDEMPOTENCY_PENDING_STALE_MS).toISOString(),
    });
    if (!renewed) throw degraded();
    await syncGate();
  }
  throw degraded(); // unreachable: round 1 always returns or throws
}
// Renew ownership during a long side effect. Same gate as confirm: if
// it throws or returns replay, ownership was lost — abort the side
// effect; completing afterwards is fenced off below regardless.
export async function heartbeatIdempotency(store, claim, opts) {
  return confirmIdempotency(store, claim, opts);
}
// Beat well inside the stale window so one slow flush/refresh round
// cannot let a live claim look abandoned.
export const IDEMPOTENCY_HEARTBEAT_MS = Math.floor(IDEMPOTENCY_PENDING_STALE_MS / 3);
// Run a long side effect (model run, pipeline, GitHub push — anything
// that may approach IDEMPOTENCY_PENDING_STALE_MS) under periodic claim
// renewal (integration-4). Without this, a >180s execution looks like a
// killed invocation: another instance reclaims the key and re-executes.
// Ownership loss (replay / in-flight / mismatch / stale) is fatal and
// rethrown after fn settles — the caller must not completeIdempotency
// (fenced anyway) and a same-key retry replays the reclaimer's result.
// A transient storage_wait beat is NOT fatal: failing the claim then
// would reopen the key and duplicate a side effect that already ran;
// the next beat retries renewal. Keyless claims just run fn.
export async function withIdempotencyHeartbeat(store, claim, fn, { intervalMs = IDEMPOTENCY_HEARTBEAT_MS } = {}) {
  const record = claim && typeof claim === "object" && "record" in claim ? claim.record : claim;
  if (!record) return fn();
  let lost = null, beating = null, stopped = false;
  const beat = () => {
    if (stopped || lost || beating) return;
    beating = heartbeatIdempotency(store, claim)
      .then((r) => { if (r?.replay) { const e = inFlightError(); e.code = "idempotency_ownership_lost"; lost = e; } })
      .catch((e) => { if (e?.code !== "storage_wait") lost = e; })
      .finally(() => { beating = null; });
  };
  beat(); if (beating) await beating; // immediate first beat, awaited: near-stale claim renewed before fn
  if (lost) throw lost;
  const timer = setInterval(beat, Math.max(10, intervalMs));
  timer.unref?.();
  try {
    const out = await fn();
    stopped = true; clearInterval(timer);
    if (beating) await beating;
    if (lost) throw lost;
    return out;
  } finally { stopped = true; clearInterval(timer); }
}
// Terminal transitions are fenced: only the current pending owner may
// complete/fail its claim. A stale owner finishing late cannot
// overwrite the reclaimer's done result, and its fail cannot reopen a
// done key for a third execution. Returns the stored record, or null
// when the caller no longer owns a pending claim.
function fencedTerminal(store, record, patch) {
  if (!record) return null;
  const current = store.get?.("idempotencyKeys", record.id)
    ?? store.all("idempotencyKeys", (r) => r.id === record.id)[0] ?? null;
  if (!current) return null;
  if (current.status === "done" || current.status === "failed") return current;
  if (current.status !== "pending") return null;
  const callerToken = record.claimToken ?? null;
  if ((callerToken || current.claimToken) && callerToken !== current.claimToken) return null;
  return store.update("idempotencyKeys", current.id, patch);
}
export function completeIdempotency(store, record, result, { now = Date.now() } = {}) {
  if (!record) return null;
  // A reclaiming claim that already completed supersedes this owner:
  // recording our (earlier-created) row as done would make future
  // replays return the stale execution's result instead of the
  // reclaimer's. Mark our row failed (ignored by claim/confirm) and
  // report null — our result was not recorded.
  const current = store.get?.("idempotencyKeys", record.id)
    ?? store.all("idempotencyKeys", (r) => r.id === record.id)[0] ?? null;
  if (current?.status === "pending"
      && !((record.claimToken || current.claimToken) && record.claimToken !== current.claimToken)) {
    const winner = store.all("idempotencyKeys", (r) => r.key === current.key && r.scope === current.scope
      && r.id !== current.id && classify(r, now) === "liveDone")[0];
    if (winner) {
      store.update("idempotencyKeys", current.id, { status: "failed",
        error: "superseded: reclaiming claim already completed", failedAt: new Date(now).toISOString() });
      return null;
    }
  }
  // Result must be JSON-safe and secret-free; callers pass public shapes.
  const safe = JSON.parse(redactSecrets(JSON.stringify(result ?? null)));
  return fencedTerminal(store, record, { status: "done", result: safe, completedAt: new Date(now).toISOString() });
}
export function failIdempotency(store, record, error) {
  if (!record) return null;
  // Failed side effect may be retried with the same key: mark failed and
  // expire immediately so the next claim starts fresh (never replay error
  // as success, never wedge the key for 24h).
  return fencedTerminal(store, record, { status: "failed", error: redactSecrets(String(error?.message || error)).slice(0, 300), failedAt: new Date().toISOString() });
}
