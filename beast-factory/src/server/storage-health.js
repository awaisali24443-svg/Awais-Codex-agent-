// Store construction + storage health/probe (split from src/server.js).
import { NeonStore, Store, redactDbError } from "../../modules/storage/backend.js";
import { defaultDataPath, isServerless } from "./http-helpers.js";

export function createStorageHealth(ctx) {
  let { store } = ctx;
  const { env, fetchImpl } = ctx;
  store = store || (env.DATABASE_URL
    ? new NeonStore(env.DATABASE_URL, { ...(fetchImpl ? { fetchImpl } : {}),
        // Fallback snapshot on EVERY Postgres deployment, including
        // long-lived Railway: transient pool/timeout failures must serve
        // disclosed degraded cache instead of 503-ing the whole app.
        // BEAST_FALLBACK_DATA overrides; "off"/"none" disables explicitly.
        fallbackPath: ["off", "none"].includes(String(env.BEAST_FALLBACK_DATA || "").toLowerCase())
          ? null : (env.BEAST_FALLBACK_DATA || "/tmp/beast-factory-fallback.json") })
    : new Store(defaultDataPath(env)));
  const storageKind = () => store.kind === "postgres"
    ? (store.degraded ? "postgres-degraded-fallback" : "postgres")
    : (isServerless(env) && !env.BEAST_DATA ? "json-ephemeral" : "json-file");
  const storeEphemeral = () => storageKind() !== "postgres" && storageKind() !== "json-file";
  // Liveness vs readiness (Railway deploy fix, 2026-12-31): a cold
  // process whose Postgres is unreachable and which has no verified
  // fallback snapshot must still pass the platform healthcheck, or the
  // new deploy is never promoted and the fix can never go live.
  // /healthz is therefore liveness ONLY: always 200, never waits on
  // Postgres beyond a short grace period, and discloses degraded /
  // not-ready storage in the body. /readyz is the honest readiness
  // gate: 200 only when state can actually be served (loaded, or
  // degraded fallback), 503 while cold-unreachable. Startup never
  // blocks on storage: the first probe runs in the background with
  // single-flight + backoff so healthchecks cannot hammer the DB.
  const storageProbe = { inFlight: null, lastError: null, lastErrorAt: 0, failures: 0, nextProbeAt: 0 };
  // Failure counting is per outage/probe, not per request (M20): a flood
  // of concurrent requests sharing one failed refresh/probe (same error
  // object, or the same redacted message inside a short window) must not
  // inflate `failures` and jump the backoff to max in one burst.
  const recordedErrors = new WeakSet();
  const noteStorageError = (e) => {
    if (store.kind !== "postgres" || store.degraded) return;
    if (e && typeof e === "object") {
      if (recordedErrors.has(e)) return;
      recordedErrors.add(e);
    }
    const msg = redactDbError(e, env.DATABASE_URL);
    const now = Date.now();
    if (msg === storageProbe.lastError && now - storageProbe.lastErrorAt < 1000) return;
    storageProbe.lastError = msg; storageProbe.lastErrorAt = now;
    storageProbe.failures++;
    storageProbe.nextProbeAt = now + Math.min(60000, 15000 * (2 ** Math.min(storageProbe.failures - 1, 2)));
  };
  const noteStorageOk = () => { storageProbe.lastError = null; storageProbe.lastErrorAt = 0; storageProbe.failures = 0; storageProbe.nextProbeAt = 0; };
  function storageStatus() {
    if (store.kind !== "postgres")
      return { ready: true, degraded: false, storage: storageKind(), error: null, nextProbeAt: null };
    if (store.degraded)
      return { ready: true, degraded: true, storage: storageKind(), degradedKind: store.degradedKind || null,
        error: store.degradedReason || null,
        nextProbeAt: store.nextProbeAt ? new Date(store.nextProbeAt).toISOString() : null };
    if (store.loaded && !storageProbe.lastError)
      return { ready: true, degraded: false, storage: "postgres", error: null, nextProbeAt: null };
    // A load/refresh that landed AFTER the recorded probe failure is
    // recovery proof (e.g. supervisor/state refresh beat the probe).
    if (store.loaded && (store.lastRefreshAt || 0) >= storageProbe.lastErrorAt && storageProbe.lastError) {
      noteStorageOk();
      return { ready: true, degraded: false, storage: "postgres", error: null, nextProbeAt: null };
    }
    return { ready: false, degraded: true,
      storage: storageProbe.lastError ? "postgres-unavailable" : "postgres-starting",
      degradedKind: storageProbe.lastError ? "unavailable" : "starting",
      error: storageProbe.lastError,
      nextProbeAt: storageProbe.nextProbeAt ? new Date(storageProbe.nextProbeAt).toISOString() : null };
  }
  function kickStorageProbe() {
    if (store.kind !== "postgres" || storageProbe.inFlight) return storageProbe.inFlight;
    if (store.loaded && !store.degraded && !storageProbe.lastError) return null;
    if (store.degraded && Date.now() < (store.nextProbeAt || 0)) return null;
    if (!store.degraded && Date.now() < storageProbe.nextProbeAt) return null;
    // Probe timeout (M20): a store.ready() that never settles must not
    // pin inFlight forever (every later probe/healthcheck would join a
    // dead promise and recovery would never be re-attempted). On timeout
    // the probe fails into backoff; if the underlying ready() later
    // lands, its success still clears the error state.
    const timeoutMs = probeWaitMs("BEAST_STORAGE_PROBE_TIMEOUT_MS", 10000, 60000) || 10000;
    const readyP = Promise.resolve().then(() => store.ready());
    readyP.then(() => { if (!store.degraded) noteStorageOk(); }, () => {});
    let timer = null;
    const timed = Promise.race([readyP, new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`Postgres storage probe timed out after ${timeoutMs}ms`);
        e.code = "storage_probe_timeout"; reject(e);
      }, timeoutMs);
    // Keep refd: when ready() hangs this timer is the only handle that
    // can settle the probe; unref lets the event loop drain first
    // (node:test cancels this + later tests). Cleared in finally.
    })]);
    storageProbe.inFlight = timed
      .then(() => { if (!store.degraded) noteStorageOk(); })
      .catch((e) => noteStorageError(e))
      .finally(() => { clearTimeout(timer); storageProbe.inFlight = null; });
    return storageProbe.inFlight;
  }
  async function waitForStorageProbe(ms) {
    const p = kickStorageProbe();
    if (!p || !(ms > 0)) return;
    let timer = null;
    try { await Promise.race([p, new Promise((r) => { timer = setTimeout(r, ms); })]); }
    finally { clearTimeout(timer); } // refd while awaited, cleared on settle
  }
  const probeWaitMs = (name, dflt, max) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n >= 0 ? Math.min(max, Math.floor(n)) : dflt;
  };
  kickStorageProbe(); // background only; listen/health never block on DB
  // Honest data-plane failure: state/API stay 503 (never fake empty
  // state) while cold-unreachable, with ready/degraded/next-probe so
  // the UI and operator can tell "alive but not ready" from "down".
  const storageUnavailableBody = (e, { record = true } = {}) => {
    if (record && !e?.storageBackoff) noteStorageError(e);
    const st = storageStatus();
    return { error: `storage unavailable: ${redactDbError(e, env.DATABASE_URL)}`,
      code: "storage_unavailable", ready: st.ready, degraded: true, storage: st.storage,
      ...(st.nextProbeAt ? { nextProbeAt: st.nextProbeAt } : {}) };
  };
  // Data-plane refresh with cold-outage circuit breaker: while the
  // background probe is in backoff, state polls answer honest 503
  // immediately instead of each opening a fresh Postgres connect.
  // Single-flight + optional freshness window (M6): concurrent callers
  // (incl. unauthenticated published/preview/app-data floods) share ONE
  // in-flight refresh instead of each forcing a Postgres round-trip, and
  // public callers may pass maxAgeMs to reuse a just-completed refresh.
  // Authenticated callers pass nothing and always refresh (the store's
  // own version-check TTL still applies underneath).
  let refreshInFlight = null;
  let lastRefreshOkAt = 0;
  async function refreshStore({ maxAgeMs = 0 } = {}) {
    if (store.kind === "postgres" && !storageStatus().ready
      && !storageProbe.inFlight && Date.now() < storageProbe.nextProbeAt) {
      const e = new Error(storageProbe.lastError || "Postgres unreachable");
      e.storageBackoff = true; throw e;
    }
    if (maxAgeMs > 0 && lastRefreshOkAt && Date.now() - lastRefreshOkAt < maxAgeMs
      && storageStatus().ready) return;
    if (!refreshInFlight) {
      refreshInFlight = Promise.resolve()
        .then(() => store.refresh())
        .then(() => {
          lastRefreshOkAt = Date.now();
          if (store.kind === "postgres" && !store.degraded) noteStorageOk();
        })
        .finally(() => { refreshInFlight = null; });
    }
    await refreshInFlight;
  }
  return { store, storageKind, storeEphemeral, storageProbe, noteStorageError, noteStorageOk,
    storageStatus, kickStorageProbe, waitForStorageProbe, probeWaitMs, storageUnavailableBody, refreshStore };
}
