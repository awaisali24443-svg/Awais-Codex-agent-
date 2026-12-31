// Per-IP rate limiters + expensive-op classification (split from src/server.js).
import { createRateLimiter } from "../../modules/security/backend.js";
import { clientIpFor } from "./http-helpers.js";

export function createRateLimit(ctx) {
  const { env } = ctx;
  const clientIp = (req) => clientIpFor(req, env);
  // Hardening 2: per-IP token buckets on expensive ops. In-memory
  // = per-instance on serverless (effective limit scales with instance
  // count; STRATEGY notes the shared-store upgrade). Denial is an honest
  // 429 + Retry-After, before any quota/provider work starts. Env can
  // tune capacities (ops/tests); defaults: run 30/min, push 10/min,
  // whatsapp-agent poll 30/min. Concurrency cap 4 in-flight/IP across
  // these ops so one client cannot pin every serverless slot.
  const capFromEnv = (name, dflt) => { const n = Math.floor(Number(env[name])); return Number.isFinite(n) && n > 0 ? n : dflt; };
  const limiters = {
    run: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_RUN_PER_MIN", 30) }),
    push: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_PUSH_PER_MIN", 10) }),
    waPoll: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_WA_POLL_PER_MIN", 30) }),
    planner: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_PLANNER_PER_MIN", 30) }),
    // Login guessing: 10 tries/min/IP, then 429 (lockout by rate, honest).
    login: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_LOGIN_PER_MIN", 10) }),
  };
  const expensiveOp = (method, path) => {
    if (method !== "POST") return null;
    // Planner POST spends provider calls (ladder) — rate-limited like run.
    if (path === "/api/missions") return "planner";
    if (path === "/api/run-next" || /^\/api\/projects\/[\w-]+\/run-pipeline$/.test(path)
      || /^\/api\/missions\/[\w-]+\/poll$/.test(path)
      || /^\/api\/factories\/[a-z-]+\/(run|request-service)$/.test(path)
      || path === "/api/team/requests" || /^\/api\/team\/requests\/[\w-]+\/execute$/.test(path)) return "run";
    if (/^\/api\/projects\/[\w-]+\/(github-push|repo-edit|pr-review)$/.test(path)
      || /^\/api\/artifacts\/[\w-]+\/(deploy|rollback|regenerate)$/.test(path)) return "push";
    if (path === "/api/whatsapp/agent/poll") return "waPoll";
    return null;
  };
  const inFlightByIp = new Map();
  const MAX_CONCURRENT_EXPENSIVE = capFromEnv("BEAST_RATE_LIMIT_MAX_CONCURRENT", 4);
  return { clientIp, limiters, expensiveOp, inFlightByIp, MAX_CONCURRENT_EXPENSIVE };
}
