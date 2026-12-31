// Step 1 login endpoints + server gate (split from src/server.js).
import { authConfigured, authRequired, clearCookieHeader, keyMatches, requestAuthed, sessionCookieHeader } from "../../modules/auth/backend.js";
import { WHATSAPP_WEBHOOK_PATH } from "../../modules/whatsapp/backend.js";
import { effectiveProduction, unsignedWebhookAllowed } from "../config.js";

// Dev-only flags scrubbed once per env object in hard production as a
// backstop: downstream gates now all use the canonical isProductionEnv
// (integration-7), but scrubbing also neutralises any direct env reader
// and makes the refusal loud in the logs.
const DEV_FLAGS = ["BEAST_MOCK", "WHATSAPP_ALLOW_UNSIGNED_WEBHOOK", "BEAST_ALLOW_DEMO_FLAGS"];
const scrubbedEnvs = new WeakMap(); // env -> Set of flags scrubbed (for honest later errors)
function scrubDevFlagsInProd(env, reason) {
  if (!env || typeof env !== "object" || scrubbedEnvs.has(env)) return;
  const present = DEV_FLAGS.filter((k) => String(env[k] ?? "").trim() === "1");
  scrubbedEnvs.set(env, new Set(present));
  if (!present.length) return;
  for (const k of present) { try { delete env[k]; } catch { env[k] = ""; } }
  console.warn(`[auth-gate] production (${reason}): refusing dev flag(s) ${present.join(", ")} — remove them from the server environment`);
}

export async function handleAuthGate(ctx, req, res, url, path) {
  const { store, env, isProd, clientIp, limiters, json, body } = ctx;
  // Fail-closed production detection (bugfix3-10): hosted signals
  // (Render/Railway/...), NODE_ENV typos, and unknown-env non-local
  // requests all require auth; ctx.isProd can only tighten. Local dev
  // stays open only explicitly: localhost request, BEAST_MOCK=1,
  // NODE_ENV=development|test, or BEAST_LOCAL_DEV=1 (hosted overrides).
  const eff = effectiveProduction(env, req, isProd);
  const prodLike = eff.prodLike;
  if (eff.hardProd) scrubDevFlagsInProd(env, eff.reason);
  const unsignedFlag = String(env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK ?? "").trim() === "1"
    || Boolean(scrubbedEnvs.get(env)?.has("WHATSAPP_ALLOW_UNSIGNED_WEBHOOK"));
  // Unsigned-webhook gate, consistent with auth: the flag is honoured
  // only for local dev. In production / from a public caller without
  // WHATSAPP_APP_SECRET the webhook is refused here, before
  // routes-whatsapp's older isProd check could honour the flag.
  if (path === WHATSAPP_WEBHOOK_PATH && req.method === "POST"
    && !String(env.WHATSAPP_APP_SECRET ?? "").trim() && unsignedFlag
    && !unsignedWebhookAllowed(env, req))
    return json(res, 503, { error: "WhatsApp Cloud webhook not configured: WHATSAPP_APP_SECRET is not set on the server (unsigned webhooks are rejected; WHATSAPP_ALLOW_UNSIGNED_WEBHOOK is refused in production; Personal Agent poll is unaffected)" });
  // ---- Step 1 login endpoints + server gate ----
  const secureCookie = prodLike || ((env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1")
    && String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
  if (path === "/api/auth/status" && req.method === "GET")
    return json(res, 200, { ok: true, authRequired: authRequired(env, prodLike),
      configured: authConfigured(env), authed: !authRequired(env, prodLike) || requestAuthed(req, env) });
  if (path === "/api/auth/login" && req.method === "POST") {
    if (!authConfigured(env))
      return json(res, 503, { error: "login not configured: BEAST_ACCESS_KEY is not set in the server environment (e.g. Railway Variables). Set it and redeploy/restart — until then every data request is refused.", code: "login_not_configured" });
    const verdict = limiters.login.take(clientIp(req));
    if (!verdict.ok)
      return json(res, 429, { error: `too many login tries — wait ${verdict.retryAfterSec}s and try again`, retryAfterSec: verdict.retryAfterSec },
        { "retry-after": String(verdict.retryAfterSec) });
    const b = await body(req);
    // No store.log here: auth runs before store.refresh(), and a
    // pre-load log+save on the Postgres store could fight the merge.
    if (!keyMatches(typeof b.key === "string" ? b.key : "", env))
      return json(res, 401, { error: "Wrong access key. Check it and try again.", code: "login_failed" });
    return json(res, 200, { ok: true, authed: true },
      { "set-cookie": sessionCookieHeader(env, { secure: secureCookie }) });
  }
  if (path === "/api/auth/logout" && req.method === "POST") {
    await body(req).catch(() => ({}));
    return json(res, 200, { ok: true, authed: false },
      { "set-cookie": clearCookieHeader({ secure: secureCookie }) });
  }
  // Gate: everything data-bearing needs login. Exempt: static shell
  // above, /healthz + /readyz, auth endpoints, WhatsApp webhook (HMAC +
  // allowlist below). Preview/app pages are data — gated too, so a
  // leaked preview link alone shows nothing.
  if (authRequired(env, prodLike) && path !== WHATSAPP_WEBHOOK_PATH
    && (path.startsWith("/api/") || path.startsWith("/preview/") || path.startsWith("/app/"))) {
    if (!authConfigured(env))
      return json(res, 503, { error: "login not configured: BEAST_ACCESS_KEY is not set in the server environment (e.g. Railway Variables). Set it and redeploy/restart — until then every data request is refused.", code: "login_not_configured" });
    if (!requestAuthed(req, env))
      return json(res, 401, { error: "Login required. Open Awais Codex and enter your access key.", code: "login_required" },
        { "www-authenticate": "WAIS-Login" });
  }
  // Shareable preview (P3): /preview/:artifactId renders the stored
  // HTML body (never the summary). CSP sandbox: scripts run isolated,
  // no same-origin access to Awais Codex.
}
