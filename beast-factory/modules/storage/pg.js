// Postgres connection helpers: driver pick, pool config, error redaction/classification.
import { redactSecrets } from "../security/backend.js";
// Static import (not dynamic) so Vercel's function bundler always traces
// and ships pg; a dynamic import that nft misses would only fail live.
import pg from "pg";
export { pg };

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

export const STATE_KEY = "state";
export const MAX_CONFLICT_RETRIES = 10;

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
