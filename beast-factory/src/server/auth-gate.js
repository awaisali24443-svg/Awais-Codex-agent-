// Step 1 login endpoints + server gate (split from src/server.js).
import { authConfigured, authRequired, clearCookieHeader, keyMatches, requestAuthed, sessionCookieHeader } from "../../modules/auth/backend.js";
import { WHATSAPP_WEBHOOK_PATH } from "../../modules/whatsapp/backend.js";

export async function handleAuthGate(ctx, req, res, url, path) {
  const { store, env, isProd, clientIp, limiters, json, body } = ctx;
  // ---- Step 1 login endpoints + server gate ----
  const secureCookie = isProd || ((env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1")
    && String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
  if (path === "/api/auth/status" && req.method === "GET")
    return json(res, 200, { ok: true, authRequired: authRequired(env, isProd),
      configured: authConfigured(env), authed: !authRequired(env, isProd) || requestAuthed(req, env) });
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
  if (authRequired(env, isProd) && path !== WHATSAPP_WEBHOOK_PATH
    && (path.startsWith("/api/") || path.startsWith("/preview/") || path.startsWith("/app/"))) {
    if (!authConfigured(env))
      return json(res, 503, { error: "login not configured: BEAST_ACCESS_KEY is not set in the server environment (e.g. Railway Variables). Set it and redeploy/restart — until then every data request is refused.", code: "login_not_configured" });
    if (!requestAuthed(req, env))
      return json(res, 401, { error: "Login required. Open WAIS Studio and enter your access key.", code: "login_required" },
        { "www-authenticate": "WAIS-Login" });
  }
  // Shareable preview (P3): /preview/:artifactId renders the stored
  // HTML body (never the summary). CSP sandbox: scripts run isolated,
  // no same-origin access to WAIS Studio.
}
