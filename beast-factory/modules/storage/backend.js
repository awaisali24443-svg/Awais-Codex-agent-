// M0 Storage — JSON store + Postgres whole-document store (Neon HTTP / Supabase pg)
// Phase 0 — data layer. JSON file store locally (atomic writes), same
// collections as schema.sql for Postgres. run_log is append-only.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync } from "node:fs";
// (renameSync also quarantines a corrupt store file — see constructor)
import { dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { redactSecrets } from "../security/backend.js";
// Static import (not dynamic) so Vercel's function bundler always traces
// and ships pg; a dynamic import that nft misses would only fail live.
import pg from "pg";

export const COLLECTIONS = ["clients", "projects", "missions", "runLog", "quotaLedger", "approvals", "checkpoints", "changeRequests", "skillStates", "whatsappMessages", "whatsappOutbox", "serviceRequests", "artifacts", "whatsappDedupe", "missionEvents", "idempotencyKeys", "deployments"];
// Growth caps (BF-14/audit): bounded collections trim oldest; missions/
// projects/quota are never auto-deleted (data loss worse than growth).
export const COLLECTION_CAPS = { checkpoints: 1000, artifacts: 1000, whatsappDedupe: 20000, serviceRequests: 1000, missionEvents: 5000, idempotencyKeys: 5000, deployments: 1000 };
export const emptyState = () => ({ ...Object.fromEntries(COLLECTIONS.map((c) => [c, []])), settings: { globalKeyHint: null, globalKeyCipher: null, globalModelId: null, factoryModels: {}, voice: null, factoryVoice: {}, whatsappAgentKeyHint: null, whatsappAgentKeyCipher: null, whatsappAgentState: null, circuitBreakers: {}, agentKeys: {} } });
const empty = emptyState;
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
export class Store {
  constructor(path) {
    this.kind = "json"; // NeonStore overrides to "postgres"
    this.path = path || null; // null = in-memory (tests)
    this.data = empty();
    if (this.path && existsSync(this.path)) {
      try {
        const raw = JSON.parse(readFileSync(this.path, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("store is not an object");
        this.data = normalizeState(raw);
      } catch {
        // Corrupt store (crash mid-write on ephemeral /tmp, truncated file):
        // quarantine it and start empty instead of 500-ing every request
        // until the next cold start. The corrupt copy is kept for inspection.
        try { renameSync(this.path, this.path + ".corrupt-" + Date.now()); } catch {}
        this.data = empty();
      }
    }
  }
  // Async lifecycle hooks — no-ops for JSON, real work in NeonStore.
  async ready() {}
  async refresh() {}
  async flush() {}
  save() {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`; // unique: two local processes sharing one tmp raced rename
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.path); // atomic: suspension mid-write cannot corrupt
  }
  insert(coll, rec) {
    // id/createdAt are store-owned: a caller record can never override them
    // (previously {...defaults, ...rec} let any rec silently forge a chosen
    // id or backdate createdAt, corrupting identity/merge invariants).
    const { id: _ignoredId, createdAt: _ignoredCreatedAt, ...rest } = rec || {};
    const r = { ...rest, id: randomUUID(), createdAt: new Date().toISOString() };
    this.data[coll].push(r);
    const cap = COLLECTION_CAPS[coll];
    if (cap && this.data[coll].length > cap) {
      // Dedupe eviction must not resurrect a replay: drop only EXPIRED
      // claims first (45d > Meta/agent redelivery windows); hard cap is
      // last resort and documented as the whole-doc ceiling.
      if (coll === "whatsappDedupe") this.data[coll] = pruneDedupe(this.data[coll]);
      if (this.data[coll].length > cap) this.data[coll] = this.data[coll].slice(-cap);
    }
    this.save(); return r; }
  get(coll, id) { return this.data[coll].find((r) => r.id === id) || null; }
  all(coll, filter = () => true) { return this.data[coll].filter(filter); }
  update(coll, id, patch) {
    const r = this.get(coll, id); if (!r) return null;
    const { id: _ignoredId, createdAt: _ignoredCreatedAt, ...rest } = patch || {}; // identity fields are immutable
    Object.assign(r, rest, { updatedAt: new Date().toISOString() }); this.save(); return r; }
  log(type, detail = {}) { // append-only audit trail
    const entry = { id: randomUUID(), at: new Date().toISOString(), type, ...detail };
    this.data.runLog.push(entry); if (this.data.runLog.length > 500) this.data.runLog = this.data.runLog.slice(-500); // cap (Helium)
    this.save(); return entry;
  }
}
// Quota day = Google free-tier day: resets midnight Pacific
// (America/Los_Angeles, DST-aware; ~13:00 PKT winter / 12:00 summer).
// Karachi-midnight accounting let Beast spend past Google's real reset.
export const today = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

// Postgres-backed store. Neon hosts use Neon's serverless HTTP API;
// every other Postgres host (Supabase pooler/direct included) uses the
// real `pg` wire driver — the Neon /sql endpoint does not exist there,
// so a Supabase DATABASE_URL through fetch could never connect.
// One row holds the whole state document as jsonb:
//   beast_store(key text PK, value jsonb, version bigint, updated_at)
// The engine/store API stays synchronous (in-memory cache); save() queues an
// async write-through persist and the HTTP layer awaits flush() before
// answering a mutating request, so a success response means the write landed.
//
// Concurrency: optimistic version check (UPDATE ... WHERE version = $n).
// On conflict (another serverless instance wrote first) we reload and MERGE:
// collections union by id, records changed locally since load win, untouched
// records take the remote version, settings merge per key. The app never
// deletes records, so union-merge cannot resurrect deleted data. Limits,
// honestly: two instances editing the SAME record at the same moment —
// last writer wins for that record; whole-document writes grow with state
// (voice-note audio included), fine at this scale, not a big-data design.

const STATE_KEY = "state";
const MAX_CONFLICT_RETRIES = 10;

export function neonEndpoint(databaseUrl) {
  const u = new URL(databaseUrl); // throws on garbage — caller surfaces it
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("DATABASE_URL must be a postgres:// connection string");
  return `https://${u.host}/sql`;
}

export function parseDatabaseUrl(databaseUrl) {
  const u = new URL(databaseUrl); // throws on garbage — caller surfaces it
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("DATABASE_URL must be a postgres:// connection string");
  return u;
}
// Driver pick is by host, never by guessing: only *.neon.tech speaks the
// Neon HTTP /sql protocol. Supabase (*.pooler.supabase.com:6543,
// db.*.supabase.co:5432) and any other Postgres need the pg driver.
export function databaseDriver(databaseUrl) {
  const host = parseDatabaseUrl(databaseUrl).hostname.toLowerCase();
  return host === "neon.tech" || host.endsWith(".neon.tech") ? "neon-http" : "pg";
}
// pg Pool config for non-Neon Postgres. Supabase requires TLS but its
// chain is not in Node's default trust store for direct hosts, so
// encryption is on with rejectUnauthorized:false (Supabase's own
// node-postgres guidance) unless the URL explicitly asks verify-full /
// verify-ca (honoured) or sslmode=disable (honoured). Prisma-only query
// params (pgbouncer=, connection_limit=) are stripped — pg would pass
// them to the server as unknown startup parameters and fail to connect.
export function pgPoolConfig(databaseUrl) {
  const u = parseDatabaseUrl(databaseUrl);
  const sslmode = (u.searchParams.get("sslmode") || "").toLowerCase();
  for (const k of ["sslmode", "pgbouncer", "connection_limit", "pool_timeout", "prepare_threshold", "uselibpqcompat"])
    u.searchParams.delete(k);
  const local = ["localhost", "127.0.0.1", "::1"].includes(u.hostname.toLowerCase());
  const ssl = sslmode === "disable" ? false
    : sslmode === "verify-full" || sslmode === "verify-ca" ? { rejectUnauthorized: true }
    : local && !sslmode ? false
    : { rejectUnauthorized: false };
  return {
    connectionString: u.toString(),
    ssl,
    max: 2, // whole-document store: more clients only multiply conflicts
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    query_timeout: 12000,
    statement_timeout: 10000,
    lock_timeout: 5000,
    idle_in_transaction_session_timeout: 10000,
    keepAlive: true,
    maxUses: 100,
    allowExitOnIdle: true,
  };
}

// Never let the connection string (or its password) reach logs/responses.
export function redactDbError(err, databaseUrl) {
  let msg = String(err?.message || err || "database error");
  if (databaseUrl) {
    msg = msg.split(databaseUrl).join("[DATABASE_URL]");
    try {
      const u = new URL(databaseUrl);
      if (u.password && decodeURIComponent(u.password).length >= 3) msg = msg.split(decodeURIComponent(u.password)).join("[redacted]");
      if (u.username && decodeURIComponent(u.username).length >= 3) msg = msg.split(decodeURIComponent(u.username)).join("[redacted]");
    } catch {}
  }
  return redactSecrets(msg).slice(0, 300);
}

// clone(undefined) must not throw: mergeRecord copies locally-DELETED
// fields (value undefined) — JSON.stringify(undefined) is undefined and
// JSON.parse(undefined) throws, which previously crashed the whole
// Postgres persist on such a merge.
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
// Key-order-insensitive equality: jsonb does not preserve key order, so a
// plain JSON.stringify compare reports false differences after a round-trip.
const canonical = (v) => Array.isArray(v) ? v.map(canonical)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

// Merge local edits (vs base = state as loaded) onto the newer remote state.
// BF-03: same-record concurrent edits merge FIELD by field, not whole
// record last-writer-wins. Arrays union, status is monotonic, counters
// take max, checkpoint/lease take the newer, quota dedupes by
// idempotencyKey (BF-02), WhatsApp dedupe by key (BF-04). Two claims on
// one mission: earlier claimedAt wins, loser sees token mismatch (BF-01).
// superseded ranks above verify: it is terminal, so an equal-timestamp
// merge must not resurrect a superseded verify-state duplicate. Done
// still wins explicitly in mergeRecord before rank is consulted.
const STATUS_RANK = { queued: 0, running: 1, blocked: 2, failed: 2, verify: 3, superseded: 4, done: 5 };
const PHASE_RANK = { released: 0, reserved: 1, dispatched: 2, spent: 3, failed: 3 };
function unionArrays(a, b) {
  const seen = new Set(), out = [];
  for (const x of [...(a || []), ...(b || [])]) {
    const k = x && typeof x === "object" && x.id ? `id:${x.id}` : JSON.stringify(canonical(x));
    if (!seen.has(k)) { seen.add(k); out.push(clone(x)); }
  }
  return out;
}
function mergeSubmission(l, r) {
  if (!l || !r) return clone(l || r || null);
  const rank = { planning: 0, planned: 1 };
  const winner = (rank[l.state] ?? 0) !== (rank[r.state] ?? 0)
    ? ((rank[l.state] ?? 0) > (rank[r.state] ?? 0) ? l : r)
    : (l.attempt || 0) !== (r.attempt || 0) ? ((l.attempt || 0) > (r.attempt || 0) ? l : r)
    : String(l.at || "") >= String(r.at || "") ? l : r;
  return { ...clone(winner), attempt: Math.max(l.attempt || 0, r.attempt || 0),
    maxAttempts: winner.maxAttempts || Math.max(l.maxAttempts || 0, r.maxAttempts || 0),
    firstAt: [l.firstAt, r.firstAt, l.at, r.at].filter(Boolean).sort()[0] || winner.at };
}
function mergeRecord(baseRec, localRec, remoteRec) {
  if (!baseRec) return clone(localRec);
  const out = clone(remoteRec);
  const keys = new Set([...Object.keys(baseRec), ...Object.keys(localRec), ...Object.keys(remoteRec)]);
  // Status first: lease merge below reads out.status, which must be the
  // MERGED status, not whichever side happened to be remote.
  if (keys.has("status")) { keys.delete("status"); keys.add("status"); }
  const orderedKeys = [...keys].sort((a, b) => (a === "status" ? -1 : b === "status" ? 1 : 0));
  for (const k of orderedKeys) {
    const b = baseRec[k], l = localRec[k], r = remoteRec[k];
    const localChanged = !same(l, b), remoteChanged = !same(r, b);
    if (!localChanged) continue;              // remote stands
    if (!remoteChanged) { out[k] = clone(l); continue; }
    if (same(l, r)) { out[k] = clone(l); continue; }
    // Both changed the same field differently:
    if (Array.isArray(l) && Array.isArray(r)) out[k] = unionArrays(r, l);
    else if (k === "status") {
      // BF-03 requeue: rank alone made blocked/failed/verify permanently
      // beat a newer queued (repair/requeue could never win a merge).
      // Newer statusAt (fallback updatedAt) wins; done is terminal and
      // never regresses. Equal timestamps fall back to rank.
      if (l === "done" || r === "done") out[k] = "done";
      else {
        const lt = String(localRec.statusAt || localRec.updatedAt || ""), rt = String(remoteRec.statusAt || remoteRec.updatedAt || "");
        out[k] = lt === rt ? ((STATUS_RANK[l] ?? 0) >= (STATUS_RANK[r] ?? 0) ? l : r) : (lt > rt ? l : r);
      }
    }
    else if (["requestCount", "attempts", "providerRetryCount", "workerRepairCount", "evaluatorIters"].includes(k)) out[k] = Math.max(l || 0, r || 0);
    else if (k === "submission") out[k] = mergeSubmission(l, r);
    else if (k === "nextRetryAt") out[k] = [l, r].filter(Boolean).sort().at(-1) || null;
    else if (k === "providerFailure" || k === "lastProviderFailure") out[k] = clone(String(l?.at || "") >= String(r?.at || "") ? l : r);
    else if (k === "checkpoint") out[k] = clone(String(l?.at || "") >= String(r?.at || "") ? l : r);
    else if (k === "lease") {
      if (!l || !r) {
        // Newer status wins above: a requeue/verify/blocked/done clears
        // the lease; only a running winner keeps a surviving lease.
        out[k] = clone(out.status === "running" ? (l || r) : null);
      } else if ((l.fence || 0) !== (r.fence || 0)) {
        out[k] = clone((l.fence || 0) > (r.fence || 0) ? l : r); // newer attempt fences older
      } else if ((l.claimedAt || 0) !== (r.claimedAt || 0)) {
        out[k] = clone((l.claimedAt || 0) < (r.claimedAt || 0) ? l : r); // same attempt: first claim wins
      } else {
        // Same claim: later heartbeat wins — including a deliberate
        // pause-shortened lease (heartbeatAt=now, expiresAt=now+5s),
        // which a stale 600s heartbeat must not resurrect.
        out[k] = clone((l.heartbeatAt || 0) >= (r.heartbeatAt || 0) ? l : r);
      }
    }
    else if (k === "orchestration" && l && r) out[k] = mergeOrchestration(l, r);
    else if (k === "updatedAt") out[k] = String(l) >= String(r) ? l : r;
    else out[k] = clone(String(localRec.updatedAt || "") >= String(remoteRec.updatedAt || "") ? l : r);
  }
  return out;
}

// Orchestration is ONE object field: wholesale updatedAt-wins let a stale
// supervisor window regress done steps to pending after reload (live
// preliminary chai 5/5 -> steps reset). Merge monotonically instead:
// done steps never regress, counters/rev take max, history unions,
// artifact bodies union by name+size (longer body kept per name+step).
const STEP_RANK = { pending: 0, running: 1, failed: 2, done: 3 };
const ORCH_RANK = { running: 0, awaiting_approval: 1, blocked: 2, done: 3 };
function mergeOrchestration(l, r) {
  const newer = String(l.finishedAt || "") >= String(r.finishedAt || "") ? l : r;
  const out = clone((l.rev || 0) >= (r.rev || 0) ? l : r);
  out.rev = Math.max(l.rev || 0, r.rev || 0);
  out.state = (ORCH_RANK[l.state] ?? 0) >= (ORCH_RANK[r.state] ?? 0) ? l.state : r.state;
  out.nextResumeAt = [l.nextResumeAt, r.nextResumeAt].filter(Boolean).sort().at(-1) || out.nextResumeAt || null;
  for (const f of ["modelCalls", "repairs", "activeMs", "resumeCount", "gateRepairRounds", "providerWaits"])
    out[f] = Math.max(l[f] || 0, r[f] || 0);
  out.history = unionArrays(r.history, l.history);
  out.skillsLoaded = [...new Set([...(r.skillsLoaded || []), ...(l.skillsLoaded || [])])];
  const byN = new Map();
  for (const st of [...(r.steps || []), ...(l.steps || [])]) {
    const prev = byN.get(st.n);
    if (!prev) { byN.set(st.n, clone(st)); continue; }
    const win = (STEP_RANK[st.status] ?? 0) > (STEP_RANK[prev.status] ?? 0) ? st
      : (STEP_RANK[st.status] ?? 0) < (STEP_RANK[prev.status] ?? 0) ? prev
      : (st.attempts || 0) >= (prev.attempts || 0) ? st : prev;
    const merged = clone(win);
    merged.attempts = Math.max(st.attempts || 0, prev.attempts || 0);
    merged.providerAttempts = Math.max(st.providerAttempts || 0, prev.providerAttempts || 0);
    const bodies = new Map();
    for (const b of [...(prev.artifactBodies || []), ...(st.artifactBodies || [])]) {
      const key = `${b.name}:${b.step || ""}`;
      if (!bodies.has(key) || String(b.content || "").length > String(bodies.get(key).content || "").length)
        bodies.set(key, clone(b));
    }
    merged.artifactBodies = [...bodies.values()];
    if (merged.status === "done") merged.error = null;
    byN.set(st.n, merged);
  }
  out.steps = [...byN.values()].sort((a, b) => a.n - b.n);
  if (out.state === "done") out.finishedAt = newer.finishedAt || out.finishedAt;
  return out;
}
function dedupeCollection(coll, rows) {
  const keyOf = coll === "quotaLedger" ? (r) => r.idempotencyKey
    : coll === "whatsappDedupe" ? (r) => r.key
    : coll === "idempotencyKeys" ? (r) => `${r.scope}:${r.key}` : null;
  if (!keyOf) return rows;
  const byKey = new Map(), out = [];
  for (const r of rows) {
    const k = keyOf(r);
    if (!k) { out.push(r); continue; }
    const prev = byKey.get(k);
    if (!prev) { byKey.set(k, r); out.push(r); }
    else if (coll === "whatsappDedupe") {
      const pt = String(prev.claimedAt || prev.createdAt || "9999"), rt = String(r.claimedAt || r.createdAt || "9999");
      if (rt < pt) Object.assign(prev, clone(r), { id: prev.id });
    }
    else if (coll === "idempotencyKeys") {
      const rank = { failed: 0, pending: 1, done: 2 };
      if ((rank[r.status] ?? 0) > (rank[prev.status] ?? 0)) Object.assign(prev, clone(r), { id: prev.id });
    }
    else if ((PHASE_RANK[r.status] ?? 0) > (PHASE_RANK[prev.status] ?? 0)) Object.assign(prev, clone(r), { id: prev.id });
  }
  return out;
}
export function mergeStates(base, local, remote) {
  const out = normalizeState(clone(remote));
  for (const coll of COLLECTIONS) {
    const baseById = new Map((base[coll] || []).map((r) => [r.id, r]));
    const outById = new Map(out[coll].map((r) => [r.id, r]));
    for (const rec of local[coll] || []) {
      const remoteRec = outById.get(rec.id);
      if (!remoteRec) { const c = clone(rec); out[coll].push(c); outById.set(rec.id, c); }
      else if (!same(rec, baseById.get(rec.id))) Object.assign(remoteRec, mergeRecord(baseById.get(rec.id), rec, remoteRec));
    }
    // Append-only history must never lose records in a merge: local cap
    // trimming (runLog 500, missionEvents/artifacts caps) previously
    // propagated as a deletion of the older remote history.
    const HISTORY = ["runLog", "missionEvents", "checkpoints", "artifacts", "deployments"];
    if (!HISTORY.includes(coll)) {
      const localIds = new Set((local[coll] || []).map((r) => r.id));
      out[coll] = out[coll].filter((rec) => localIds.has(rec.id) || !baseById.has(rec.id) || !same(rec, baseById.get(rec.id)));
    }
    out[coll] = dedupeCollection(coll, out[coll]);
    if (coll === "whatsappDedupe") out[coll] = pruneDedupe(out[coll]);
    const cap = COLLECTION_CAPS[coll];
    if (cap && out[coll].length > cap) out[coll] = out[coll].slice(-cap);
  }
  // Settings merge per SUB-key for object-valued settings (agentKeys,
  // factoryModels, factoryVoice, circuitBreakers, voice, whatsappAgentState):
  // two instances saving different agents' keys concurrently must both
  // survive — whole-object last-writer-wins silently dropped one key.
  // A locally deleted sub-key (agent key cleared) deletes; untouched
  // sub-keys keep the remote value.
  const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v);
  for (const k of new Set([...Object.keys(local.settings || {}), ...Object.keys(base.settings || {})])) {
    const l = local.settings?.[k], b = base.settings?.[k];
    if (same(l, b)) continue;
    if (isPlain(l) && (isPlain(b) || b == null) && isPlain(out.settings[k])) {
      const merged = { ...out.settings[k] };
      for (const sub of new Set([...Object.keys(l), ...Object.keys(b || {})])) {
        if (same(l[sub], b?.[sub])) continue; // untouched locally: remote stands
        if (l[sub] === undefined) delete merged[sub]; else merged[sub] = clone(l[sub]);
      }
      out.settings[k] = merged;
    } else out.settings[k] = clone(l);
  }
  return out;
}

// Neon quota exhaustion (HTTP 402 "exceeded the quota", live 2026-12-30)
// must not take the whole app down with 503 on every request. Degraded
// fallback: serve the in-memory cache (or the /tmp JSON snapshot on a
// cold instance), keep accepting writes into cache + fallback file, stop
// hammering the database (probe with backoff 60s -> 10m cap), and when quota
// returns MERGE fallback edits onto the remote document — never clobber
// it with the fallback state. Honest limit: fallback data lives on one
// serverless instance; a cold start during the outage starts from the
// snapshot if /tmp survived, else empty, and other instances do not see
// fallback writes until recovery merge. UI/health disclose degraded.
export const isQuotaDbError = (e) =>
  e?.status === 402 || /Postgres error 402|exceeded the quota|quota.*exceeded/i.test(String(e?.message || e || ""));
// Transient connectivity/pool failures get the same circuit-breaker as
// quota once we have a loaded cache or fallback snapshot. Auth/config
// errors deliberately do NOT degrade: hiding them would fake health.
export const isTransientDbError = (e) => {
  const code = String(e?.code || "");
  if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EPIPE",
    "08000", "08001", "08003", "08004", "08006", "53300", "57P01", "57P02", "57P03", "57014"].includes(code)) return true;
  return /Postgres unreachable|timeout exceeded when trying to connect|query read timeout|connection timeout|statement timeout|too many clients|cannot connect now|connection (?:terminated|reset|closed)|server closed the connection|getaddrinfo|socket hang up/i
    .test(String(e?.message || e || ""));
};
export const isDegradedDbError = (e) => isQuotaDbError(e) || isTransientDbError(e);

export class PostgresStore extends Store {
  // per-table shadow (strangler): see per-table.js, flag BEAST_PER_TABLE=shadow
  constructor(databaseUrl, { fetchImpl = fetch, fallbackPath = null, now = () => Date.now(),
    probeMs = 60000, refreshTtlMs = 4000, coalesceMs = 800, sleepImpl = null, random = Math.random,
    driver = null, pgPoolFactory = null, pgQueryImpl = null } = {}) {
    super(null);
    this.kind = "postgres";
    this.databaseUrl = databaseUrl;
    this.driver = driver || databaseDriver(databaseUrl); // validates URL
    this.endpoint = this.driver === "neon-http" ? neonEndpoint(databaseUrl) : null;
    this.fetchImpl = fetchImpl;
    this.pgPoolFactory = pgPoolFactory; // tests inject a fake pool
    this.pgQueryImpl = pgQueryImpl;     // tests inject (sql, params) => rows
    this.pgPool = null; this.pgPoolPromise = null;
    this.path = fallbackPath; // JSON fallback/snapshot file (Store.save)
    // Snapshot identity (host/db/user hash, never password): a shared
    // /tmp fallback from another DATABASE_URL must not be served/merged.
    try { const u = parseDatabaseUrl(databaseUrl);
      this.dbFingerprint = createHash("sha256").update(`${u.hostname}:${u.port}${u.pathname}:${decodeURIComponent(u.username || "")}`).digest("hex");
    } catch { this.dbFingerprint = null; }
    this.fallbackUsable = false; this.fallbackIdentityVerified = false;
    this.now = now;
    this.probeMs = probeMs; this.refreshTtlMs = refreshTtlMs; this.coalesceMs = coalesceMs; this.sleepImpl = sleepImpl; this.random = random; this.conflictCount = 0; this.lastConflictAt = null;
    this.version = null;      // row version our cache is based on
    this.base = emptyState(); // state as loaded/last persisted (merge base)
    this.dirty = false;       // local edits not yet landed in Postgres
    this.chain = Promise.resolve();
    this.lastError = null;
    this.initPromise = null;
    this.loaded = false;      // remote document loaded at least once
    this.degraded = false;    // quota fallback active
    this.degradedReason = null;
    this.nextProbeAt = 0;
    this.probeBackoffMs = probeMs;
    this.lastRefreshAt = 0;
    this.wroteSinceRefresh = false;
    this.saveTimer = null;
    this.lastFallbackWriteAt = 0;
    this.shadowBase = null; // last snapshot the per-table shadow confirmed
    this.shadowError = null; this.shadowResult = null;
    this.fallbackLoaded = false; this.fallbackMtime = null; this.fallbackSerialized = null;
    this.degradedKind = null; this.degradedFailures = 0;
    this.refreshPromise = null; this.refreshForceQueued = false;
    this.loadPromise = null; this.persistPromise = null;
  }

  status() {
    return { kind: this.kind, driver: this.driver, degraded: this.degraded,
      degradedKind: this.degraded ? this.degradedKind : null,
      failures: this.degradedFailures,
      reason: this.degraded ? this.degradedReason : null,
      nextProbeAt: this.degraded ? new Date(this.nextProbeAt).toISOString() : null };
  }

  canDegrade(err = null) {
    if (this.loaded) return true;
    // Quota proves the configured DB exists; serving disclosed empty
    // fallback is the established outage behaviour. A cold transient
    // failure may instead be a bad DATABASE_URL, so it needs a verified
    // snapshot for THIS database before health can claim degraded-ok.
    if (err && isQuotaDbError(err)) return Boolean(this.path);
    if (!this.path) return false;
    if (!this.fallbackUsable) this.readFallbackFile();
    return this.fallbackUsable && this.fallbackIdentityVerified;
  }
  enterDegraded(err) {
    if (!this.canDegrade(err)) return false;
    const kind = isQuotaDbError(err) ? "quota" : "transient";
    const t = this.now();
    // Concurrent failures while the breaker is open must not keep
    // pushing the probe out or rewriting the whole fallback document.
    if (this.degraded && t < this.nextProbeAt) {
      this.degradedReason = redactDbError(err, this.databaseUrl);
      this.degradedKind = kind; this.degradedFailures++;
      return true;
    }
    if (!this.degraded) this.probeBackoffMs = kind === "quota" ? this.probeMs : Math.min(15000, this.probeMs);
    this.degraded = true; this.degradedKind = kind; this.degradedFailures++;
    this.degradedReason = redactDbError(err, this.databaseUrl);
    this.nextProbeAt = t + this.probeBackoffMs;
    this.probeBackoffMs = Math.min(this.probeBackoffMs * 2, kind === "quota" ? 600000 : 300000);
    this.loadFallback();
    this.writeFallback(true); // preserve cache to disk before instance dies
    return true;
  }
  readFallbackFile() {
    if (!this.path || !existsSync(this.path)) return null;
    try {
      const metaPath = `${this.path}.meta.json`;
      if (existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8"));
        if (meta?.dbFingerprint && this.dbFingerprint && meta.dbFingerprint !== this.dbFingerprint) {
          this.fallbackUsable = false; this.fallbackIdentityVerified = false; this.fallbackSerialized = null; this.fallbackMtime = null;
          return null;
        }
      }
    } catch { return null; }
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const state = normalizeState(raw);
      try { this.fallbackMtime = statSync(this.path).mtimeMs; } catch {}
      this.fallbackSerialized = JSON.stringify(state);
      this.fallbackUsable = true;
      return state;
    } catch { return null; } // corrupt snapshot: never crash the fallback
  }
  loadFallback() {
    if (!this.path || !existsSync(this.path)) return;
    let mtime = 0;
    try { mtime = statSync(this.path).mtimeMs; } catch { return; }
    if (this.fallbackLoaded && mtime === this.fallbackMtime) return;
    const fileState = this.readFallbackFile();
    if (!fileState) return;
    this.fallbackLoaded = true; this.fallbackMtime = mtime;
    // MERGE the snapshot into the cache, never replace it: replacing lost
    // missions created locally before degradation was discovered
    // ("mission not found" on the next poll/run) and, in reverse, a stale
    // cache overwriting the file lost missions/history only in the file.
    const hadLocal = !same(this.data, this.base);
    this.data = mergeStates(this.base, this.data, fileState);
    if (!this.loaded && !hadLocal) this.base = clone(fileState);
    else if (!this.loaded) this.base = mergeStates(emptyState(), this.base, fileState);
  }
  writeFallback(force = false) {
    if (!this.path) return;
    const t = this.now();
    if (!force && t - this.lastFallbackWriteAt < 1000) return; // thinking saves are frequent
    this.lastFallbackWriteAt = t;
    // Union with whatever is already in the file first: a stale/empty
    // cache (cold instance, throttled refresh) must never overwrite the
    // snapshot and erase missions/history it simply had not seen.
    let mtime = null;
    try { mtime = statSync(this.path).mtimeMs; } catch {}
    if (mtime !== null && mtime !== this.fallbackMtime) {
      const fileState = this.readFallbackFile();
      if (fileState) this.data = mergeStates(this.base, this.data, fileState);
    }
    const serialized = JSON.stringify(this.data);
    if (serialized === this.fallbackSerialized && mtime !== null && this.fallbackIdentityVerified) return;
    try { super.save(); this.fallbackLoaded = true; this.fallbackUsable = true; this.fallbackIdentityVerified = true; this.fallbackSerialized = serialized;
      try { writeFileSync(`${this.path}.meta.json`, JSON.stringify({ dbFingerprint: this.dbFingerprint })); } catch {}
      try { this.fallbackMtime = statSync(this.path).mtimeMs; } catch {}
    } catch (e) { this.lastError = e; }
  }

  async pgPoolOnce() {
    if (this.pgPool) return this.pgPool;
    if (!this.pgPoolPromise) {
      this.pgPoolPromise = (async () => {
        let pool;
        if (this.pgPoolFactory) pool = await this.pgPoolFactory(pgPoolConfig(this.databaseUrl));
        else pool = new pg.Pool(pgPoolConfig(this.databaseUrl));
        // Idle-client errors must never crash the function instance.
        pool.on?.("error", (e) => { this.lastError = e; if (isTransientDbError(e)) this.enterDegraded(e); });
        this.pgPool = pool;
        return pool;
      })().catch((e) => { this.pgPoolPromise = null; throw e; });
    }
    return this.pgPoolPromise;
  }

  async close() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    const pool = this.pgPool; this.pgPool = null; this.pgPoolPromise = null;
    try { await pool?.end?.(); } catch {}
  }

  async query(sql, params = []) {
    if (this.driver === "pg") {
      try {
        if (this.pgQueryImpl) {
          const r = await this.pgQueryImpl(sql, params);
          return Array.isArray(r) ? r : (r?.rows || []);
        }
        const pool = await this.pgPoolOnce();
        const r = await pool.query(sql, params);
        return r?.rows || [];
      } catch (e) {
        const unreachable = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET"].includes(e?.code)
          || /timeout|unreachable|getaddrinfo|SSL connection|certificate/i.test(String(e?.message || ""));
        const err = new Error(`${unreachable ? "Postgres unreachable" : "Postgres error"}: ${redactDbError(e, this.databaseUrl)}`);
        err.code = e?.code; err.status = e?.status;
        if (isDegradedDbError(err) || isDegradedDbError(e)) this.enterDegraded(err);
        throw err;
      }
    }
    let res;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "Neon-Connection-String": this.databaseUrl },
        body: JSON.stringify({ query: sql, params }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      const err = new Error(`Postgres unreachable: ${redactDbError(e, this.databaseUrl)}`);
      err.code = e?.code; err.status = e?.status;
      this.enterDegraded(err);
      throw err;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(`Postgres error ${res.status}: ${redactDbError(data?.message || text, this.databaseUrl)}`);
      err.status = res.status;
      if (isDegradedDbError(err)) this.enterDegraded(err);
      throw err;
    }
    return data?.rows || [];
  }

  // Load remote document, merging any local/fallback edits onto it.
  // One SELECT on the happy path (was CREATE+INSERT+SELECT every cold
  // start — quota burn); create/seed only when the row/table is absent.
  loadFromDb() {
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDbOnce().finally(() => { this.loadPromise = null; });
    }
    return this.loadPromise;
  }
  async loadFromDbOnce() {
    let rows;
    try {
      rows = await this.query(`SELECT value, version FROM beast_store WHERE key = $1`, [STATE_KEY]);
    } catch (e) {
      if (!/does not exist|relation/i.test(e.message)) throw e;
      rows = [];
    }
    if (!rows.length) {
      await this.query(`CREATE TABLE IF NOT EXISTS beast_store (
        key text PRIMARY KEY, value jsonb NOT NULL,
        version bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now())`);
      await this.query(
        `INSERT INTO beast_store (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING`,
        [STATE_KEY, JSON.stringify(emptyState())]);
      rows = await this.query(`SELECT value, version FROM beast_store WHERE key = $1`, [STATE_KEY]);
      if (!rows.length) throw new Error("Postgres state row missing after seed");
    }
    const remote = normalizeState(rows[0].value);
    const hasLocalEdits = this.dirty || !same(this.data, this.base);
    this.data = hasLocalEdits ? mergeStates(this.base, this.data, remote) : remote;
    this.version = Number(rows[0].version);
    this.base = clone(remote);
    this.dirty = !same(this.data, remote);
    this.loaded = true;
    this.degraded = false; this.degradedReason = null; this.degradedKind = null; this.degradedFailures = 0;
    this.probeBackoffMs = this.probeMs;
    this.lastRefreshAt = this.now(); this.wroteSinceRefresh = false;
    this.writeFallback(true); // snapshot for a later quota cold start
  }

  ready() {
    if (this.loaded && !this.degraded) return Promise.resolve();
    if (this.degraded && this.now() < this.nextProbeAt) { this.loadFallback(); return Promise.resolve(); }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try { await this.loadFromDb(); }
        catch (e) {
          if (isDegradedDbError(e) && this.canDegrade(e)) { this.enterDegraded(e); this.loadFallback(); return; } // serve degraded, not 503
          throw e;
        }
      })().catch((e) => { this.initPromise = null; throw e; })
        .finally(() => { if (this.loaded || this.degraded) this.initPromise = null; });
    }
    return this.initPromise;
  }

  // Pull latest before a request, but cheaply: version-only check (was a
  // whole-document SELECT on EVERY request incl. 1s UI polls — main
  // quota/egress burn), throttled, and never flushing coalesced writes
  // just to poll. A write since last refresh (claim/quota arbitration
  // flushes first) always forces a real check.
  refresh(force = false) {
    if (this.refreshPromise) {
      if (!force) return this.refreshPromise;
      if (!this.refreshForceQueued) {
        this.refreshForceQueued = true;
        this.refreshPromise = this.refreshPromise.catch(() => {})
          .then(() => this.refreshOnce(true))
          .finally(() => { this.refreshPromise = null; this.refreshForceQueued = false; });
      }
      return this.refreshPromise;
    }
    this.refreshPromise = this.refreshOnce(force).finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }
  async refreshOnce(force = false) {
    if (this.degraded) {
      this.loadFallback(); // missions may have landed in the snapshot file
      if (this.now() < this.nextProbeAt) return;
      try { await this.loadFromDb(); if (this.dirty) await this.persist(); }
      catch (e) { this.lastError = e; if (isDegradedDbError(e)) this.enterDegraded(e); else throw e; }
      return;
    }
    await this.ready();
    if (this.degraded) return;
    const t = this.now();
    if (!force && t - this.lastRefreshAt < this.refreshTtlMs) return; // writes do not bypass cache: polls/supervisor share one version check
    let rows;
    try { rows = await this.query(`SELECT version FROM beast_store WHERE key = $1`, [STATE_KEY]); }
    catch (e) { if (isDegradedDbError(e) && this.degraded) return; throw e; } // degraded: serve cache
    this.lastRefreshAt = t; this.wroteSinceRefresh = false;
    if (!rows.length || Number(rows[0].version) === this.version) return;
    try { await this.loadFromDb(); }
    catch (e) { if (!(isDegradedDbError(e) && this.degraded)) throw e; }
  }

  save() { // sync API: mark dirty, coalesce burst into one UPDATE
    this.dirty = true;
    this.wroteSinceRefresh = true;
    if (this.degraded) { this.writeFallback(); return; }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persist().catch((e) => { this.lastError = e; });
    }, this.coalesceMs);
    this.saveTimer.unref?.();
  }

  persist() {
    // Serialize whole-document writes. Direct callers, coalesced saves,
    // heartbeat flushes and supervisor flushes previously raced the pool.
    const run = this.chain.then(() => this.persistOnce());
    this.chain = run.catch(() => {});
    this.persistPromise = run;
    return run.finally(() => { if (this.persistPromise === run) this.persistPromise = null; });
  }
  async persistOnce() {
    if (!this.dirty) return;
    if (this.degraded) {
      if (this.now() < this.nextProbeAt) { this.writeFallback(true); return; }
      try { await this.loadFromDb(); } catch (e) { if (isDegradedDbError(e) && this.degraded) { this.writeFallback(true); return; } throw e; }
      if (!this.dirty) return;
    }
    if (this.version === null) await this.ready();
    if (this.degraded) { this.writeFallback(true); return; }
    for (let attempt = 0; ; attempt++) {
      const snapshot = clone(this.data);
      let rows;
      try {
        rows = await this.query(
          `UPDATE beast_store SET value = $1::jsonb, version = version + 1, updated_at = now()
           WHERE key = $2 AND version = $3 RETURNING version`,
          [JSON.stringify(snapshot), STATE_KEY, this.version]);
      } catch (e) {
        if (isDegradedDbError(e) && this.degraded) { this.writeFallback(true); return; } // degraded, edits kept
        throw e;
      }
      if (rows.length) {
        if (process.env.BEAST_PER_TABLE === "shadow") {
          try { const { shadowSync } = await import("./per-table.js");
            // Diff against the last CONFIRMED shadow snapshot, not the
            // document base: a failed shadow previously advanced base
            // anyway, so those records were never re-sent and parity
            // could never pass. Failure keeps shadowBase -> next
            // persist retries the same diff (batched, quota-cheap).
            this.shadowResult = await shadowSync(this, this.shadowBase ?? this.base, snapshot);
            this.shadowBase = snapshot; this.shadowError = null;
          } catch (e) { this.shadowError = redactDbError(e, this.databaseUrl); } // shadow never breaks main write
        }
        this.version = Number(rows[0].version);
        this.base = snapshot;
        this.lastError = null;
        this.dirty = !same(this.data, snapshot); // mutated while writing?
        if (!this.dirty) return;
        continue;
      }
      // Version conflict: another instance wrote first. Reload + merge +
      // retry with jittered backoff. Immediate retries under poll/auto-
      // resume pressure exhausted 5 attempts live (round-3); bounded
      // backoff lets writers drain while merge stays monotonic.
      this.conflictCount = (this.conflictCount || 0) + 1;
      this.lastConflictAt = new Date(this.now()).toISOString();
      if (attempt >= MAX_CONFLICT_RETRIES)
        throw new Error("Postgres write conflict: state kept changing under us; retry the action");
      const fresh = await this.query(`SELECT value, version FROM beast_store WHERE key = $1`, [STATE_KEY]);
      if (!fresh.length) throw new Error("Postgres state row disappeared");
      this.data = mergeStates(this.base, this.data, fresh[0].value);
      this.version = Number(fresh[0].version);
      this.base = normalizeState(fresh[0].value);
      const delayMs = Math.min(500, 25 * (2 ** attempt)) + Math.floor((this.random?.() || 0) * 50);
      if (this.sleepImpl) await this.sleepImpl(delayMs);
      else await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  // Awaited by the HTTP layer before answering mutations. In degraded
  // mode success = cache + fallback file (disclosed), not a 503.
  async flush() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    await this.chain;
    if (this.degraded && this.now() < this.nextProbeAt) { this.writeFallback(true); return; }
    if (this.dirty || this.lastError) {
      await this.persist().catch((e) => { this.lastError = e; });
    }
    if (this.degraded) { this.writeFallback(true); return; }
    if (this.dirty) throw this.lastError || new Error("Postgres write did not land");
    this.lastError = null;
  }
}

// Back-compat name: existing imports/tests use NeonStore for any Postgres.
export const NeonStore = PostgresStore;
