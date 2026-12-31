/**
 * Single-operator access control.
 *
 * There is no password prompt on a normal visit. You open one link that
 * carries a key - `https://app/?k=...` - and the server hands back a signed
 * session cookie and strips the key out of the address bar. The sign-in form
 * (POST /api/auth/login) accepts the same key for browsers that lost the link.
 *
 * Why a key at all, given this is for one person: the service is on the public
 * internet and one mission spends one of ~100 daily runs. An open endpoint is
 * not a privacy problem, it is a "someone else used up my day" problem. The key
 * costs nothing after the first visit.
 *
 * Credentials, kept strictly separate:
 *  - the access key is the only thing a human/script presents (`?k=`, login
 *    form, `x-access-key` header, or `Authorization: Bearer <access key>`);
 *  - the session secret only signs cookies and is NEVER accepted as a
 *    credential. (It used to be accepted as a Bearer token, which meant the
 *    published dev-default secret was a working credential on any deploy that
 *    fell back to it.)
 *
 * `AUTH_MODE=open` disables the check completely if that trade is ever wanted.
 * It logs a warning at boot and says so in /api/status, so it can never be on
 * by accident and forgotten.
 */
import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import type { AppConfig } from './config.js';

const COOKIE_NAME = 'ac_session';

/**
 * The fallback secret config.ts uses outside production. It is printed in the
 * source, so a session signed with it is forgeable by anyone who has read the
 * repo. It is therefore only honoured for loopback requests (local dev); a
 * public request arriving while this secret is configured fails closed
 * instead of silently accepting forged cookies. This also covers a NODE_ENV
 * typo (`prod`, `Production`) that makes isProduction false on a real deploy.
 */
export const INSECURE_DEFAULT_SESSION_SECRET =
  'dev-only-insecure-session-secret-change-me';

/**
 * Set when this very request presented a correct access key.
 *
 * Without it, `?k=` only worked for a browser (which is redirected and comes
 * back carrying the cookie). A script asking with `?k=` and no cookie jar was
 * still rejected, which is precisely the case the key exists to serve.
 */
export interface KeyClaimedRequest extends Request {
  accessKeyClaimed?: boolean;
}

/**
 * 30 days, not a year: a copied cookie is a bearer credential, so its useful
 * life should be bounded, and re-claiming is one click on the saved link.
 * Logout also revokes the token server-side (see revokeSession), so the TTL
 * is a backstop rather than the only line of defence.
 */
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

/** Routes reachable without a session. Everything else under /api is denied. */
export const PUBLIC_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'GET', path: '/healthz' },
  { method: 'GET', path: '/readyz' },
  // The sign-in screen posts here. It is public for the obvious reason that it
  // is how you get a session in the first place.
  { method: 'POST', path: '/api/auth/login' },
];

// ---------------------------------------------------------------------------
// Path normalisation
// ---------------------------------------------------------------------------

/**
 * Normalise a request path for guard decisions only (routing still sees the
 * original). Express routing is case-insensitive and tolerates duplicate
 * slashes, while a naive `startsWith('/api')` guard does not — `/API/status`,
 * `//api/status`, `/api%2fstatus` and `/%61pi/status` must all be recognised
 * as API paths or the guard and the router disagree about what is protected.
 * Decoding is repeated (bounded) so double-encoded separators also collapse,
 * backslashes become slashes, and `.`/`..` segments are resolved. Anything
 * undecodable is left as-is and simply will not match a public route.
 */
export function normalizePath(raw: string): string {
  let path = (raw || '/').split('?')[0].split('#')[0];
  if (/^https?:\/\//i.test(path)) {
    // Absolute-form request target (proxy style): keep only the path part.
    try {
      path = new URL(path).pathname;
    } catch {
      /* fall through with the raw value */
    }
  }
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    } catch {
      break;
    }
  }
  const segments: string[] = [];
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

function isApiPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return lower === '/api' || lower.startsWith('/api/');
}

export function isPublicRoute(method: string, path: string): boolean {
  const normalized = normalizePath(path).toLowerCase();
  return PUBLIC_ROUTES.some(
    (r) => r.method === method.toUpperCase() && r.path === normalized,
  );
}

// ---------------------------------------------------------------------------
// Session tokens
// ---------------------------------------------------------------------------

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function sign(value: string, secret: string): string {
  return base64url(crypto.createHmac('sha256', secret).update(value).digest());
}

/** Hash-then-compare so neither length nor content leaks through timing. */
function timingSafeStringEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

interface SessionPayload {
  exp: number;
  iat: number;
  jti: string;
  /** Session epoch; bumping it (revokeAllSessions) kills every live token. */
  v: number;
}

let sessionEpoch = 0;
/** Revoked token ids -> their expiry, pruned as they lapse. In-memory only:
 * a restart forgets revocations, which the 30-day TTL bounds. */
const revokedTokens = new Map<string, number>();

function pruneRevoked(now: number): void {
  for (const [jti, exp] of revokedTokens) {
    if (exp <= now) revokedTokens.delete(jti);
  }
  // Hard cap so a flood of logouts cannot grow this without bound.
  while (revokedTokens.size > 10_000) {
    const oldest = revokedTokens.keys().next().value;
    if (oldest === undefined) break;
    revokedTokens.delete(oldest);
  }
}

/** Issue a session cookie value: `<payload>.<hmac>`. */
export function createSession(secret: string, now = Date.now()): string {
  if (!secret) throw new Error('cannot create a session without a session secret');
  const payload: SessionPayload = {
    iat: now,
    exp: now + SESSION_TTL_MS,
    jti: crypto.randomBytes(16).toString('base64url'),
    v: sessionEpoch,
  };
  const encoded = base64url(JSON.stringify(payload));
  return `${encoded}.${sign(encoded, secret)}`;
}

function parseVerifiedPayload(
  token: string | undefined,
  secret: string,
): SessionPayload | null {
  if (!token || !secret || token.length > 4096) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;

  const payload = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  if (!timingSafeStringEqual(provided, sign(payload, secret))) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf-8'),
    ) as Partial<SessionPayload>;
    // Tokens minted before jti/iat existed are rejected outright: they are
    // the un-revocable year-long tokens this change exists to retire, and
    // re-claiming via the saved link takes one click.
    if (
      typeof parsed.exp !== 'number' ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.jti !== 'string' ||
      parsed.jti === '' ||
      typeof parsed.v !== 'number'
    ) {
      return null;
    }
    return parsed as SessionPayload;
  } catch {
    return null;
  }
}

export function verifySession(
  token: string | undefined,
  secret: string,
  now = Date.now(),
): boolean {
  const payload = parseVerifiedPayload(token, secret);
  if (!payload) return false;
  if (payload.v !== sessionEpoch) return false;
  if (payload.exp <= now) return false;
  if (payload.iat > now + 60_000) return false; // issued in the future
  if (payload.exp - payload.iat > SESSION_TTL_MS + 60_000) return false;
  if (revokedTokens.has(payload.jti)) return false;
  return true;
}

/**
 * Revoke one session token (logout). A copied cookie stops working at once
 * instead of living out its TTL. Returns true if a token was revoked.
 */
export function revokeSession(token: string | undefined, secret: string): boolean {
  const payload = parseVerifiedPayload(token, secret);
  if (!payload) return false;
  revokedTokens.set(payload.jti, payload.exp);
  pruneRevoked(Date.now());
  return true;
}

/** Revoke every outstanding session (e.g. after a suspected key leak). */
export function revokeAllSessions(): void {
  sessionEpoch += 1;
  revokedTokens.clear();
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

/** Minimal cookie header parser — avoids the cookie-parser dependency. */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        // A malformed cookie (`ac_session=%`) is treated as absent, not as a
        // 500 on every request until the user clears cookies by hand.
        return undefined;
      }
    }
  }
  return undefined;
}

/** True when this request actually arrived over HTTPS. */
export function isSecureRequest(req: Request): boolean {
  if ((req as Request & { secure?: boolean }).secure) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(',')[0]
    .trim()
    .toLowerCase();
  if (proto === 'https') return true;
  return Boolean(
    (req.socket as { encrypted?: boolean } | undefined)?.encrypted,
  );
}

let warnedPlainHttpProduction = false;

/**
 * `Secure` follows the transport, not NODE_ENV: forcing it in production over
 * plain HTTP (LAN/local prod) makes the browser drop the cookie and login
 * loops forever, while omitting it on an HTTPS staging deploy sends the
 * session in the clear. HTTPS request -> Secure, always; HTTP -> no Secure
 * (with a one-time warning in production), because a dropped cookie is a
 * broken login and the operator chose that transport.
 */
function cookieSecure(req: Request, config: AppConfig): boolean {
  const secure = isSecureRequest(req);
  if (!secure && config.isProduction && !warnedPlainHttpProduction) {
    warnedPlainHttpProduction = true;
    console.warn(
      '[auth] production request over plain HTTP: session cookie sent without Secure so the browser keeps it. Put TLS in front of this service.',
    );
  }
  return secure;
}

export function sessionCookie(token: string, secure: boolean): string {
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    `Expires=${new Date(Date.now() + SESSION_TTL_MS).toUTCString()}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearedSessionCookie(secure = false): string {
  const attrs = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  // Attribute parity with the cookie being cleared, Secure included.
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

// ---------------------------------------------------------------------------
// Access-key comparison and rate limiting
// ---------------------------------------------------------------------------

/**
 * Constant-time comparison, for access keys and bearer tokens alike. Both
 * sides are hashed first so a length mismatch does not return early and leak
 * the key length through timing.
 */
export function checkAccessKey(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  return timingSafeStringEqual(provided, expected);
}

export interface AuthRateLimiter {
  /** Whether a credential attempt from this IP may proceed right now. */
  check(ip: string, now?: number): { allowed: boolean; retryAfterMs: number };
  /** Record a failed attempt; returns the failure count in the window. */
  recordFailure(ip: string, now?: number): number;
  /** A correct credential clears the IP's failure history. */
  recordSuccess(ip: string): void;
  readonly maxFailuresPerIp: number;
}

/**
 * Sliding-window throttle for credential guessing (`?k=`, login form,
 * `x-access-key`/Bearer headers). Without it a 12-character key can be
 * brute-forced online at full speed, one log line per guess. Per-IP limit
 * stops a single guesser; a high global limit slows a distributed one
 * without letting it lock the operator out for long. A valid session cookie
 * is never throttled, so an attacker cannot lock out a signed-in browser.
 */
export function createAuthRateLimiter(
  options: {
    maxFailuresPerIp?: number;
    maxFailuresGlobal?: number;
    windowMs?: number;
  } = {},
): AuthRateLimiter {
  const maxFailuresPerIp = options.maxFailuresPerIp ?? 10;
  const maxFailuresGlobal = options.maxFailuresGlobal ?? 300;
  const windowMs = options.windowMs ?? 15 * 60_000;
  const failuresByIp = new Map<string, number[]>();
  let globalFailures: number[] = [];

  const prune = (list: number[], now: number): number[] =>
    list.filter((t) => now - t < windowMs);

  return {
    maxFailuresPerIp,
    check(ip, now = Date.now()) {
      globalFailures = prune(globalFailures, now);
      const mine = prune(failuresByIp.get(ip) ?? [], now);
      if (mine.length > 0) failuresByIp.set(ip, mine);
      else failuresByIp.delete(ip);

      const blockedBy =
        mine.length >= maxFailuresPerIp
          ? mine
          : globalFailures.length >= maxFailuresGlobal
            ? globalFailures
            : null;
      if (!blockedBy) return { allowed: true, retryAfterMs: 0 };
      return {
        allowed: false,
        retryAfterMs: Math.max(0, blockedBy[0] + windowMs - now),
      };
    },
    recordFailure(ip, now = Date.now()) {
      const mine = prune(failuresByIp.get(ip) ?? [], now);
      mine.push(now);
      failuresByIp.set(ip, mine);
      globalFailures = prune(globalFailures, now);
      globalFailures.push(now);
      // Bound memory against IP-spoofing floods.
      while (failuresByIp.size > 10_000) {
        const oldest = failuresByIp.keys().next().value;
        if (oldest === undefined) break;
        failuresByIp.delete(oldest);
      }
      return mine.length;
    },
    recordSuccess(ip) {
      failuresByIp.delete(ip);
    },
  };
}

/** One limiter per app config, shared by claimAccessKey and requireSession. */
const limitersByConfig = new WeakMap<AppConfig, AuthRateLimiter>();
export function authRateLimiter(config: AppConfig): AuthRateLimiter {
  let limiter = limitersByConfig.get(config);
  if (!limiter) {
    limiter = createAuthRateLimiter();
    limitersByConfig.set(config, limiter);
  }
  return limiter;
}

function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function isLoopback(req: Request): boolean {
  const ip = clientIp(req).replace(/^::ffff:/, '').toLowerCase();
  return ip === '::1' || ip.startsWith('127.') || ip === 'localhost';
}

/**
 * Fail closed when the signing secret is missing, the published dev default,
 * or (in production) too short — unless the request is loopback, where the
 * dev default is the intended local setup. Returns true if the request must
 * be refused.
 */
function secretUnusableFor(req: Request, config: AppConfig): boolean {
  const secret = config.sessionSecret;
  const unsafe =
    !secret ||
    secret === INSECURE_DEFAULT_SESSION_SECRET ||
    (config.isProduction && secret.length < 32);
  return unsafe && !isLoopback(req);
}

function sendMisconfigured(res: Response): void {
  res.status(503).json({
    error: 'auth_misconfigured',
    message:
      'SESSION_SECRET is not set to a private value, so sessions cannot be trusted. Set a long random SESSION_SECRET and restart.',
  });
}

function sendTooManyAttempts(res: Response, retryAfterMs: number): void {
  res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
  res.status(429).json({
    error: 'too_many_attempts',
    message: 'Too many wrong keys. Wait a few minutes and use your saved link.',
  });
}

/** Record a failure, logging only the first and the lockout (no log flood). */
function noteFailure(
  limiter: AuthRateLimiter,
  ip: string,
  what: string,
): void {
  const count = limiter.recordFailure(ip);
  if (count === 1 || count === limiter.maxFailuresPerIp) {
    console.warn(
      `[auth] ${what} from ${ip} (failure ${count} in window${count >= limiter.maxFailuresPerIp ? ', now throttled' : ''})`,
    );
  }
}

/** The access key presented via header, if any (x-access-key or Bearer). */
function presentedHeaderKey(req: Request): string | undefined {
  const headerKey = req.headers['x-access-key'];
  if (typeof headerKey === 'string' && headerKey !== '') return headerKey;
  const authorization = req.headers.authorization ?? '';
  const match = /^Bearer[ \t]+(.+)$/i.exec(authorization);
  if (match) return match[1].trim();
  return undefined;
}

function hasValidSession(req: Request, config: AppConfig): boolean {
  if ((req as KeyClaimedRequest).accessKeyClaimed) return true;
  return verifySession(readCookie(req, COOKIE_NAME), config.sessionSecret);
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/** The request URL with every `k` parameter removed, path-only. */
function urlWithoutKey(originalUrl: string | undefined): string {
  try {
    const url = new URL(originalUrl || '/', 'http://internal.invalid');
    // delete() removes duplicates and encoded spellings (`%6b=`) alike, and
    // rebuilding from pathname+search can never yield a protocol-relative
    // or off-site redirect target.
    url.searchParams.delete('k');
    const search = url.searchParams.toString();
    return `${url.pathname}${search ? `?${search}` : ''}${url.hash}` || '/';
  } catch {
    return '/';
  }
}

/**
 * Turn `?k=<access key>` into a session, and serve the three auth endpoints
 * (login / logout / session) so throttling, cookie attributes and logout
 * revocation live in one place. Mounted before the guard and before the
 * routes in app.ts, so the duplicate handlers there are unreachable.
 *
 * A browser navigation with a correct key is redirected to the same URL
 * without the key, so the secret does not sit in the address bar, in history,
 * or in a screenshot. Anything else (curl, fetch) is left alone and simply
 * carries on with the cookie now set.
 *
 * A WRONG key only refuses API requests. On static/health/page loads it is
 * ignored (but counted towards throttling): a stale bookmark must not break
 * asset loading or wedge the sign-in screen it needs to recover.
 */
export function claimAccessKey(config: AppConfig) {
  const limiter = authRateLimiter(config);
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = normalizePath(req.originalUrl || req.url || '/').toLowerCase();
    const ip = clientIp(req);

    if (config.authMode !== 'open') {
      const raw = req.query?.k;
      const provided = Array.isArray(raw) ? raw[0] : raw;
      if (typeof provided === 'string' && provided !== '') {
        const gate = limiter.check(ip);
        if (!gate.allowed) {
          if (isApiPath(path)) return sendTooManyAttempts(res, gate.retryAfterMs);
          // Page/asset load while throttled: serve it, mint nothing.
        } else if (!checkAccessKey(provided, config.accessKey)) {
          noteFailure(limiter, ip, 'a request presented the wrong access key');
          if (isApiPath(path)) {
            res.status(401).json({
              error: 'invalid_key',
              message: 'That access key is not right. Use the link you saved, or set AUTH_MODE=open.',
            });
            return;
          }
          // Non-API: fall through and let the page load to the sign-in screen.
        } else {
          if (secretUnusableFor(req, config)) return sendMisconfigured(res);
          limiter.recordSuccess(ip);
          res.setHeader(
            'Set-Cookie',
            sessionCookie(createSession(config.sessionSecret), cookieSecure(req, config)),
          );
          (req as KeyClaimedRequest).accessKeyClaimed = true;

          const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
          if (req.method === 'GET' && wantsHtml) {
            res.redirect(302, urlWithoutKey(req.originalUrl));
            return;
          }
        }
      }
    }

    // ---- auth endpoints ---------------------------------------------------
    if (path === '/api/auth/login' && req.method === 'POST') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (config.authMode === 'open' || (req as KeyClaimedRequest).accessKeyClaimed) {
        res.json({ ok: true });
        return;
      }
      const gate = limiter.check(ip);
      if (!gate.allowed) return sendTooManyAttempts(res, gate.retryAfterMs);
      const body = req.body as { key?: unknown; password?: unknown } | undefined;
      const value = body?.key ?? body?.password;
      if (!checkAccessKey(value, config.accessKey)) {
        noteFailure(limiter, ip, 'a sign-in attempt used the wrong key');
        res.status(401).json({ error: 'invalid_key', message: 'That key is not right.' });
        return;
      }
      if (secretUnusableFor(req, config)) return sendMisconfigured(res);
      limiter.recordSuccess(ip);
      res.setHeader(
        'Set-Cookie',
        sessionCookie(createSession(config.sessionSecret), cookieSecure(req, config)),
      );
      res.json({ ok: true });
      return;
    }

    if (path === '/api/auth/logout' && req.method === 'POST') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      // Revoke server-side, not just clear the cookie: a copied token must
      // stop working when the operator signs out.
      revokeSession(readCookie(req, COOKIE_NAME), config.sessionSecret);
      res.setHeader('Set-Cookie', clearedSessionCookie(cookieSecure(req, config)));
      res.json({ ok: true });
      return;
    }

    if (path === '/api/auth/session' && req.method === 'GET') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const requestId = (req as Request & { id?: string }).id;
      if (config.authMode === 'open') {
        res.json({ authenticated: true, authMode: config.authMode, requestId });
        return;
      }
      if (secretUnusableFor(req, config)) return sendMisconfigured(res);
      if (hasValidSession(req, config)) {
        res.json({ authenticated: true, authMode: config.authMode, requestId });
        return;
      }
      const headerKey = presentedHeaderKey(req);
      if (headerKey !== undefined) {
        const gate = limiter.check(ip);
        if (!gate.allowed) return sendTooManyAttempts(res, gate.retryAfterMs);
        if (checkAccessKey(headerKey, config.accessKey)) {
          limiter.recordSuccess(ip);
          res.json({ authenticated: true, authMode: config.authMode, requestId });
          return;
        }
        noteFailure(limiter, ip, 'a session check presented the wrong key');
      }
      // Truthful state: the client shows the sign-in screen on a 401 here.
      res.status(401).json({
        authenticated: false,
        authMode: config.authMode,
        requestId,
        error: 'unauthorized',
      });
      return;
    }

    // Guard/router agreement for spelling variants: requireSession is mounted
    // at '/api', which a path like '//api/status' or '/./api/status' does not
    // match, so the guard would never run even though the normalised path is
    // an API path. Enforce the same check here for those variants (literal
    // /api/* paths are left to requireSession so failures are not counted
    // twice). Without this, such requests fall through to the SPA shell.
    const literalPath = (req.originalUrl || req.url || '/').split('?')[0];
    if (
      config.authMode !== 'open' &&
      isApiPath(path) &&
      literalPath !== '/api' &&
      !literalPath.startsWith('/api/') &&
      !isPublicRoute(req.method, path)
    ) {
      if (secretUnusableFor(req, config)) return sendMisconfigured(res);
      if (!hasValidSession(req, config)) {
        const headerKey = presentedHeaderKey(req);
        let allowed = false;
        if (headerKey !== undefined) {
          const gate = limiter.check(ip);
          if (!gate.allowed) return sendTooManyAttempts(res, gate.retryAfterMs);
          allowed = checkAccessKey(headerKey, config.accessKey);
          if (allowed) limiter.recordSuccess(ip);
          else noteFailure(limiter, ip, 'an API request presented the wrong key');
        }
        if (!allowed) {
          res.status(401).json({
            error: 'unauthorized',
            message: 'Open your saved link (it carries ?k=...) once, and this browser stays signed in for 30 days.',
          });
          return;
        }
      }
    }

    next();
  };
}

/**
 * Deny by default. Anything under /api that is not explicitly public needs a
 * valid session cookie or the access key (`x-access-key` header, or
 * `Authorization: Bearer <access key>`). The session signing secret is never
 * accepted as a credential.
 */
export function requireSession(config: AppConfig) {
  const limiter = authRateLimiter(config);
  return (req: Request, res: Response, next: NextFunction): void => {
    // No check at all in open mode. The boot log and /api/status both say so.
    if (config.authMode === 'open') return next();

    // IMPORTANT: inside a middleware mounted with `app.use('/api', ...)`,
    // `req.path` is relative to the mount point ("/status", not "/api/status").
    // Using it here silently disables the entire check — which is exactly how
    // v1's auth ended up decorative. Always resolve the full path, normalised
    // the way the (case-insensitive, slash-tolerant) router sees it.
    const fullPath = normalizePath(req.originalUrl || req.url || '/');

    if (isPublicRoute(req.method, fullPath)) return next();
    if (!isApiPath(fullPath)) return next();

    if (secretUnusableFor(req, config)) return sendMisconfigured(res);

    // A valid cookie is never throttled: guessing attacks must not lock out
    // the operator's signed-in browser.
    if (hasValidSession(req, config)) return next();

    const headerKey = presentedHeaderKey(req);
    if (headerKey !== undefined) {
      const ip = clientIp(req);
      const gate = limiter.check(ip);
      if (!gate.allowed) return sendTooManyAttempts(res, gate.retryAfterMs);
      if (checkAccessKey(headerKey, config.accessKey)) {
        limiter.recordSuccess(ip);
        return next();
      }
      noteFailure(limiter, ip, 'an API request presented the wrong key');
    }

    res.status(401).json({
      error: 'unauthorized',
      message: 'Open your saved link (it carries ?k=...) once, and this browser stays signed in for 30 days.',
    });
  };
}
