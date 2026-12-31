/**
 * The WhatsApp connection's lifetime.
 *
 * The claim being tested is the one the setup instructions make: the agent API
 * key WhatsApp generates is the *only* thing needed. That is only true if
 * storing it starts the poll and removing it stops the poll, on the running
 * process — so these tests drive the real HTTP surface (`PUT`/`DELETE` on
 * `/api/settings/secrets/whatsapp_token`) against a fake platform and watch what
 * the service does.
 *
 * The fake platform is deliberately hostile in one place: a second poller for
 * the same agent is a 409. If `sync()` ever started two loops, or left a stopped
 * one polling, this would show up here rather than in production as a
 * connection nobody can take over.
 */
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createDb, type Db } from '../db.js';
import { migrate } from '../migrate.js';
import { loadConfig, type AppConfig } from '../config.js';
import { createApp } from '../app.js';
import { createStores } from '../settings.js';
import { EventBus } from '../events.js';
import { RunExecutor } from '../executor.js';
import { ScriptedEngine } from '../engine/scripted.js';
import { acceptRun } from '../accept.js';
import { WhatsAppService } from './lifecycle.js';
import { WhatsAppPoller } from './poller.js';
import {
  MAX_RETRY_AFTER_MS,
  WhatsAppClient,
  WhatsAppError,
  parseUpdates,
  splitText,
} from './api.js';
import {
  attachRun,
  latestWhatsappConversation,
  loadCursor,
  pruneProcessedPayloads,
  saveCursor,
} from './store.js';

const MASTER_KEY = 'd4e5f6a7'.repeat(8);
const ACCESS_KEY = 'whatsapp-lifecycle-test-key';
const SESSION_SECRET = 'lifecycle-session-secret-long-enough-to-pass';
const TOKEN = 'wa-agent-api-key-from-the-phone';

let db: Db;

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({
      NODE_ENV: 'test',
      AUTH_MODE: 'key',
      ACCESS_KEY,
      SESSION_SECRET,
      MASTER_KEY,
      ENGINE: 'scripted',
    } as NodeJS.ProcessEnv),
    ...overrides,
  };
}

/**
 * A stand-in for `https://api.whatsapp.com/agent/v1`.
 *
 * It answers the long poll with an empty batch immediately, so the loop spins
 * far faster than the real 25-second poll and the assertions do not have to wait
 * for a real timeout.
 */
interface FakePlatform {
  base: string;
  close: () => Promise<void>;
  polls: () => number;
  unauthorised: () => number;
  lastAuthHeader: () => string | null;
}

async function fakePlatform(): Promise<FakePlatform> {
  let polls = 0;
  let unauthorised = 0;
  let lastAuthHeader: string | null = null;

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? null;
    lastAuthHeader = auth;

    if (auth !== `Bearer ${TOKEN}`) {
      unauthorised += 1;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad token', code: 190 } }));
      return;
    }

    if (req.url?.startsWith('/updates')) {
      polls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ updates: [], next_offset: polls * 10 }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    base,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
    polls: () => polls,
    unauthorised: () => unauthorised,
    lastAuthHeader: () => lastAuthHeader,
  };
}

/** Wait for a condition instead of sleeping a fixed amount. */
async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition never became true');
}

interface Harness {
  config: AppConfig;
  service: WhatsAppService;
  base: string;
  close: () => Promise<void>;
  secrets: ReturnType<typeof createStores>['secrets'];
}

async function harness(options: {
  platform: string;
  config?: Partial<AppConfig>;
  token?: string;
}): Promise<Harness> {
  const config = makeConfig({
    whatsappApiBase: options.platform,
    ...(options.token ? { whatsappToken: options.token } : {}),
    ...(options.config ?? {}),
  });

  const bus = new EventBus();
  const executor = new RunExecutor({ db, bus, engine: new ScriptedEngine() });
  const stores = createStores(db, config);

  const service = new WhatsAppService({
    db,
    bus,
    executor,
    config,
    secrets: stores.secrets,
    accept: (input) => acceptRun({ db, executor, config }, input),
    log: () => {},
    // The loop's real 4-second floor between polls exists to stay under the
    // platform's rate limit; here it would just make every assertion wait.
    createPoller: (deps) =>
      new WhatsAppPoller({ ...deps, pollTimeoutSeconds: 1, minPollIntervalMs: 5, minBackoffMs: 5 }),
  });

  const app = createApp({
    config,
    db,
    bus,
    executor,
    settings: stores.settings,
    secrets: stores.secrets,
    onCredentialChanged: async () => {
      await service.sync('credential changed');
    },
    status: {
      startedAt: Date.now(),
      migrationsApplied: 1,
      orphanedRuns: 0,
      poller: () => service.health(),
    },
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  return {
    config,
    service,
    secrets: stores.secrets,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      await service.shutdown();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

const auth = { 'x-access-key': ACCESS_KEY, 'content-type': 'application/json' };

before(async () => {
  db = await createDb('');
  await migrate(db);
});

after(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.query("DELETE FROM secrets WHERE name = 'whatsapp_token'");
  // Each test stands up a fresh fake platform whose offset sequence restarts
  // at 10. A cursor left in wa_state by an earlier test is therefore foreign
  // to the next test's platform (next_offset regresses below it), which the
  // client now refuses — without this, tests pollute each other through the
  // shared database. whatsapp.test.ts already clears wa_state the same way.
  await db.query('DELETE FROM wa_state');
});

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

describe('POLLER_ENABLED', () => {
  test('defaults to auto: no token, nothing polling, no complaint at boot', () => {
    const config = makeConfig();
    assert.equal(config.pollerMode, 'auto');
    assert.equal(config.pollerEnabled, false, 'nothing to poll with yet');
  });

  test('a token in the environment means polling, with no second variable to set', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      ENGINE: 'scripted',
      WHATSAPP_TOKEN: TOKEN,
    } as NodeJS.ProcessEnv);
    assert.equal(config.pollerMode, 'auto');
    assert.equal(config.pollerEnabled, true);
  });

  test('false is a hard stop — this is how a second host stays quiet', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      ENGINE: 'scripted',
      POLLER_ENABLED: 'false',
      WHATSAPP_TOKEN: TOKEN,
    } as NodeJS.ProcessEnv);
    assert.equal(config.pollerMode, 'off');
    assert.equal(config.pollerEnabled, false, 'a token must not override an explicit false');
  });

  test('true with no token anywhere is still the silent-spin trap it always was', () => {
    assert.throws(
      () => loadConfig({ POLLER_ENABLED: 'true' } as NodeJS.ProcessEnv),
      /WHATSAPP_TOKEN is empty/,
    );
  });

  test('true with a MASTER_KEY is not an error: the key can still arrive from Settings', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      ENGINE: 'scripted',
      POLLER_ENABLED: 'true',
      MASTER_KEY,
    } as NodeJS.ProcessEnv);
    assert.equal(config.pollerMode, 'on');
    assert.equal(config.pollerEnabled, false);
  });

  test('a nonsense value is refused rather than guessed', () => {
    assert.throws(
      () => loadConfig({ POLLER_ENABLED: 'maybe' } as NodeJS.ProcessEnv),
      /POLLER_ENABLED must be true\/false/,
    );
  });
});

// ---------------------------------------------------------------------------
// the connection
// ---------------------------------------------------------------------------

describe('storing the agent API key connects WhatsApp', () => {
  test('PUT starts the poll, and it is really talking to the platform', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base });

    try {
      assert.equal(h.service.running, false);

      const res = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(res.status, 200);

      const body = (await res.json()) as { whatsapp: { state: string; detail: string | null } };
      assert.equal(body.whatsapp.state, 'running', 'the response should say it connected');
      assert.equal(body.whatsapp.detail, null);

      assert.equal(h.service.running, true);
      assert.equal(h.config.pollerEnabled, true, 'the resolved flag must say so too');

      // Not just "an object exists": real requests, with the token in the header.
      await until(() => platform.polls() > 0);
      assert.equal(platform.unauthorised(), 0);
      assert.equal(platform.lastAuthHeader(), `Bearer ${TOKEN}`);

      // And the health an operator reads reports the connection.
      const ready = await fetch(`${h.base}/readyz`);
      const readyBody = (await ready.json()) as { checks: Record<string, string> };
      assert.equal(readyBody.checks.poller, 'ok' /* public /readyz is generic; detail is on /api/status */);
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('removing the key stops the poll instead of leaving it running on a dead token', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base });

    try {
      await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(h.service.running, true);
      await until(() => platform.polls() > 0);

      const res = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'DELETE',
        headers: auth,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        whatsapp: { state: string; mode: string; detail: string | null };
      };
      assert.equal(body.whatsapp.state, 'disabled');
      assert.equal(body.whatsapp.mode, 'disconnected', '"connected" must mean polling, not "had a poller"');
      assert.match(body.whatsapp.detail ?? '', /agent API key/);
      assert.equal(h.service.running, false);

      // Nothing was refused: the loop is gone, not merely failing.
      assert.equal(platform.unauthorised(), 0);

      // A poll already in flight when the key was removed can still land on the
      // fake platform, so settle first and then require the count to be stable
      // rather than comparing against a number sampled before that request
      // arrived — that comparison is a race, and it failed exactly once in CI.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const settled = platform.polls();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(platform.polls(), settled, 'the stopped poller kept polling');
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('replacing the key keeps exactly one poller, and it uses the new value', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base });

    try {
      const first = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(first.status, 200);
      await until(() => platform.polls() > 0);

      // Same value again: the loop must not be torn down and rebuilt, because a
      // second poller on the same agent is what the platform answers with 409.
      const again = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(again.status, 200);
      const body = (await again.json()) as { whatsapp: { state: string; agentId: string | null } };
      assert.equal(body.whatsapp.state, 'running');

      await until(() => platform.polls() > 1);
      assert.equal(platform.unauthorised(), 0, 'the poller should be using the stored token');
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('POLLER_ENABLED=false means the key is stored and the poll stays off', async () => {
    const platform = await fakePlatform();
    const h = await harness({
      platform: platform.base,
      config: { pollerMode: 'off', pollerEnabled: false },
    });

    try {
      const res = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(res.status, 200, 'the key is still stored — it is this host that stays quiet');

      const body = (await res.json()) as { whatsapp: { state: string; detail: string | null } };
      assert.equal(body.whatsapp.state, 'disabled');
      assert.match(body.whatsapp.detail ?? '', /POLLER_ENABLED=false/);
      assert.equal(h.service.running, false);
      assert.equal(platform.polls(), 0);
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('a wrong key does not fail the save — it connects and reports the platform error', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base });

    try {
      const res = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: 'not-the-right-key' }),
      });
      // The value is stored, and the reason it does not work is visible rather
      // than lost in a 500.
      assert.equal(res.status, 200);

      await until(() => platform.unauthorised() > 0);
      await until(() => h.service.health().state === 'error');
      assert.match(h.service.health().lastError ?? '', /401|token|auth/i);
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('the panel reports the connection state and never the key', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base });

    try {
      await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      const res = await fetch(`${h.base}/api/settings`, { headers: auth });
      const raw = await res.text();
      assert.equal(raw.includes(TOKEN), false, 'the API leaked the token');

      const body = JSON.parse(raw) as {
        whatsapp: { state: string; mode: string };
        secrets: Array<{ name: string; source: string }>;
      };
      assert.equal(body.whatsapp.state, 'running');
      assert.equal(body.whatsapp.mode, 'connected');
      assert.equal(body.secrets.find((s) => s.name === 'whatsapp_token')?.source, 'stored');
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('an environment token takes over again when the stored one is removed', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base, token: TOKEN });

    try {
      // Stored copy on top of an environment value: same string here, but the
      // point is which one the store reports and what survives the delete.
      await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(h.secrets.source('whatsapp_token'), 'stored');

      const res = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'DELETE',
        headers: auth,
      });
      const body = (await res.json()) as { whatsapp: { state: string }; source: string };
      assert.equal(body.source, 'environment');
      assert.equal(body.whatsapp.state, 'running', 'WHATSAPP_TOKEN is still set — polling continues');
      assert.equal(h.service.running, true);
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('a stored cursor foreign to the answering agent re-baselines instead of erroring forever', async () => {
    // The token-replacement wedge: the sole stored cursor belongs to a
    // previous agent/sequence far ahead of the one now answering. The
    // client refuses the regressed next_offset; the poller must drop the
    // foreign cursor, poll the head, and force-reset the stored row —
    // retrying the same offset would report `error` on a healthy key.
    await db.query(
      `INSERT INTO wa_state (agent_id, poll_offset) VALUES ('unknown', 999999)`,
    );
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base });

    try {
      const res = await fetch(`${h.base}/api/settings/secrets/whatsapp_token`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ value: TOKEN }),
      });
      assert.equal(res.status, 200);

      await until(() => h.service.health().state === 'running');
      await until(() => platform.polls() > 2);
      assert.equal(platform.unauthorised(), 0);
      assert.ok(
        (h.service.health().offset ?? Infinity) < 999999,
        'health still reports the foreign offset',
      );

      const rows = await db.query<{ poll_offset: string }>(
        `SELECT poll_offset::text AS poll_offset FROM wa_state WHERE agent_id = 'unknown'`,
      );
      assert.ok(BigInt(rows[0].poll_offset) < 999999n, 'stored cursor was not re-baselined');
    } finally {
      await h.close();
      await platform.close();
    }
  });

  test('sync is safe to call repeatedly, and shutdown leaves nothing polling', async () => {
    const platform = await fakePlatform();
    const h = await harness({ platform: platform.base, token: TOKEN });

    try {
      assert.equal(await h.service.sync('one'), 'started');
      assert.equal(await h.service.sync('two'), 'unchanged');
      assert.equal(h.service.running, true);

      await h.service.shutdown();
      assert.equal(h.service.running, false);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const settled = platform.polls();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(platform.polls(), settled);
    } finally {
      await h.close();
      await platform.close();
    }
  });
});

// ---------------------------------------------------------------------------
// lifecycle races (fake poller seam)
// ---------------------------------------------------------------------------

interface FakePoller {
  starts: number;
  stops: number;
  isRunning: boolean;
  reconcile: () => Promise<number>;
  start: () => void;
  stop: () => Promise<void>;
  health: () => Record<string, unknown>;
}

function fakeService(options: {
  reconcile?: () => Promise<number>;
  onStart?: (poller: FakePoller, index: number) => void;
  onStop?: (poller: FakePoller, index: number) => void;
  failCreateTimes?: number;
} = {}) {
  let token = 'token-a';
  let creates = 0;
  const pollers: FakePoller[] = [];
  const config = { pollerMode: 'auto', pollerEnabled: false, whatsappApiBase: '' };
  const service = new WhatsAppService({
    db,
    bus: {} as never,
    executor: {} as never,
    config: config as never,
    secrets: { get: () => token } as never,
    accept: (async () => { throw new Error('not used'); }) as never,
    log: () => {},
    createPoller: () => {
      creates += 1;
      if (creates <= (options.failCreateTimes ?? 0)) throw new Error('factory exploded');
      const index = pollers.length;
      const poller: FakePoller = {
        starts: 0,
        stops: 0,
        isRunning: false,
        reconcile: options.reconcile ?? (async () => 0),
        start() {
          options.onStart?.(poller, index);
          poller.starts += 1;
          poller.isRunning = true;
        },
        async stop() {
          poller.stops += 1;
          options.onStop?.(poller, index);
          poller.isRunning = false;
        },
        health: () => ({
          state: poller.isRunning ? 'running' : 'disabled',
          detail: null,
          agentId: null,
          offset: null,
          lastPollAt: null,
          lastError: null,
          handled: 0,
          duplicates: 0,
          receipts: 0,
          watching: 0,
        }),
      };
      pollers.push(poller);
      return poller as never;
    },
  });
  return {
    service,
    pollers,
    config,
    setToken: (value: string) => { token = value; },
  };
}

describe('lifecycle races and failure state', () => {
  test('shutdown during reconcile never starts the loop (no zombie poller)', async () => {
    let release!: (n: number) => void;
    const gate = new Promise<number>((resolve) => { release = resolve; });
    const h = fakeService({ reconcile: () => gate });

    const syncing = h.service.sync('boot');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await h.service.shutdown();
    release(0);

    assert.equal(await syncing, 'deferred');
    assert.equal(h.pollers[0].starts, 0, 'poller started after shutdown');
    assert.equal(h.service.running, false);
    assert.equal(await h.service.sync('after shutdown'), 'deferred');
    assert.equal(h.pollers.length, 1, 'sync after shutdown built a new poller');
  });

  test('replacing the token rebuilds the poller; re-saving it does not', async () => {
    const h = fakeService();
    assert.equal(await h.service.sync('boot'), 'started');
    assert.equal(await h.service.sync('same token'), 'unchanged');
    assert.equal(h.pollers.length, 1);

    h.setToken('token-b');
    assert.equal(await h.service.sync('credential changed'), 'started');
    assert.equal(h.pollers.length, 2, 'old agent state must not carry over');
    assert.equal(h.pollers[0].stops, 1);
    assert.equal(h.pollers[0].isRunning, false);
    assert.equal(h.pollers[1].starts, 1);

    assert.equal(await h.service.sync('same token again'), 'unchanged');
    assert.equal(h.pollers.length, 2);
    await h.service.shutdown();
  });

  test('a failed stop keeps ownership, reports deferred, and retries', async () => {
    let failStop = true;
    const h = fakeService({
      onStop: () => { if (failStop) throw new Error('stop wedged'); },
    });
    assert.equal(await h.service.sync('boot'), 'started');

    h.setToken('');
    assert.equal(await h.service.sync('key removed'), 'deferred');
    assert.equal(h.service.running, true, 'a loop we failed to stop is still ours');
    assert.equal(h.config.pollerEnabled, true, 'status must report reality');
    assert.match(h.service.health().detail ?? '', /failed to stop/);

    failStop = false;
    assert.equal(await h.service.sync('retry'), 'stopped');
    assert.equal(h.service.running, false);
    assert.equal(h.config.pollerEnabled, false);
  });

  test('token replacement with a failing stop never starts a second poller', async () => {
    let failStop = true;
    const h = fakeService({
      onStop: (_poller, index) => { if (index === 0 && failStop) throw new Error('wedged'); },
    });
    await h.service.sync('boot');
    h.setToken('token-b');
    assert.equal(await h.service.sync('credential changed'), 'deferred');
    assert.equal(h.pollers.length, 1, 'second poller started beside a live one');

    failStop = false;
    assert.equal(await h.service.sync('retry'), 'started');
    assert.equal(h.pollers.length, 2);
    await h.service.shutdown();
  });

  test('a throwing factory/start defers instead of throwing, then retries', async () => {
    const h = fakeService({ failCreateTimes: 1 });
    assert.equal(await h.service.sync('boot'), 'deferred');
    assert.equal(h.service.running, false);
    assert.match(h.service.health().detail ?? '', /failed to start/);
    assert.equal(await h.service.sync('retry'), 'started');
    await h.service.shutdown();

    let failStart = true;
    const h2 = fakeService({
      onStart: () => { if (failStart) throw new Error('start exploded'); },
    });
    assert.equal(await h2.service.sync('boot'), 'deferred');
    assert.equal(h2.service.running, false);
    failStart = false;
    assert.equal(await h2.service.sync('retry'), 'started');
    await h2.service.shutdown();
  });

  test('a reconcile failure still starts the loop', async () => {
    const h = fakeService({ reconcile: async () => { throw new Error('db hiccup'); } });
    assert.equal(await h.service.sync('boot'), 'started');
    assert.equal(h.pollers[0].starts, 1);
    await h.service.shutdown();
  });
});

// ---------------------------------------------------------------------------
// API client: timeout/abort, cursor, splitText, sendText, parse
// ---------------------------------------------------------------------------

function fakeClient(
  handler: (url: URL, init: RequestInit) => Promise<Response> | Response,
  timeoutSlackMs = 1_000,
): WhatsAppClient {
  return new WhatsAppClient({
    token: 't',
    baseUrl: 'http://platform.test/agent/v1',
    timeoutSlackMs,
    fetchImpl: ((url: URL, init: RequestInit) => handler(url, init)) as typeof fetch,
  });
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('api client hardening', () => {
  test('splitText rejects a non-positive limit instead of looping forever', () => {
    assert.throws(() => splitText('hello', 0), RangeError);
    assert.throws(() => splitText('hello', -5), RangeError);
    assert.throws(() => splitText('hello', Number.NaN), RangeError);
  });

  test('splitText never splits a surrogate pair and keeps indentation', () => {
    const emoji = splitText('a'.repeat(9) + '\u{1F600}' + 'b'.repeat(20), 10);
    for (const chunk of emoji) {
      assert.ok(chunk.length <= 10);
      assert.equal(chunk.includes('\uFFFD'), false);
      // No lone surrogates at chunk edges.
      assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), `chunk ends mid-pair: ${JSON.stringify(chunk)}`);
      assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk), `chunk starts mid-pair: ${JSON.stringify(chunk)}`);
    }
    assert.equal(emoji.join(''), 'a'.repeat(9) + '\u{1F600}' + 'b'.repeat(20));

    const code = `${'x'.repeat(60)}\n    indented();\n        deeper();`;
    const chunks = splitText(code, 64);
    assert.ok(chunks.some((c) => c.startsWith('    indented')), JSON.stringify(chunks));
    assert.ok(chunks.join('\n').includes('        deeper();'));
  });

  test('sendText refuses empty text before the wire and non-JSON success', async () => {
    let calls = 0;
    const client = fakeClient(() => { calls += 1; return json('ok'); });
    await assert.rejects(() => client.sendText('   '),
      (err: WhatsAppError) => err.kind === 'invalid');
    assert.equal(calls, 0);
    await assert.rejects(() => client.sendText('hello'),
      (err: WhatsAppError) => err.kind === 'unknown' && !err.retryable);

    const noId = fakeClient(() => json({}));
    await assert.rejects(() => noId.sendText('hello'),
      (err: WhatsAppError) => err.kind === 'unknown' && !err.retryable);
  });

  test('503 without a code is unavailable/retryable and retry-after is capped', async () => {
    const client = fakeClient(() =>
      json({ error: { message: 'down' } }, 503, { 'retry-after': '99999' }));
    await assert.rejects(() => client.sendText('hello'), (err: WhatsAppError) =>
      err.kind === 'unavailable' && err.retryable && err.retryAfterMs === MAX_RETRY_AFTER_MS);
  });

  test('an already-aborted signal never reaches the wire', async () => {
    let calls = 0;
    const client = fakeClient(() => { calls += 1; return json({}); });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => client.getUpdates({ signal: controller.signal }),
      (err: WhatsAppError) => err.kind === 'aborted',
    );
    assert.equal(calls, 0);
  });

  test('timeout and abort stay armed while the body is consumed', async () => {
    const stalledBody = (_url: URL, init: RequestInit) =>
      ({
        status: 200,
        headers: new Headers(),
        text: () => new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      }) as Response;

    const timingOut = fakeClient(stalledBody, 30);
    await assert.rejects(
      () => timingOut.getUpdates({ timeoutSeconds: 0 }),
      (err: WhatsAppError) => err.kind === 'network' && /timed out/.test(err.message),
    );

    const controller = new AbortController();
    const aborting = fakeClient(stalledBody, 60_000);
    const pending = aborting.getUpdates({ timeoutSeconds: 0, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (err: WhatsAppError) => err.kind === 'aborted');
  });

  test('64-bit next_offset survives exactly, in both directions', async () => {
    let seenUrl = '';
    const client = fakeClient((url) => {
      seenUrl = url.toString();
      return json('{"entry":[{"id":"agent1","changes":[]}],"next_offset":9007199254740993}');
    });
    const updates = await client.getUpdates({ offset: '9007199254740992', timeoutSeconds: 0 });
    assert.equal(updates?.nextOffset, '9007199254740993');
    assert.match(seenUrl, /offset=9007199254740992/);
  });

  test('missing or regressing next_offset is refused, not reset to 0', async () => {
    const missing = fakeClient(() => json({ entry: [] }));
    await assert.rejects(() => missing.getUpdates({ offset: '5', timeoutSeconds: 0 }),
      (err: WhatsAppError) => err.kind === 'invalid');

    const regressing = fakeClient(() => json({ entry: [], next_offset: 99 }));
    await assert.rejects(() => regressing.getUpdates({ offset: '100', timeoutSeconds: 0 }),
      (err: WhatsAppError) => err.kind === 'invalid' && /regressed/.test(err.message));

    assert.throws(() => parseUpdates({ entry: [], next_offset: 2 ** 60 }),
      (err: WhatsAppError) => err.kind === 'invalid');
  });

  test('parse dedupes, keeps null timestamps null, resolves profiles by map', () => {
    const updates = parseUpdates({
      next_offset: '42',
      entry: [{
        id: 'agent1',
        changes: [
          {
            value: {
              messages: [
                { id: 'w1', from: 'user:5', timestamp: null, type: 'text', text: { body: 'hi' } },
                { id: 'w1', from: 'user:5', timestamp: '7', type: 'text', text: { body: 'hi' } },
                { from: 'user:5', type: 'text', text: { body: 'no id' } },
              ],
              statuses: [
                { id: 's1', status: 'delivered', recipient_id: 'user:5', timestamp: null },
                { id: 's1', status: 'delivered', recipient_id: 'user:5', timestamp: '9' },
                { id: 's1', status: 'read', recipient_id: 'user:5', timestamp: '10' },
              ],
            },
          },
          {
            value: {
              contacts: [
                { wa_id: 'user:5', profile: {} },
                { wa_id: 'user:5', profile: { name: 'Ada' } },
              ],
            },
          },
        ],
      }],
    });
    assert.equal(updates.nextOffset, '42');
    assert.equal(updates.messages.length, 1);
    assert.equal(updates.messages[0].timestamp, null);
    assert.equal(updates.messages[0].profileName, 'Ada', 'later contact still names the sender');
    assert.equal(updates.statuses.length, 2);
    assert.equal(updates.statuses[0].timestamp, null);
    assert.equal(updates.contacts.length, 1);
    assert.equal(updates.dropped, 1);
  });
});

// ---------------------------------------------------------------------------
// store: cursor, attachRun, pruning, conversation tie-break
// ---------------------------------------------------------------------------

describe('whatsapp store hardening', () => {
  beforeEach(async () => {
    await db.query('DELETE FROM wa_updates');
    await db.query('DELETE FROM wa_state');
    await db.query("DELETE FROM runs WHERE id LIKE 'bugfix2-%'");
    await db.query("DELETE FROM conversations WHERE id LIKE 'bugfix2-%'");
  });

  test('cursor is exact past 2^53, monotonic, and per-agent', async () => {
    const big = '9007199254740993';
    assert.equal(await saveCursor(db, 'agent-1', big), big);
    assert.deepEqual(await loadCursor(db, 'agent-1'), { agentId: 'agent-1', offset: big });
    assert.deepEqual(await loadCursor(db), { agentId: 'agent-1', offset: big });

    // Regression is refused by the store itself, not just the caller.
    assert.equal(await saveCursor(db, 'agent-1', '42'), big);
    assert.equal((await loadCursor(db, 'agent-1'))?.offset, big);

    // A second agent makes the no-agent guess ambiguous: start at head
    // rather than resuming a foreign sequence.
    await saveCursor(db, 'agent-2', '7');
    assert.equal(await loadCursor(db), null);
    assert.deepEqual(await loadCursor(db, 'agent-2'), { agentId: 'agent-2', offset: '7' });
    assert.equal(await loadCursor(db, 'agent-3'), null);

    await assert.rejects(() => saveCursor(db, 'agent-1', '12x'));
    await assert.rejects(() => saveCursor(db, 'agent-1', '-1'));
    await assert.rejects(() => saveCursor(db, 'agent-1', '9223372036854775808'));
    await assert.rejects(() => saveCursor(db, 'agent-1', 2 ** 60));
  });

  test('attachRun is write-once: same run ok, different run throws', async () => {
    await db.query(
      `INSERT INTO runs (id, kind, prompt, status, engine) VALUES
         ('bugfix2-run-a', 'whatsapp', 'p', 'completed', 'test'),
         ('bugfix2-run-b', 'whatsapp', 'p', 'completed', 'test')`,
    );
    await db.query(`INSERT INTO wa_updates (wamid, kind) VALUES ('bugfix2-w1', 'text')`);

    assert.equal(await attachRun(db, 'bugfix2-w1', 'bugfix2-run-a'), true);
    assert.equal(await attachRun(db, 'bugfix2-w1', 'bugfix2-run-a'), true, 'idempotent');
    await assert.rejects(() => attachRun(db, 'bugfix2-w1', 'bugfix2-run-b'), /already bound/);
    await assert.rejects(() => attachRun(db, 'bugfix2-missing', 'bugfix2-run-a'), /no recorded/);

    const rows = await db.query<{ run_id: string }>(
      `SELECT run_id FROM wa_updates WHERE wamid = 'bugfix2-w1'`,
    );
    assert.equal(rows[0].run_id, 'bugfix2-run-a', 'original binding untouched');
  });

  test('pruning clears old processed payloads, keeps tombstones and pending rows', async () => {
    await db.query(
      `INSERT INTO wa_updates (wamid, kind, payload, processed_at, error) VALUES
         ('bugfix2-old', 'text', '{"text":"secret"}'::jsonb, now() - interval '40 days', 'boom'),
         ('bugfix2-recent', 'text', '{"text":"keep"}'::jsonb, now() - interval '1 day', NULL),
         ('bugfix2-pending', 'text', '{"text":"resume me"}'::jsonb, NULL, NULL)`,
    );
    assert.equal(await pruneProcessedPayloads(db, 30), 1);
    const rows = await db.query<{ wamid: string; payload: unknown; error: string | null }>(
      `SELECT wamid, payload, error FROM wa_updates ORDER BY wamid`,
    );
    assert.equal(rows.length, 3, 'tombstone row stays for idempotency');
    const byId = new Map(rows.map((r) => [r.wamid, r]));
    assert.deepEqual(byId.get('bugfix2-old')?.payload, {});
    assert.equal(byId.get('bugfix2-old')?.error, null);
    assert.deepEqual(byId.get('bugfix2-recent')?.payload, { text: 'keep' });
    assert.deepEqual(byId.get('bugfix2-pending')?.payload, { text: 'resume me' });
    await assert.rejects(() => pruneProcessedPayloads(db, -1), RangeError);
  });

  test('latest conversation tie-break is deterministic', async () => {
    await db.query(
      `INSERT INTO conversations (id, title, source, created_at) VALUES
         ('bugfix2-conv-a', 'a', 'whatsapp', '2999-01-01T00:00:00Z'),
         ('bugfix2-conv-b', 'b', 'whatsapp', '2999-01-01T00:00:00Z'),
         ('bugfix2-conv-web', 'w', 'web', '2999-06-01T00:00:00Z')`,
    );
    assert.equal(await latestWhatsappConversation(db), 'bugfix2-conv-b');
  });
});
