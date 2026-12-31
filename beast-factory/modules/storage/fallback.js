// Degraded-mode fallback for PostgresStore: quota/transient circuit-breaker
// + /tmp JSON snapshot merge. Base class in the PostgresStore chain:
// PostgresFallback (this) -> PostgresQuery -> PostgresPersist -> PostgresStore.
//
// Snapshot identity (bugfix4-08): a fallback file is only ever merged or
// served when its .meta.json dbFingerprint matches THIS database. Missing/
// corrupt meta = unverified (legacy snapshot): fail closed, never serve or
// merge it, and never overwrite/claim it — writes go to a fingerprint-
// specific sibling file instead, so another database's snapshot (or a
// legacy one) is preserved untouched and this DB still gets a snapshot.
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { Store } from "./store.js";
import { normalizeState } from "./state.js";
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
      fallbackIdentity: this.fallbackIdentity || null,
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
    // (Quota path still never merges an unverified/foreign snapshot:
    // loadFallback/writeFallback enforce fingerprint identity.)
    if (err && isQuotaDbError(err)) return Boolean(this.path);
    if (!this.path) return false;
    let mtime = null;
    try { mtime = statSync(this.path).mtimeMs; } catch {}
    if (!this.fallbackUsable || mtime !== this.fallbackMtime) this.readFallbackFile();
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
  // Identity of the snapshot at `path` relative to this database:
  // verified (meta fingerprint matches) | foreign (meta names another DB)
  // | unverified (snapshot/meta present but ownership unprovable: missing
  // or corrupt meta, no fingerprint, or our own fingerprint unknown)
  // | absent (no snapshot and no meta).
  fallbackIdentityFor(path) {
    const snapshotExists = existsSync(path);
    const metaPath = `${path}.meta.json`;
    const metaExists = existsSync(metaPath);
    let meta = null;
    if (metaExists) {
      try { const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
      } catch { meta = null; }
    }
    const fp = meta?.dbFingerprint || null;
    if (fp && this.dbFingerprint && fp === this.dbFingerprint)
      return { identity: "verified", meta, snapshotExists };
    if (fp && this.dbFingerprint && fp !== this.dbFingerprint)
      return { identity: "foreign", meta, snapshotExists };
    if (!snapshotExists && !metaExists)
      return { identity: "absent", meta: null, snapshotExists };
    return { identity: "unverified", meta, snapshotExists };
  }
  // Point this.path at a snapshot file we may safely read/write: the
  // configured path when it is ours or absent; otherwise a fingerprint-
  // specific sibling, leaving the foreign/unverified file untouched.
  // Returns false when no safe file exists (sibling also foreign/
  // unverified, or our fingerprint is unknown) — caller must not
  // merge, serve, or overwrite anything then.
  resolveFallbackPath() {
    if (!this.path) return false;
    if (!this.fallbackPrimaryPath) this.fallbackPrimaryPath = this.path;
    const cur = this.fallbackIdentityFor(this.path);
    this.fallbackIdentity = cur.identity; this.fallbackMeta = cur.meta;
    if (cur.identity === "verified" || cur.identity === "absent") return true;
    if (!this.dbFingerprint) {
      this.fallbackUsable = false; this.fallbackIdentityVerified = false;
      return false;
    }
    const sibling = `${this.fallbackPrimaryPath}.${this.dbFingerprint.slice(0, 16)}`;
    if (sibling === this.path) {
      this.fallbackUsable = false; this.fallbackIdentityVerified = false;
      return false;
    }
    const sib = this.fallbackIdentityFor(sibling);
    if (sib.identity !== "verified" && sib.identity !== "absent") {
      this.fallbackIdentity = sib.identity; this.fallbackMeta = sib.meta;
      this.fallbackUsable = false; this.fallbackIdentityVerified = false;
      return false;
    }
    this.path = sibling;
    this.fallbackIdentity = sib.identity; this.fallbackMeta = sib.meta;
    this.fallbackLoaded = false; this.fallbackMtime = null; this.fallbackSerialized = null;
    this.fallbackUsable = false;
    this.fallbackIdentityVerified = sib.identity === "verified";
    return true;
  }
  readFallbackFile() {
    if (!this.path) return null;
    if (!this.resolveFallbackPath()) return null;
    if (!existsSync(this.path)) {
      this.fallbackUsable = false; this.fallbackSerialized = null; this.fallbackMtime = null;
      this.fallbackIdentityVerified = this.fallbackIdentity === "verified";
      return null;
    }
    // Post-resolve the file is verified or absent; absent handled above.
    // Anything else (race: file swapped under us) fails closed.
    if (this.fallbackIdentity !== "verified") {
      this.fallbackUsable = false; this.fallbackIdentityVerified = false;
      return null;
    }
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("fallback snapshot is not an object");
      // Re-check identity after the read: snapshot+meta are not written
      // atomically as a pair, so a swap mid-read must not be served.
      if (this.fallbackIdentityFor(this.path).identity !== "verified") {
        this.fallbackUsable = false; this.fallbackIdentityVerified = false;
        return null;
      }
      const state = normalizeState(raw);
      try { this.fallbackMtime = statSync(this.path).mtimeMs; } catch {}
      this.fallbackSerialized = JSON.stringify(state);
      this.fallbackUsable = true;
      this.fallbackIdentityVerified = true; // meta match proves ownership (cold degrade)
      return state;
    } catch {
      // Corrupt snapshot content: identity is proven but nothing is
      // usable. Never crash the fallback, never serve partial state.
      this.fallbackUsable = false; this.fallbackIdentityVerified = true;
      this.fallbackSerialized = null;
      try { this.fallbackMtime = statSync(this.path).mtimeMs; } catch {}
      return null;
    }
  }
  loadFallback() {
    if (!this.path) return;
    if (!this.resolveFallbackPath()) return;
    if (!existsSync(this.path)) return;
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
    const unpersisted = Boolean(this.fallbackMeta?.unpersisted);
    this.data = mergeStates(this.base, this.data, fileState);
    if (!this.loaded && !hadLocal && !unpersisted) {
      // Clean snapshot of DB state: it becomes the merge base, so a
      // later recovery load replaces it with fresher remote state
      // instead of resurrecting stale records/settings.
      this.base = clone(fileState);
    }
    // Otherwise base stays the last DB-synced state (empty on a cold
    // instance): snapshot/local edits are unpersisted relative to it,
    // so recovery must merge them onto remote, never discard them.
    if (!same(this.data, this.base)) this.dirty = true;
  }
  // Merge a newer verified snapshot (e.g. degraded edits written by
  // another instance of THIS database) into the cache. Called before
  // persist/flush decide there is nothing to write, so flush can never
  // report success while fallback-only edits never reach Postgres.
  syncFallbackIntoCache() {
    if (!this.path) return;
    if (!this.resolveFallbackPath()) return;
    if (!existsSync(this.path)) return;
    let mtime = null;
    try { mtime = statSync(this.path).mtimeMs; } catch { return; }
    if (this.fallbackLoaded && mtime === this.fallbackMtime) return;
    this.loadFallback();
  }
  writeFallback(force = false) {
    if (!this.path) return;
    const t = this.now();
    if (!force && t - this.lastFallbackWriteAt < 1000) {
      // Throttled (thinking saves are frequent) — but schedule the
      // trailing write so the final degraded mutation still reaches
      // disk instead of being lost with the instance.
      if (!this.fallbackWriteTimer) {
        const delay = Math.max(0, 1000 - (t - this.lastFallbackWriteAt));
        this.fallbackWriteTimer = setTimeout(() => {
          this.fallbackWriteTimer = null; this.writeFallback(true);
        }, delay);
        this.fallbackWriteTimer.unref?.();
      }
      return;
    }
    if (this.fallbackWriteTimer) { clearTimeout(this.fallbackWriteTimer); this.fallbackWriteTimer = null; }
    this.lastFallbackWriteAt = t;
    // Never merge, overwrite, or claim a foreign/unverified snapshot:
    // resolve switches to our fingerprint sibling or refuses outright.
    if (!this.resolveFallbackPath()) return;
    // Union with whatever is already in the (verified) file first: a
    // stale/empty cache (cold instance, throttled refresh) must never
    // overwrite the snapshot and erase missions/history it had not seen.
    let mtime = null;
    try { mtime = statSync(this.path).mtimeMs; } catch {}
    if (mtime !== null && mtime !== this.fallbackMtime) {
      const fileState = this.readFallbackFile();
      if (fileState) {
        this.data = mergeStates(this.base, this.data, fileState);
        // Merged-in edits are unpersisted relative to the DB base:
        // mark dirty so persist/flush actually land them in Postgres.
        if (!same(this.data, this.base)) this.dirty = true;
      }
    }
    const serialized = JSON.stringify(this.data);
    if (serialized === this.fallbackSerialized && mtime !== null && this.fallbackIdentityVerified) return;
    try {
      super.save(); // atomic rename onto the resolved (safe) path
      this.fallbackLoaded = true; this.fallbackUsable = true;
      this.fallbackSerialized = serialized;
      // Meta AFTER the snapshot: a crash between the two leaves a
      // mismatch that fails closed, never a verified foreign snapshot.
      // `unpersisted` records whether this snapshot holds edits that
      // have not landed in Postgres, so a cold instance merging it
      // knows recovery must merge, not replace (see loadFallback).
      let metaOk = false;
      try {
        writeFileSync(`${this.path}.meta.json`, JSON.stringify({
          dbFingerprint: this.dbFingerprint,
          version: this.version ?? null,
          unpersisted: Boolean(this.dirty || !same(this.data, this.base)),
        }));
        metaOk = Boolean(this.dbFingerprint);
      } catch {}
      this.fallbackIdentityVerified = metaOk;
      this.fallbackIdentity = metaOk ? "verified" : "unverified";
      try { this.fallbackMtime = statSync(this.path).mtimeMs; } catch {}
    } catch (e) { this.lastError = e; }
  }
}
