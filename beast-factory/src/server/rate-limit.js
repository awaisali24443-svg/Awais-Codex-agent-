// Per-IP rate limiters + expensive-op classification + concurrency guard
// (split from src/server.js; bugfix3-03: H3/M5).
//
// Classification is default-deny for mutating /api/* routes: a new POST
// route is rate-limited (group "mutate") until someone deliberately
// classifies it into a stricter group or exempts it below. Model-spending
// routes are "run", external-write routes are "push", mission submit is
// "planner" (cheap durable-queue acceptance; planning spend is bounded by
// its own bucket + quota ledger).
//
// Concurrency entries NEVER trust client-supplied identifiers. The old
// guard counted an entry only if the mission named by the spoofable
// x-wais-mission-id header was still live, so pointing the header at a
// done/archived mission made every in-flight entry invisible and defeated
// MAX_CONCURRENT_EXPENSIVE (M5). The registry below normalizes every entry
// on insert: missionId is forced to null (entries count while the HTTP
// request is in flight, period) and a "planner" label is honoured only
// for POST /api/missions, so no caller can label real work as cheap.
//
// Per-instance honesty: buckets and the in-flight registry are in-memory,
// so on serverless the effective limits scale with instance count. That
// cannot be fixed inside this module — it needs a shared store (atomic
// counter/lease in Postgres) wired through the store layer. What is
// fixed here: check-and-insert is synchronous (no await between counting
// and registering, so no intra-instance race), leaked entries expire
// (TTL sweep on every registry access, so a frozen/killed request cannot
// pin a slot forever), and the registry is size-capped.
import { createRateLimiter } from "../../modules/security/backend.js";
import { clientIpFor } from "./http-helpers.js";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Routes with their own dedicated guard that runs BEFORE routes-api-guard,
// or that must not be throttled by the generic guard:
// - login: own "login" bucket in auth-gate.
// - WhatsApp webhook: HMAC signature + sender allowlist; Meta retries
//   must not be 429'd by a per-IP bucket (Meta sends from shared IPs).
// - public app records: own per-IP+app limiter in routes-app-data.
const EXEMPT = [
  /^\/api\/auth\/login$/,
  /^\/api\/whatsapp\/webhook$/,
  /^\/api\/app\/[a-f0-9]{16}\/records\//,
];
const RUN = [
  /^\/api\/run-next$/, // runs the next queued mission (model spend)
  /^\/api\/projects\/[\w-]+\/run-pipeline$/,
  /^\/api\/projects\/[\w-]+\/change-requests$/, // creates 2 missions
  /^\/api\/missions\/[\w-]+\/(poll|verify|requeue)$/, // verify-fail/requeue re-run work
  /^\/api\/missions\/[\w-]+\/orchestration\/approve$/, // advances a step
  /^\/api\/artifacts\/[\w-]+\/edit$/, // H3: creates a model mission
  /^\/api\/factories\/[a-z-]+\/(run|request-service)$/,
  /^\/api\/team\/requests$/,
  /^\/api\/team\/requests\/[\w-]+\/execute$/,
];
const PUSH = [
  /^\/api\/projects\/[\w-]+\/(github-push|repo-edit|pr-review)$/,
  /^\/api\/artifacts\/[\w-]+\/(deploy|rollback|regenerate|publish|unpublish|restore)$/,
];

export function createRateLimit(ctx = {}) {
  const env = ctx.env || {};
  const clientIp = (req) => clientIpFor(req, env);
  // Env can tune capacities (ops/tests); clamped so a typo'd huge value
  // cannot silently disable a bucket. Defaults: run 30/min, push 10/min,
  // mutate 60/min, whatsapp-agent poll 30/min, planner 30/min, login
  // 10/min. Concurrency cap 4 in-flight/IP across guarded ops.
  const capFromEnv = (name, dflt, max = 10_000) => {
    const n = Math.floor(Number(env[name]));
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : dflt;
  };
  const limiters = {
    run: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_RUN_PER_MIN", 30) }),
    push: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_PUSH_PER_MIN", 10) }),
    mutate: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_MUTATE_PER_MIN", 60) }),
    waPoll: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_WA_POLL_PER_MIN", 30) }),
    planner: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_PLANNER_PER_MIN", 30) }),
    login: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_LOGIN_PER_MIN", 10) }),
  };
  const expensiveOp = (method, path) => {
    if (!MUTATING.has(method) || typeof path !== "string" || !path.startsWith("/api/")) return null;
    if (EXEMPT.some((re) => re.test(path))) return null;
    if (path === "/api/missions" && method === "POST") return "planner";
    if (path === "/api/whatsapp/agent/poll") return "waPoll";
    if (RUN.some((re) => re.test(path))) return "run";
    if (PUSH.some((re) => re.test(path))) return "push";
    // Default-deny: project create/approve, team accept/complete/block,
    // editor saves, artifact create, voice-note uploads, settings,
    // skills, logout, app-data owner PATCH/DELETE — and any future
    // mutating /api route — land here instead of being unguarded (H3).
    return "mutate";
  };

  const MAX_CONCURRENT_EXPENSIVE = capFromEnv("BEAST_RATE_LIMIT_MAX_CONCURRENT", 4, 1_000);
  // A guarded request that never emits finish/close (serverless freeze,
  // killed socket) must not pin its slot forever. 15min is far past any
  // single HTTP expensive op here (wa poll <=25s; run-next is one model
  // window); past it the slot is reclaimed and the token bucket remains
  // the bound. Env-tunable, clamped to [1s, 1h].
  const INFLIGHT_TTL_MS = Math.min(3_600_000,
    Math.max(1_000, capFromEnv("BEAST_RATE_LIMIT_INFLIGHT_TTL_MS", 900_000, 3_600_000)));
  const MAX_TRACKED_IPS = 10_000;

  // --- In-flight registry -------------------------------------------------
  // Map<ip, Set<entry>> shape is kept for routes-api-guard / routes-
  // artifacts compatibility (get/has/set/delete, spread iteration), but
  // both containers normalize/prune so invariants hold whoever inserts:
  //  - entry.missionId is forced null: no client header (x-wais-mission-id)
  //    or path id can make an entry stop counting (M5).
  //  - entry.opGroup "planner" survives only for POST /api/missions;
  //    anything else labelled planner is downgraded to "mutate" so it
  //    counts toward the concurrency cap. Unknown groups -> "mutate".
  //  - entry.startedAt is stamped if absent/invalid; expired entries are
  //    pruned on iteration/size/get.
  const normalizeEntry = (entry) => {
    const e = entry && typeof entry === "object" ? entry : {};
    e.path = typeof e.path === "string" ? e.path : "";
    e.missionId = null;
    if (!Object.hasOwn(limiters, e.opGroup)) e.opGroup = "mutate";
    if (e.opGroup === "planner" && e.path !== "/api/missions") e.opGroup = "mutate";
    if (!Number.isFinite(e.startedAt) || e.startedAt <= 0) e.startedAt = Date.now();
    return e;
  };
  class InFlightSet extends Set {
    constructor(entries) { super(); if (entries) for (const e of entries) this.add(e); }
    add(entry) { return super.add(normalizeEntry(entry)); }
    prune(now = Date.now()) {
      for (const e of [...super.values()])
        if (now - e.startedAt > INFLIGHT_TTL_MS) super.delete(e);
      return this;
    }
    get size() { this.prune(); return super.size; }
    [Symbol.iterator]() { this.prune(); return super[Symbol.iterator](); }
    values() { this.prune(); return super.values(); }
    forEach(fn, thisArg) { this.prune(); return super.forEach(fn, thisArg); }
  }
  class InFlightByIp extends Map {
    get(ip) {
      const set = super.get(ip);
      if (!set) return undefined;
      set.prune();
      // Return even an empty set: callers do
      // `if (!has(ip)) set(ip, new Set()); get(ip).add(entry)`.
      return set;
    }
    has(ip) { return super.has(ip); }
    set(ip, set) {
      // Wrap plain Sets (callers do `set(ip, new Set())` then .add) so
      // normalization/pruning apply to every entry however it arrived.
      const wrapped = set instanceof InFlightSet ? set : new InFlightSet(set);
      if (!super.has(ip) && super.size >= MAX_TRACKED_IPS) {
        // Bound memory: drop expired/empty first, then oldest IP. The
        // token buckets (maxKeys-capped in modules/security) still bound
        // request rate for an evicted IP.
        for (const [k, v] of [...super.entries()]) { v.prune(); if (!v.size) super.delete(k); }
        while (super.size >= MAX_TRACKED_IPS) super.delete(super.keys().next().value);
      }
      return super.set(ip, wrapped);
    }
  }
  const inFlightByIp = new InFlightByIp();

  const liveCount = (ip) =>
    [...(inFlightByIp.get(ip) || [])].filter((e) => e.opGroup !== "planner").length;

  // --- Guard API ----------------------------------------------------------
  // guardExpensive(req, res, { path, group?, json? })
  //   -> { ok: true, group, alreadyGuarded, release() }
  //   -> { ok: false, group, retryAfterSec, error }  (429 already sent
  //      when `json` is supplied; otherwise caller sends it)
  //
  // Synchronous check-and-register: concurrency count, token take and
  // in-flight insert happen with no await between them, so concurrent
  // requests on this instance cannot both slip past the cap.
  //
  // Double-charge safety: routes-api-guard already guards every route
  // expensiveOp classifies (including POST /api/artifacts/:id/edit as
  // "run") before the handler runs. Calling guardExpensive again in the
  // handler for the same path+group ADOPTS that existing in-flight entry
  // (alreadyGuarded: true, release() is a no-op — api-guard releases on
  // response finish/close) instead of taking a second token/slot. A
  // second call with the same req object likewise returns the first
  // verdict. If no api-guard entry exists (route not classified, or a
  // direct handler call), guardExpensive does the full check itself and
  // release() frees the slot (also auto-released on res finish/close).
  //
  // Exact usage for POST /api/artifacts/:id/edit in routes-artifacts.js:
  //   const { guardExpensive, json } = ctx;
  //   if (sub === "edit" && req.method === "POST") {
  //     const guard = guardExpensive(req, res, { path, json });
  //     if (!guard.ok) return; // 429 + Retry-After already sent
  //     try { ...existing edit body, return json(...)... }
  //     finally { guard.release(); }
  //   }
  // (group is derived from path via expensiveOp; pass group: "run" only
  // for a route expensiveOp does not classify yet.)
  const guardByReq = new WeakMap(); // req -> Map<`${group} ${path}`, result>
  function guardExpensive(req, res, opts = {}) {
    const path = typeof opts.path === "string" ? opts.path : "";
    const group = opts.group || expensiveOp(req?.method || "POST", path);
    if (!group) return { ok: true, group: null, alreadyGuarded: false, release() {} };
    if (!Object.hasOwn(limiters, group))
      throw new TypeError(`guardExpensive: unknown rate-limit group ${JSON.stringify(group)}`);
    const key = `${group} ${path}`;
    const reqIsObject = req && (typeof req === "object" || typeof req === "function");
    if (reqIsObject) {
      const prior = guardByReq.get(req)?.get(key);
      if (prior) return { ...prior, alreadyGuarded: true };
    }
    const ip = clientIp(req);
    const deny = (error, retryAfterSec) => {
      if (typeof opts.json === "function")
        opts.json(res, 429, { error, retryAfterSec }, { "retry-after": String(retryAfterSec) });
      return { ok: false, group, retryAfterSec, error, alreadyGuarded: false, release() {} };
    };
    // Adopt the entry routes-api-guard registered for this request:
    // same IP, same path+group, not yet claimed by a handler guard.
    // Each api-guard request adds exactly one entry and each handler
    // call claims at most one, so concurrent identical requests pair up
    // without either skipping its (already-taken) token/slot.
    const existing = [...(inFlightByIp.get(ip) || [])]
      .find((e) => e.path === path && e.opGroup === group && !e.guardClaimed);
    let result;
    if (existing) {
      existing.guardClaimed = true;
      result = { ok: true, group, alreadyGuarded: true, release() {} };
    } else {
      if (group !== "planner" && liveCount(ip) >= MAX_CONCURRENT_EXPENSIVE)
        return deny(`too many expensive operations already running from this client (max ${MAX_CONCURRENT_EXPENSIVE} concurrent) — wait for one to finish`, 5);
      const verdict = limiters[group].take(ip);
      if (!verdict.ok)
        return deny(`rate limit: ${group} operations are capped at ${limiters[group].capacity}/min per client — retry after ${verdict.retryAfterSec}s`, verdict.retryAfterSec);
      const entry = { opGroup: group, path, missionId: null, startedAt: Date.now(), guardClaimed: true };
      if (!inFlightByIp.has(ip)) inFlightByIp.set(ip, new InFlightSet());
      inFlightByIp.get(ip).add(entry);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const set = inFlightByIp.get(ip);
        set?.delete(entry);
        if (set && !set.size) inFlightByIp.delete(ip);
      };
      res?.on?.("finish", release);
      res?.on?.("close", release);
      result = { ok: true, group, alreadyGuarded: false, release };
    }
    if (reqIsObject) {
      if (!guardByReq.has(req)) guardByReq.set(req, new Map());
      guardByReq.get(req).set(key, result);
    }
    return result;
  }

  return { clientIp, limiters, expensiveOp, inFlightByIp, MAX_CONCURRENT_EXPENSIVE,
    guardExpensive, INFLIGHT_TTL_MS };
}
