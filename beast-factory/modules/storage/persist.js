// Postgres persistence: load/refresh/save-coalesce/persist-with-merge/flush.
import { PostgresQuery } from "./query.js";
import { emptyState, normalizeState } from "./state.js";
import { mergeStates, clone, same } from "./merge.js";
import { STATE_KEY, MAX_CONFLICT_RETRIES, redactDbError, isDegradedDbError } from "./pg.js";
import { trimState, needsTrim } from "./cleanup.js";

export class PostgresPersist extends PostgresQuery {
  // Load remote document, merging any local/fallback edits onto it.
  // One SELECT on the happy path (was CREATE+INSERT+SELECT every cold
  // start — quota burn); create/seed only when the row/table is absent.
  loadFromDb() {
    if (!this.loadPromise) {
      const run = this.loadFromDbOnce().finally(() => {
        if (this.loadPromise === run) this.loadPromise = null; // never wipe a newer chained load
      });
      this.loadPromise = run;
    }
    return this.loadPromise;
  }
  async loadFromDbOnce() {
    let rows;
    try {
      rows = await this.query(`SELECT value, version FROM beast_store WHERE key = $1`, [STATE_KEY]);
    } catch (e) {
      // Only a genuinely missing beast_store table seeds; a broad
      // /does not exist|relation/ match masked schema drift (missing
      // column/function) as an empty store.
      const missingTable = e?.code === "42P01"
        || /relation\s+"?beast_store"?\s+does not exist/i.test(String(e?.message || ""));
      if (!missingTable) throw e;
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
    // In-app caps: trimmed in memory, so the next persist writes the
    // trimmed document instead of resurrecting SQL-side deletions.
    const loadTrim = trimState(this.data);
    if (loadTrim.trimmed) { this.data = loadTrim.data; this.lastTrim = loadTrim; }
    this.version = Number(rows[0].version);
    this.base = clone(remote);
    this.dirty = !same(this.data, remote);
    this.loaded = true;
    this.degraded = false; this.degradedReason = null; this.degradedKind = null; this.degradedFailures = 0;
    this.probeBackoffMs = this.probeMs;
    this.lastRefreshAt = this.now(); this.wroteSinceRefresh = false;
    this.writeFallback(true); // snapshot for a later quota cold start
    // writeFallback may have merged verified fallback-only edits into
    // data AFTER dirty was computed above; recompute against remote so
    // flush/persist land those edits instead of reporting success
    // while they never reach Postgres.
    this.dirty = !same(this.data, remote);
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
        const chained = this.refreshPromise.catch(() => {})
          .then(() => this.refreshOnce(true))
          .finally(() => {
            // Identity-guarded: an unguarded finally wiped a newer
            // chained refresh promise, allowing parallel refreshes.
            if (this.refreshPromise === chained) this.refreshPromise = null;
            this.refreshForceQueued = false;
          });
        this.refreshPromise = chained;
      }
      return this.refreshPromise;
    }
    const run = this.refreshOnce(force).finally(() => {
      if (this.refreshPromise === run) this.refreshPromise = null;
    });
    this.refreshPromise = run;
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
    // A verified snapshot may hold degraded edits from another instance
    // that this cache has not seen; merge before deciding clean.
    this.syncFallbackIntoCache();
    if (!this.dirty) return;
    if (this.degraded) {
      if (this.now() < this.nextProbeAt) { this.writeFallback(true); return; }
      try { await this.loadFromDb(); } catch (e) { if (isDegradedDbError(e) && this.degraded) { this.writeFallback(true); return; } throw e; }
      if (!this.dirty) return;
    }
    if (this.version === null) await this.ready();
    if (this.degraded) { this.writeFallback(true); return; }
    if (needsTrim(this.data)) { const t = trimState(this.data); if (t.trimmed) { this.data = t.data; this.lastTrim = t; } }
    let landedRounds = 0;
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
        // Bound snapshot rounds: a slow external write + heartbeat
        // mutations otherwise loop whole-document UPDATEs forever,
        // blocking the persist chain (T2 storage storm). Remaining
        // edits stay dirty; coalesce/flush persists them next round.
        if (++landedRounds >= 3) { this.save(); return; }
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
    // Fallback-only edits (this or another instance, degraded) must be
    // merged and marked dirty before flush can claim success.
    this.syncFallbackIntoCache();
    if (this.degraded && this.now() < this.nextProbeAt) { this.writeFallback(true); return; }
    // T2 live bug: workers/supervisor mutate state continuously; a
    // mutation landing during the awaited write re-set dirty with
    // lastError=null and flush threw generic "Postgres write did not
    // land" although the write DID land -> storage_wait pauses and
    // budget-extension burn. Re-persist bounded rounds; throw only on
    // a real persist error, with its redacted cause + diagnostics.
    for (let round = 0; round < 5 && (this.dirty || this.lastError); round++) {
      try { await this.persist(); this.lastError = null; this.lastPersistAt = this.now(); }
      catch (e) { this.lastError = e; break; }
      if (this.degraded) { this.writeFallback(true); return; }
    }
    if (this.degraded) { this.writeFallback(true); return; }
    if (this.dirty || this.lastError) {
      const cause = this.lastError ? redactDbError(this.lastError, this.databaseUrl) : "state kept changing during flush";
      throw new Error(`Postgres write failed: ${cause} (version=${this.version}, conflicts=${this.conflictCount || 0}, stateBytes=${this.stateBytes()})`);
    }
    this.lastError = null;
  }
  stateBytes() { try { return JSON.stringify(this.data).length; } catch { return -1; } }
}
