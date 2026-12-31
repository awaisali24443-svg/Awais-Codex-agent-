// Provider chain timing/decision policy (Phase0 FAIL fix, 2026-12-31).
// Pure helpers: the primary call must never eat the whole deadline and
// starve the fallback (live: primary timed out at ~120s, fallback then
// "timed out" instantly or was refused for <15s remaining, 5/5 blocked).

export const PRIMARY_TIMEOUT_CAP_MS = 55000;
export const FALLBACK_TIMEOUT_CAP_MS = 55000;
export const FALLBACK_RESERVE_MS = 50000; // window kept for fallback+finish
export const PROVIDER_IDLE_MS = 15000; // silence this long = dead model
export const MAX_CHAIN_ATTEMPTS = 3; // models tried in one run window

// Primary timeout: capped, and always leaves the fallback reserve when
// the deadline allows it. Floor 10s so a nearly-dead window still tries.
export function primaryTimeoutMs({ deadline, now = Date.now(), serverless = false } = {}) {
  const remaining = deadline - now;
  const cap = serverless ? 35000 : PRIMARY_TIMEOUT_CAP_MS;
  return Math.max(10000, Math.min(cap, remaining - FALLBACK_RESERVE_MS));
}
// Fallback/chain timeout: capped, leaves 5s to finish/block honestly.
export function fallbackTimeoutMs({ deadline, now = Date.now() } = {}) {
  return Math.max(8000, Math.min(FALLBACK_TIMEOUT_CAP_MS, deadline - now - 5000));
}
// Switching to a DIFFERENT model on 503 needs no long sleep (the old
// 2-5s was same-model backoff thinking); 0.5-1.5s jitter is enough.
export const switchDelayMs = (random = Math.random) => 500 + Math.floor(random() * 1000);

// In-run chain eligibility: transient 503/timeout on a mission that has
// not already burned its ladder across windows. 429/input-limit keep the
// existing 2-request behaviour (quota windows are real waits).
export function chainEligible({ kind, attemptsThisRun, requestCount, cap }) {
  return ["503", "timeout", "timed out"].includes(kind)
    && attemptsThisRun < MAX_CHAIN_ATTEMPTS
    && requestCount <= 2 // fresh mission only; ladder retries keep 2/window
    && requestCount < cap;
}

// Page-like mission: deterministic template fallback can deliver a real
// styled page instead of a block. Non-page work (spec/audit/research)
// still blocks honestly — a template cannot fake those.
const PAGE_RE = /\b(landing|website|web ?site|web ?app|html|page|store|shop|dashboard|menu|booking|appointment)\b/i;
export function isPageMission(mission = {}) {
  if (["code", "design"].includes(mission.factory)) return true;
  return PAGE_RE.test(`${mission.title || ""} ${mission.objective || ""}`);
}
