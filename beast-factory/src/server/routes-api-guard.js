// Expensive-op rate/concurrency guard + per-request store refresh
// (split from src/server.js). Falls through when the request may proceed.
import { isLeaseExpired, isStalePlanning } from "../../modules/missions/backend.js";
import { archiveStaleRoots, isStaleSandbox } from "../../modules/supervisor/backend.js";
import { csrfOriginOk } from "./http-helpers.js";

export async function handleApiGuard(ctx, req, res, url, path) {
  const { store, engine, env, clientIp, limiters, expensiveOp, inFlightByIp, MAX_CONCURRENT_EXPENSIVE, reqCtx, json, storageUnavailableBody, refreshStore, root } = ctx;
  // Defense in depth (bug #19): app.js already refuses cross-origin
  // mutations before routing; repeat here so every cookie-authenticated
  // API mutation behind the auth gate is covered even if dispatch order
  // changes. Public app-data and the WhatsApp webhook run before this
  // guard and never reach it.
  if (!csrfOriginOk(req, env))
    return json(res, 403, { error: "cross-origin request refused", code: "csrf_origin_mismatch" });
  const opGroup = expensiveOp(req.method, path);
  if (opGroup) {
    const ip = clientIp(req);
    const isSubmit = path === "/api/missions";
    // Fresh submit / auto-resume must see current mission state before
    // the concurrency decision: archive stale roots first, then count
    // only genuinely live work. Old lease-expired auto-resume HTTP
    // windows filled max-4 and rejected fresh tasks on Railway.
    if (isSubmit || path === "/api/run-next") {
      try { await refreshStore(); }
      catch (e) { return json(res, 503, storageUnavailableBody(e)); }
      if (isSubmit) {
        const archived = archiveStaleRoots(store, { inFlight: engine.inFlight, beforeSubmit: true });
        if (archived.length) await store.flush?.().catch(() => {});
      }
    }
    const entryCounts = (entry) => {
      if (entry.opGroup === "planner") return false; // durable queue acceptance is cheap
      if (!entry.missionId) return true;
      const m = store.get("missions", entry.missionId);
      if (!m || m.archivedAt || ["superseded", "done", "verify", "failed"].includes(m.status)) return false;
      const root = m.rootMissionId ? store.get("missions", m.rootMissionId) : null;
      if (root?.archivedAt || root?.status === "superseded") return false;
      if (isLeaseExpired(m) || isStaleSandbox(m) || isStalePlanning(m)) return false;
      return true;
    };
    const liveCount = [...(inFlightByIp.get(ip) || [])].filter(entryCounts).length;
    // Fresh tasks are accepted queued, never concurrency-rejected.
    // Token bucket below still bounds submit spam.
    if (!isSubmit && liveCount >= MAX_CONCURRENT_EXPENSIVE)
      return json(res, 429, { error: `too many expensive operations already running from this client (max ${MAX_CONCURRENT_EXPENSIVE} concurrent) — wait for one to finish`, retryAfterSec: 5 },
        { "retry-after": "5" });
    const verdict = limiters[opGroup].take(ip);
    if (!verdict.ok)
      return json(res, 429, { error: `rate limit: ${opGroup} operations are capped at ${limiters[opGroup].capacity}/min per client — retry after ${verdict.retryAfterSec}s`, retryAfterSec: verdict.retryAfterSec },
        { "retry-after": String(verdict.retryAfterSec) });
    if (isSubmit && liveCount >= MAX_CONCURRENT_EXPENSIVE && reqCtx.getStore())
      reqCtx.getStore().submitQueueOnly = true;
    const missionId = req.headers["x-wais-mission-id"]
      || path.match(/^\/api\/missions\/([\w-]+)\/poll$/)?.[1] || null;
    const entry = { opGroup, path, missionId, startedAt: Date.now() };
    // Insert atomically with the entry: the registry prunes empty sets
    // on get(), so set(ip, new Set()) then get(ip).add() can find the
    // empty set already gone.
    const existing = inFlightByIp.get(ip);
    if (existing) existing.add(entry); else inFlightByIp.set(ip, new Set([entry]));
    let released = false;
    const release = () => { if (!released) { released = true; const set = inFlightByIp.get(ip); set?.delete(entry); if (set && !set.size) inFlightByIp.delete(ip); } };
    res.on?.("finish", release); res.on?.("close", release);
  }
  try { await refreshStore(); } // latest Postgres document, every request
  catch (e) { return json(res, 503, storageUnavailableBody(e)); }
}
