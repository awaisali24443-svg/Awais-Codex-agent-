/**
 * Auth tests — the regression guard for deny-by-default.
 *
 * The first version of `requireSession` read `req.path` inside a middleware
 * mounted at `/api`, where Express makes it relative ("/status"), so every
 * request fell through unauthenticated. These tests exist so that can never
 * happen again silently.
 */
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { createApp } from './app.js';
import { createStores } from './settings.js';
import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { loadConfig } from './config.js';
import {
  INSECURE_DEFAULT_SESSION_SECRET,
  SESSION_TTL_MS,
  checkAccessKey,
  claimAccessKey,
  clearedSessionCookie,
  createAuthRateLimiter,
  createSession,
  isPublicRoute,
  normalizePath,
  readCookie,
  requireSession,
  revokeAllSessions,
  revokeSession,
  sessionCookie,
  verifySession,
} from './auth.js';
import { request as httpRequest } from 'node:http';
import { createHmac } from 'node:crypto';
import { EventBus } from './events.js';
import { RunExecutor } from './executor.js';
import { ScriptedEngine } from './engine/scripted.js';

const SECRET = 'test-session-secret-that-is-definitely-long-enough';
const ACCESS_KEY = 'access-key-for-tests-123456';

let db: Db;
let server: Server;
let base: string;

before(async () => {
  db = await createDb('');
  await migrate(db);

  const config = loadConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: SECRET,
    ACCESS_KEY: ACCESS_KEY,
  } as NodeJS.ProcessEnv);

  const app = createApp({
    config,
    db,
    bus: new EventBus(),
    executor: new RunExecutor({ db, bus: new EventBus(), engine: new ScriptedEngine() }),
    ...createStores(db, config),
    status: { startedAt: Date.now(), migrationsApplied: 1, orphanedRuns: 0 },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

describe('session tokens', () => {
  test('round-trip', () => {
    const token = createSession(SECRET);
    assert.equal(verifySession(token, SECRET), true);
  });

  test('reject a token signed with a different secret', () => {
    assert.equal(verifySession(createSession(SECRET), 'a-different-secret'), false);
  });

  test('reject a tampered payload', () => {
    const token = createSession(SECRET);
    const [, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ exp: Date.now() + 1e9 })).toString('base64url');
    assert.equal(verifySession(`${forged}.${mac}`, SECRET), false);
  });

  test('reject an expired token', () => {
    // Derived from the real TTL: a hardcoded 31 days silently stopped testing
    // expiry the moment the session lifetime changed.
    const token = createSession(SECRET, Date.now() - SESSION_TTL_MS - 60_000);
    assert.equal(verifySession(token, SECRET), false);
  });

  test('reject malformed input', () => {
    for (const bad of [undefined, '', 'no-dot', '.', 'a.b.c']) {
      assert.equal(verifySession(bad, SECRET), false);
    }
  });
});

describe('cookie parsing', () => {
  test('find a cookie among many', () => {
    const req = { headers: { cookie: 'a=1; ac_session=abc.def; b=2' } } as never;
    assert.equal(readCookie(req, 'ac_session'), 'abc.def');
  });

  test('return undefined when absent', () => {
    assert.equal(readCookie({ headers: {} } as never, 'ac_session'), undefined);
  });
});

describe('public route list', () => {
  test('only the health checks are public', () => {
    assert.equal(isPublicRoute('GET', '/healthz'), true);
    assert.equal(isPublicRoute('GET', '/readyz'), true);
    // The sign-in screen posts here; it is how a session is obtained.
    assert.equal(isPublicRoute('POST', '/api/auth/login'), true);
    // A GET on it is not public — only the exact method that is needed.
    assert.equal(isPublicRoute('GET', '/api/auth/login'), false);
    // Health is GET-only.
    assert.equal(isPublicRoute('POST', '/healthz'), false);
    // Everything else is denied.
    assert.equal(isPublicRoute('GET', '/api/status'), false);
    assert.equal(isPublicRoute('GET', '/api/memory'), false);
    assert.equal(isPublicRoute('GET', '/api/runs'), false);
    assert.equal(isPublicRoute('POST', '/api/runs'), false);
  });
});

describe('access key check', () => {
  test('accepts the exact key only', () => {
    assert.equal(checkAccessKey(ACCESS_KEY, ACCESS_KEY), true);
    assert.equal(checkAccessKey('wrong', ACCESS_KEY), false);
    assert.equal(checkAccessKey(undefined, ACCESS_KEY), false);
    assert.equal(checkAccessKey(123, ACCESS_KEY), false);
    assert.equal(checkAccessKey(ACCESS_KEY, ''), false);
  });
});

describe('http surface (deny by default)', () => {
  test('public endpoints answer without a session', async () => {
    for (const path of ['/healthz', '/readyz']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, `${path} should be public`);
    }
  });

  test('every /api route is 401 without a session', async () => {
    const gets = [
      '/api/status',
      '/api/auth/session',
      '/api/runs',
      '/api/runs/active',
      '/api/runs/some-id',
      '/api/runs/some-id/stream',
      '/api/runs/some-id/artifacts',
      '/api/artifacts/some-id/download',
      '/api/budget',
      '/api/conversations',
      '/api/conversations/some-id/messages',
      '/api/memory',
      '/api/memory/profile',
      '/api/settings',
      '/api/settings/secrets',
    ];
    for (const path of gets) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 401, `GET ${path} must not be reachable unauthenticated`);
    }
    const writes: Array<[string, string]> = [
      ['POST', '/api/runs'],
      ['POST', '/api/runs/some-id/cancel'],
      ['POST', '/api/memory'],
      ['POST', '/api/memory/search'],
      ['POST', '/api/memory/clear'],
      ['PUT', '/api/memory/some-id'],
      ['DELETE', '/api/memory/some-id'],
      ['PUT', '/api/settings/some_key'],
      ['DELETE', '/api/settings/some_key'],
      ['PUT', '/api/settings/secrets/some_name'],
      ['DELETE', '/api/settings/secrets/some_name'],
    ];
    for (const [method, path] of writes) {
      const res = await fetch(`${base}${path}`, { method });
      assert.equal(res.status, 401, `${method} ${path} must not be reachable unauthenticated`);
    }
  });

  test('a wrong bearer token is rejected', async () => {
    const res = await fetch(`${base}/api/status`, {
      headers: { Authorization: 'Bearer not-the-secret' },
    });
    assert.equal(res.status, 401);
  });

  test('the ?k= link hands back a session and strips the key', async () => {
    const claimed = await fetch(`${base}/api/status?k=${ACCESS_KEY}`, {
      // A browser navigation: the key must not stay in the address bar.
      headers: { accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual',
    });
    assert.equal(claimed.status, 302);
    assert.equal(claimed.headers.get('location'), '/api/status');

    const cookie = claimed.headers.get('set-cookie') ?? '';
    assert.match(cookie, /ac_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);

    const authed = await fetch(`${base}/api/status`, {
      headers: { cookie: cookie.split(';')[0] },
    });
    assert.equal(authed.status, 200, 'the session from the link must be accepted');

    const body = (await authed.json()) as { version: number; dailyRunBudget: number };
    assert.equal(body.version, 2);
    assert.equal(body.dailyRunBudget, 100);
  });

  test('a wrong key is refused and sets no session', async () => {
    const res = await fetch(`${base}/api/status?k=not-the-key`, {
      headers: { accept: 'text/html' },
      redirect: 'manual',
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('set-cookie'), null, 'a bad key must never mint a session');
  });

  test('curl-style requests are served directly instead of redirected', async () => {
    // No text/html in Accept: a script asking with ?k= wants an answer, not a
    // redirect it has to follow.
    const res = await fetch(`${base}/api/status?k=${ACCESS_KEY}`, {
      headers: { accept: '*/*' },
      redirect: 'manual',
    });
    assert.equal(res.status, 200);
  });

  test('the sign-in form accepts the key and refuses a wrong one', async () => {
    const good = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ACCESS_KEY }),
    });
    assert.equal(good.status, 200);
    const cookie = good.headers.get('set-cookie') ?? '';
    assert.match(cookie, /ac_session=/);

    const bad = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'guessing' }),
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get('set-cookie'), null);
  });

  test('the x-access-key header works without a session', async () => {
    const ok = await fetch(`${base}/api/status`, { headers: { 'x-access-key': ACCESS_KEY } });
    assert.equal(ok.status, 200);

    const bad = await fetch(`${base}/api/status`, { headers: { 'x-access-key': 'nope' } });
    assert.equal(bad.status, 401);
  });

  test('a bearer token equal to the session secret is REJECTED', async () => {
    // The signing secret must never double as a credential: the published
    // dev-default secret was a working bearer token on fallback deploys.
    const res = await fetch(`${base}/api/status`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.equal(res.status, 401);
  });

  test('a bearer token equal to the access key is accepted (for scripts)', async () => {
    const res = await fetch(`${base}/api/status`, {
      headers: { Authorization: `Bearer ${ACCESS_KEY}` },
    });
    assert.equal(res.status, 200);
  });

  test('unknown /api routes return JSON 404, not HTML', async () => {
    const res = await fetch(`${base}/api/does-not-exist`, {
      headers: { 'x-access-key': ACCESS_KEY },
    });
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  });
});

describe('session revocation and lifetime', () => {
  test('TTL is 30 days, not a year', () => {
    assert.equal(SESSION_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  });

  test('a revoked token stops verifying immediately', () => {
    const token = createSession(SECRET);
    assert.equal(verifySession(token, SECRET), true);
    assert.equal(revokeSession(token, SECRET), true);
    assert.equal(verifySession(token, SECRET), false);
  });

  test('legacy tokens without jti/iat are rejected', () => {
    // Pre-fix tokens were {exp} only and lived a year with no revocation.
    const payload = Buffer.from(
      JSON.stringify({ exp: Date.now() + SESSION_TTL_MS }),
    ).toString('base64url');
    const mac = createHmac('sha256', SECRET).update(payload).digest('base64url');
    assert.equal(verifySession(`${payload}.${mac}`, SECRET), false);
  });

  test('empty secret can neither mint nor verify', () => {
    assert.throws(() => createSession(''));
    assert.equal(verifySession(createSession(SECRET), ''), false);
  });

  test('logout revokes the cookie server-side and clears it', async () => {
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ACCESS_KEY }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

    const before = await fetch(`${base}/api/auth/session`, { headers: { cookie } });
    assert.equal(before.status, 200);
    assert.equal(((await before.json()) as { authenticated: boolean }).authenticated, true);

    const logout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie },
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') ?? '', /ac_session=;.*Max-Age=0/);

    // The copied cookie is dead, not merely cleared from this browser.
    const after = await fetch(`${base}/api/status`, { headers: { cookie } });
    assert.equal(after.status, 401);
  });

  test('session endpoint tells the truth unauthenticated', async () => {
    const res = await fetch(`${base}/api/auth/session`);
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { authenticated: boolean }).authenticated, false);
  });
});

describe('malformed cookies and key handling', () => {
  test('readCookie treats an undecodable value as absent', () => {
    const req = { headers: { cookie: 'ac_session=%' } } as never;
    assert.equal(readCookie(req, 'ac_session'), undefined);
    const req2 = { headers: { cookie: 'ac_session=%E0%A4%A' } } as never;
    assert.equal(readCookie(req2, 'ac_session'), undefined);
  });

  test('a malformed session cookie is a 401, not a 500', async () => {
    const res = await fetch(`${base}/api/status`, {
      headers: { cookie: 'ac_session=%' },
    });
    assert.equal(res.status, 401);
  });

  test('a wrong ?k= does not break non-API routes', async () => {
    for (const path of ['/healthz', '/readyz']) {
      const res = await fetch(`${base}${path}?k=stale-wrong-key`);
      assert.equal(res.status, 200, `${path} must load despite a stale ?k=`);
      assert.equal(res.headers.get('set-cookie'), null);
    }
  });

  test('redirect strips every k parameter and keeps the rest', async () => {
    const res = await fetch(`${base}/api/status?x=1&k=${ACCESS_KEY}&k=second&y=k%3Dkept`, {
      headers: { accept: 'text/html' },
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    const location = res.headers.get('location') ?? '';
    assert.ok(!/(^|[?&])k=/.test(location), `key must not survive in ${location}`);
    assert.match(location, /x=1/);
    assert.match(location, /y=k%3Dkept/);
  });

  test('checkAccessKey rejects different-length keys', () => {
    assert.equal(checkAccessKey('short', ACCESS_KEY), false);
    assert.equal(checkAccessKey(`${ACCESS_KEY}-extra`, ACCESS_KEY), false);
    assert.equal(checkAccessKey('', ACCESS_KEY), false);
  });
});

describe('path normalisation (guard/router agreement)', () => {
  test('normalizePath collapses encodings, slashes and dot segments', () => {
    assert.equal(normalizePath('/api/status'), '/api/status');
    assert.equal(normalizePath('//api//status/'), '/api/status');
    assert.equal(normalizePath('/api%2fstatus'), '/api/status');
    assert.equal(normalizePath('/%61pi/status'), '/api/status');
    assert.equal(normalizePath('/api/./status'), '/api/status');
    assert.equal(normalizePath('/api/x/../status'), '/api/status');
    assert.equal(normalizePath('/healthz//'), '/healthz');
    assert.equal(normalizePath('/'), '/');
  });

  test('public routes match normalised spellings only for the right method', () => {
    assert.equal(isPublicRoute('GET', '/healthz/'), true);
    assert.equal(isPublicRoute('GET', '/HEALTHZ'), true);
    assert.equal(isPublicRoute('POST', '/api/auth/login/'), true);
    assert.equal(isPublicRoute('GET', '/api/auth/login'), false);
    assert.equal(isPublicRoute('GET', '/api/status'), false);
  });

  test('encoded/case variants of API routes are never served unauthenticated', async () => {
    // Raw http: fetch/URL would normalise some of these away before sending.
    const port = (server.address() as AddressInfo).port;
    const rawGet = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port, path, method: 'GET' },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
    for (const path of [
      '/API/STATUS',
      '/Api/Status',
      '//api/status',
      '/api//status',
      '/api%2fstatus',
      '/%61pi/status',
      '/api/./status',
      '/api/%2e%2e/api/status',
      '/./api/status',
      '///api/status',
    ]) {
      const status = await rawGet(path);
      assert.notEqual(status, 200, `${path} must not bypass the guard`);
      assert.ok(status === 401 || status === 404, `${path} -> ${status}`);
    }
  });
});

describe('cookie attributes', () => {
  test('Secure follows the flag, cleared cookie has parity', () => {
    assert.match(sessionCookie('tok', true), /; Secure/);
    assert.doesNotMatch(sessionCookie('tok', false), /Secure/);
    assert.match(clearedSessionCookie(true), /Max-Age=0.*Secure/);
    assert.doesNotMatch(clearedSessionCookie(false), /Secure/);
    assert.match(sessionCookie('tok', false), /Max-Age=2592000/);
  });
});

describe('rate limiter', () => {
  test('blocks after the failure budget and recovers after the window', () => {
    const limiter = createAuthRateLimiter({
      maxFailuresPerIp: 3,
      maxFailuresGlobal: 100,
      windowMs: 60_000,
    });
    const t0 = 1_000_000;
    assert.equal(limiter.check('1.2.3.4', t0).allowed, true);
    limiter.recordFailure('1.2.3.4', t0);
    limiter.recordFailure('1.2.3.4', t0 + 1);
    assert.equal(limiter.check('1.2.3.4', t0 + 2).allowed, true);
    limiter.recordFailure('1.2.3.4', t0 + 2);
    const blocked = limiter.check('1.2.3.4', t0 + 3);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterMs > 0);
    // Other IPs are unaffected; the window expiry frees this one.
    assert.equal(limiter.check('5.6.7.8', t0 + 3).allowed, true);
    assert.equal(limiter.check('1.2.3.4', t0 + 60_001).allowed, true);
  });

  test('a success clears the failure history', () => {
    const limiter = createAuthRateLimiter({ maxFailuresPerIp: 2, windowMs: 60_000 });
    limiter.recordFailure('1.2.3.4');
    limiter.recordSuccess('1.2.3.4');
    limiter.recordFailure('1.2.3.4');
    assert.equal(limiter.check('1.2.3.4').allowed, true);
  });
});

describe('unsafe session secret fails closed off-loopback', () => {
  const fakeConfig = {
    authMode: 'key',
    accessKey: ACCESS_KEY,
    sessionSecret: INSECURE_DEFAULT_SESSION_SECRET,
    isProduction: false,
  } as never;

  function fakeExchange(ip: string) {
    const req = {
      method: 'GET',
      originalUrl: '/api/status',
      url: '/api/status',
      headers: {},
      query: {},
      ip,
      socket: { remoteAddress: ip },
    } as never;
    const res = {
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
      setHeader() {},
    };
    return { req, res };
  }

  test('public request with the published default secret gets 503', () => {
    const { req, res } = fakeExchange('203.0.113.9');
    let nextCalled = false;
    requireSession(fakeConfig)(req, res as never, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
  });

  test('loopback dev with the default secret still reaches the guard', () => {
    const { req, res } = fakeExchange('127.0.0.1');
    requireSession(fakeConfig)(req, res as never, () => {});
    assert.equal(res.statusCode, 401); // no credentials, but not misconfigured
  });

  test('claimAccessKey refuses to mint sessions off-loopback', () => {
    const { req, res } = fakeExchange('203.0.113.9');
    (req as { query: Record<string, string> }).query = { k: ACCESS_KEY };
    claimAccessKey(fakeConfig)(req, res as never, () => {});
    assert.equal(res.statusCode, 503);
  });
});

// Last: these poison shared state (per-IP throttle, session epoch) by design.
describe('throttling and epoch revocation (stateful, runs last)', () => {
  test('repeated wrong logins throttle even the correct key', async () => {
    let saw429 = false;
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: `guess-${i}` }),
      });
      if (res.status === 429) {
        saw429 = true;
        assert.ok(res.headers.get('retry-after'));
      } else {
        assert.equal(res.status, 401);
      }
    }
    assert.equal(saw429, true, 'guessing must eventually be throttled');
    const correct = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ACCESS_KEY }),
    });
    assert.equal(correct.status, 429);
  });

  test('revokeAllSessions kills outstanding tokens, new ones still work', () => {
    const token = createSession(SECRET);
    assert.equal(verifySession(token, SECRET), true);
    revokeAllSessions();
    assert.equal(verifySession(token, SECRET), false);
    assert.equal(verifySession(createSession(SECRET), SECRET), true);
  });
});
