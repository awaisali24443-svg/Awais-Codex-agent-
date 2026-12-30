// Step 1 login (2026-12-30, Awais order — reverses the 2026-12-28
// access-key removal): ONE owner access key, checked on the SERVER for
// every data request (read projects/state, download, preview, push,
// settings — not just mutations). A login screen alone is not security;
// this module is the gate, the UI is only its face.
//
// Key source: BEAST_ACCESS_KEY (server env only, never in code/chat).
// Auth is ON when the key is set, and REQUIRED in production: prod with
// no key fails closed (503 login_not_configured) instead of silently
// opening. Local dev/tests with no key and no prod flag stay open so
// the suite/demo keep working — that path can never be production.
//
// Session: HMAC-signed expiry cookie (HttpOnly, SameSite=Lax so a
// preview link opened from WhatsApp still carries it on top-level GET,
// Secure in prod/https). Signing secret derives from the access key
// (+ BEAST_VAULT_SECRET when set), so rotating the key kills every
// session. API clients may send x-access-key instead of the cookie.
// All comparisons are timing-safe over SHA-256 digests (no length leak).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "wais_session";
export const SESSION_MAX_AGE_SEC = 7 * 24 * 3600; // 7 days, then login again

export const accessKeyOf = (env = process.env) => String(env.BEAST_ACCESS_KEY || "").trim();
export const authConfigured = (env = process.env) => accessKeyOf(env).length > 0;
// Required = key set anywhere, or production (fail closed when unset).
export const authRequired = (env = process.env, isProd = false) => authConfigured(env) || isProd;

const digest = (s) => createHash("sha256").update(String(s)).digest();
export function keyMatches(given, env = process.env) {
  const want = accessKeyOf(env);
  if (!want || typeof given !== "string" || !given) return false;
  return timingSafeEqual(digest(given.trim()), digest(want));
}

const signingSecret = (env) =>
  createHash("sha256").update(`wais-session:${accessKeyOf(env)}:${String(env.BEAST_VAULT_SECRET || "")}`).digest();
const sign = (payload, env) =>
  createHmac("sha256", signingSecret(env)).update(payload).digest("base64url");

export function issueSession(env = process.env, now = Date.now()) {
  const exp = Math.floor(now / 1000) + SESSION_MAX_AGE_SEC;
  const payload = `v1.${exp}`;
  return `${payload}.${sign(payload, env)}`;
}

export function sessionValid(token, env = process.env, now = Date.now()) {
  if (!authConfigured(env) || typeof token !== "string") return false;
  const m = token.match(/^v1\.(\d{1,12})\.([A-Za-z0-9_-]{20,})$/);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || exp * 1000 <= now) return false; // expired
  const want = sign(`v1.${m[1]}`, env);
  const a = Buffer.from(m[2]), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// Is this request authenticated? Cookie session OR x-access-key header.
export function requestAuthed(req, env = process.env, now = Date.now()) {
  if (keyMatches(req?.headers?.["x-access-key"], env)) return true;
  return sessionValid(parseCookies(req?.headers?.cookie)[SESSION_COOKIE], env, now);
}

export function sessionCookieHeader(env = process.env, { secure = false, now = Date.now() } = {}) {
  return `${SESSION_COOKIE}=${issueSession(env, now)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}${secure ? "; Secure" : ""}`;
}
export const clearCookieHeader = ({ secure = false } = {}) =>
  `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
