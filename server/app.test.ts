/**
 * App factory tests — middleware order, readiness shape, error mapping and
 * static/SPA behaviour (bugs C1, M1, M2, M3, L2 in the bug report).
 * Auth-route coverage itself lives in auth.test.ts.
 */
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { createApp } from './app.js';
import { createStores } from './settings.js';
import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { loadConfig, type AppConfig } from './config.js';
import { EventBus } from './events.js';
import { RunExecutor } from './executor.js';
import { ScriptedEngine } from './engine/scripted.js';

const SECRET = 'test-session-secret-that-is-definitely-long-enough';
const ACCESS_KEY = 'access-key-for-tests-123456';

let db: Db;
const servers: Server[] = [];

before(async () => {
  db = await createDb('');
  await migrate(db);
});

after(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await db.close();
});

async function serve(overrides: Partial<AppConfig> = {}, env: Record<string, string> = {}): Promise<string> {
  const config: AppConfig = {
    ...loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: SECRET,
      ACCESS_KEY,
      ENGINE: 'scripted',
      ...env,
    } as NodeJS.ProcessEnv),
    ...overrides,
  };
  const bus = new EventBus();
  const app = createApp({
    config,
    db,
    bus,
    executor: new RunExecutor({ db, bus, engine: new ScriptedEngine() }),
    ...createStores(db, config),
    status: { startedAt: Date.now(), migrationsApplied: 1, orphanedRuns: 0 },
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('auth guard placement', () => {
  test('session and logout are not public; session is truthful', async () => {
    const base = await serve();
    const anon = await fetch(`${base}/api/auth/session`);
    assert.equal(anon.status, 401);
    assert.notEqual(((await anon.json()) as { authenticated?: boolean }).authenticated, true);

    const authed = await fetch(`${base}/api/auth/session`, {
      headers: { 'x-access-key': ACCESS_KEY },
    });
    assert.equal(authed.status, 200);
    assert.equal(((await authed.json()) as { authenticated: boolean }).authenticated, true);
  });

  test('login works through the claim middleware (body parsed first)', async () => {
    const base = await serve();
    const good = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ACCESS_KEY }),
    });
    assert.equal(good.status, 200);
    assert.match(good.headers.get('set-cookie') ?? '', /ac_session=/);
  });

  test('login in open mode succeeds instead of 401ing forever', async () => {
    const base = await serve({}, { AUTH_MODE: 'open' });
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'whatever' }),
    });
    assert.equal(res.status, 200);
    const session = await fetch(`${base}/api/auth/session`);
    assert.equal(session.status, 200);
    assert.equal(((await session.json()) as { authMode: string }).authMode, 'open');
  });

  test('security headers are present even on 401s', async () => {
    const base = await serve();
    const res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.ok(res.headers.get('x-request-id'));
  });
});

describe('readyz', () => {
  test('public shape is generic: no error text, key source or poller detail', async () => {
    const base = await serve({}, { ENGINE: 'antigravity' });
    const res = await fetch(`${base}/readyz`);
    // No engine key: degraded, but still ready so Settings stays reachable.
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      degraded: boolean;
      checks: Record<string, string>;
      migrationsApplied?: number;
    };
    assert.equal(body.ok, true);
    assert.equal(body.degraded, true);
    assert.equal(body.checks.database, 'ok');
    assert.equal(body.checks.engine, 'error');
    assert.equal(body.migrationsApplied, undefined);
    for (const value of Object.values(body.checks)) {
      assert.match(value, /^(ok|error|degraded)$/);
    }
  });

  test('scripted engine is ready and not degraded; detail is behind auth', async () => {
    const base = await serve();
    const ready = (await (await fetch(`${base}/readyz`)).json()) as {
      degraded: boolean;
      checks: Record<string, string>;
    };
    assert.equal(ready.degraded, false);
    assert.equal(ready.checks.engine, 'ok');

    const status = await fetch(`${base}/api/status`, {
      headers: { 'x-access-key': ACCESS_KEY },
    });
    const body = (await status.json()) as { engineKeySource: string };
    assert.equal(body.engineKeySource, 'not-needed');
  });
});

describe('error handler', () => {
  test('malformed JSON is a 400, not a 500', async () => {
    const base = await serve();
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'bad_request');
  });

  test('oversized body is a 413, not a 500', async () => {
    const base = await serve();
    const res = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-access-key': ACCESS_KEY },
      body: JSON.stringify({ prompt: 'x'.repeat(2 * 1024 * 1024) }),
    });
    assert.equal(res.status, 413);
    assert.equal(((await res.json()) as { error: string }).error, 'payload_too_large');
  });
});

describe('static and SPA fallback', () => {
  test('unhashed assets revalidate; missing assets 404; routes serve the SPA', async () => {
    const base = await serve();

    const js = await fetch(`${base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('cache-control') ?? '', /no-cache/);
    await js.text();

    const missing = await fetch(`${base}/no-such-asset.js`);
    assert.equal(missing.status, 404);
    assert.doesNotMatch(missing.headers.get('content-type') ?? '', /text\/html/);
    await missing.text();

    const spa = await fetch(`${base}/some/client/route`);
    assert.equal(spa.status, 200);
    assert.match(spa.headers.get('content-type') ?? '', /text\/html/);
    await spa.text();
  });

  test('a stale wrong ?k= does not break asset loading', async () => {
    const base = await serve();
    const res = await fetch(`${base}/app.js?k=stale-wrong-key`);
    assert.equal(res.status, 200);
    await res.text();
  });

  test('404 does not reflect the requested path', async () => {
    const base = await serve();
    const res = await fetch(`${base}/missing-<script>.js`);
    assert.equal(res.status, 404);
    assert.doesNotMatch(await res.text(), /script/);
  });
});
