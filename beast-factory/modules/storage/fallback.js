// Degraded-mode fallback for PostgresStore: quota/transient circuit-breaker
// + /tmp JSON snapshot merge. Base class in the PostgresStore chain:
// PostgresFallback (this) -> PostgresQuery -> PostgresPersist -> PostgresStore.
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { Store } from "./store.js";
import { emptyState, normalizeState } from "./state.js";
import { mergeStates, clone, same } from "./merge.js";
import { isQuotaDbError, redactDbError } from "./pg.js";

export class PostgresFallback extends Store {
  status() {
    return { kind: this.kind, driver: this.driver, degraded: this.degraded,
      degradedKind: this.degraded ? this.degradedKind : null,
      failures: this.degradedFailures,
      reason: this.degraded ? this.degradedReason : null,
      nextProbeAt: this.degraded ? new Date(this.nextProbeAt).toISOString() : null,
      version: this.version ?? null, conflictCount: this.conflictCount || 0,
      stateBytes: typeof this.stateBytes === "function" ? this.stateBytes() : null,
      lastPersistAt: this.lastPersistAt ? new Date(this.lastPersistAt).toISOString() : null,
      lastError: this.lastError ? redactDbError(this.lastError, this.databaseUrl) : null };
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
    if (!this.degraded) this.probeBackoffMs = kind === "quota" ? Math.min(15000, this.probeMs) : Math.min(5000, this.probeMs); // Phase0: probe fast, pause never reads as forever
    this.degraded = true; this.degradedKind = kind; this.degradedFailures++;
    this.degradedReason = redactDbError(err, this.databaseUrl);
    this.nextProbeAt = t + this.probeBackoffMs;
    this.probeBackoffMs = Math.min(this.probeBackoffMs * 2, 60000); // cap 60s both kinds (was 600s/300s)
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
}
