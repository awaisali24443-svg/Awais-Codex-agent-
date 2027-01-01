// PostgresStore: constructor + back-compat NeonStore alias. Behaviour lives
// in fallback.js / query.js / persist.js (linear class chain, see fallback.js).
import { createHash } from "node:crypto";
import { PostgresPersist } from "./persist.js";
import { emptyState } from "./state.js";
import { databaseDriver, neonEndpoint, parseDatabaseUrl } from "./pg.js";

export class PostgresStore extends PostgresPersist {
  // per-table shadow (strangler): see per-table.js, flag BEAST_PER_TABLE=shadow
  constructor(databaseUrl, { fetchImpl = fetch, fallbackPath = null, now = () => Date.now(),
    probeMs = 60000, refreshTtlMs = 4000, coalesceMs = 4000, sleepImpl = null, random = Math.random,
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
    this.fallbackPrimaryPath = null; this.fallbackIdentity = null; this.fallbackMeta = null;
    this.fallbackWriteTimer = null;
    this.degradedKind = null; this.degradedFailures = 0;
    this.refreshPromise = null; this.refreshForceQueued = false;
    this.loadPromise = null; this.persistPromise = null;
  }
}

// Back-compat name: existing imports/tests use NeonStore for any Postgres.
export const NeonStore = PostgresStore;
