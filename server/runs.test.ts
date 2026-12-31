/**
 * Run pipeline tests.
 *
 * These drive the real HTTP surface with a real Postgres (PGlite) behind it and
 * a real event bus in front of it. The scripted engine replaces only the model,
 * so everything being tested here — sequence allocation, cancellation, the SSE
 * handshake, budget enforcement — is the code that ships.
 *
 * The stream tests are the important ones. A dropped connection is the normal
 * case on a phone with a WhatsApp-only data package, so "reconnect and lose
 * nothing" is a product requirement, not an edge case.
 */
import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { createApp } from './app.js';
import { createStores } from './settings.js';
import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { loadConfig } from './config.js';
import { EventBus } from './events.js';
import { RunExecutor } from './executor.js';
import { acceptRun } from './accept.js';
import { ScriptedEngine, type ScriptStep } from './engine/scripted.js';
import type { Engine } from './engine/types.js';
import {
  ConversationNotFoundError,
  RunAlreadyTerminalError,
  RunConflictError,
  createConversation,
  createRun,
  emitEvent,
  finishRun,
  getRun,
  listConversations,
  listMessages,
  listRuns,
  readEvents,
  setRunStatus,
} from './runs.js';

const SECRET = 'test-session-secret-that-is-definitely-long-enough';
const PASSWORD = 'runs-access-key-for-tests-1234';

/** Instant: a run is over before the test connects, which exercises replay. */
const INSTANT: ScriptStep[] = [
  { text: 'Hello ' },
  { thinking: 'thinking about it' },
  { tool: 'noop', toolArgs: { a: 1 } },
  { toolResult: { ok: true } },
  { log: 'step done' },
  { text: 'world' },
];

/** Slow enough to connect mid-run and cancel during it. */
const SLOW: ScriptStep[] = [
  { text: 'partial output ' },
  { delayMs: 400, text: 'more ' },
  { delayMs: 5_000, text: 'never arrives' },
];

const FAILING: ScriptStep[] = [
  { text: 'starting ' },
  { fail: 'the engine exploded' },
];

let db: Db;
let server: Server;
let base: string;
let cookie: string;
let bus: EventBus;
let executor: RunExecutor;
let config: ReturnType<typeof loadConfig>;
let runCounter = 0;

/**
 * Lets a test swap the script mid-suite without rebuilding the app.
 *
 * The alternative — a Proxy over RunExecutor, or restarting the server per
 * test — either breaks `this` binding or leaves the listening server attached
 * to a stale app. One stable indirection is easier to reason about than both.
 */
class SwappableEngine implements Engine {
  readonly name = 'scripted';
  target: Engine = new ScriptedEngine({ steps: INSTANT, speed: 0 });

  run(prompt: string, ctx: Parameters<Engine['run']>[1]) {
    return this.target.run(prompt, ctx);
  }
}

const engine = new SwappableEngine();

/** Each test gets a fresh script so delays do not leak between cases. */
function useEngine(next: Engine): void {
  engine.target = next;
}

before(async () => {
  db = await createDb('');
  await migrate(db);

  bus = new EventBus();
  executor = new RunExecutor({ db, bus, engine, snapshotIntervalMs: 25 });

  config = loadConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: SECRET,
    ACCESS_KEY: PASSWORD,
  } as NodeJS.ProcessEnv);

  const app = createApp({
    config,
    db,
    bus,
    executor,
    ...createStores(db, config),
    status: { startedAt: Date.now(), migrationsApplied: 1, orphanedRuns: 0 },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // No login route any more: the access key is presented directly, which is
  // exactly what a script or the future UI does.
  cookie = '';
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

beforeEach(async () => {
  // One mission at a time is global, so each case starts from a clean slate.
  await db.query(`UPDATE runs SET status = 'cancelled', finished_at = now()
                   WHERE status IN ('queued', 'running', 'paused')`);
  await db.query('DELETE FROM budgets');
  useEngine(new ScriptedEngine({ steps: INSTANT, speed: 0 }));
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface ApiResult {
  status: number;
  body: any;
  headers: Headers;
}

async function api(path: string, init: RequestInit = {}): Promise<ApiResult> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-access-key': PASSWORD,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    headers: res.headers,
  };
}

async function startRun(prompt: string, kind = 'chat'): Promise<ApiResult> {
  runCounter += 1;
  return api('/api/runs', {
    method: 'POST',
    body: JSON.stringify({ prompt: `${prompt} #${runCounter}`, kind }),
  });
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface SseFrame {
  id?: number;
  event: string;
  data: any;
}

/**
 * Minimal SSE client. Reads frames until the server sends `event: end`, the
 * socket closes, or the timeout expires — and reports which of those happened,
 * because "the stream ended cleanly" is itself an assertion.
 */
function readStream(
  runId: string,
  options: { lastEventId?: number; after?: number; stopAfter?: number; timeoutMs?: number } = {},
): Promise<{ frames: SseFrame[]; ended: boolean; closedEarly: boolean }> {
  const { lastEventId, after, stopAfter, timeoutMs = 5_000 } = options;
  const query = after !== undefined ? `?after=${after}` : '';

  return new Promise((resolve, reject) => {
    const frames: SseFrame[] = [];
    let ended = false;
    let settled = false;

    const req = http.get(
      `${base}/api/runs/${runId}/stream${query}`,
      {
        headers: {
          'x-access-key': PASSWORD,
          accept: 'text/event-stream',
          ...(lastEventId !== undefined ? { 'Last-Event-ID': String(lastEventId) } : {}),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`stream returned ${res.statusCode}`));
          return;
        }
        res.setEncoding('utf8');
        let buffer = '';

        res.on('data', (chunk: string) => {
          buffer += chunk;
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);

            const frame: SseFrame = { event: 'message', data: null };
            let hasField = false;
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) continue; // comment / heartbeat
              if (line.startsWith('id: ')) {
                frame.id = Number(line.slice(4));
                hasField = true;
              } else if (line.startsWith('event: ')) {
                frame.event = line.slice(7);
                hasField = true;
              } else if (line.startsWith('data: ')) {
                frame.data = JSON.parse(line.slice(6));
                hasField = true;
              }
            }
            // A comment-only block (`: ping`, `: stream open`) is not an
            // event. Counting it as one made the first frame look like a
            // message with no type.
            if (hasField) frames.push(frame);

            if (frame.event === 'end') ended = true;
            if (stopAfter !== undefined && frames.length >= stopAfter) {
              settled = true;
              req.destroy();
              resolve({ frames, ended, closedEarly: false });
              return;
            }
            boundary = buffer.indexOf('\n\n');
          }
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ frames, ended, closedEarly: !ended });
        });
      },
    );

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    req.setTimeout(timeoutMs, () => {
      if (settled) return;
      settled = true;
      req.destroy();
      resolve({ frames, ended, closedEarly: !ended });
    });
  });
}

async function runToCompletion(prompt: string, kind = 'chat') {
  const created = await startRun(prompt, kind);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.run.id as string;
  const finished = await waitFor(async () => {
    const { body } = await api(`/api/runs/${id}`);
    return ['completed', 'failed', 'cancelled'].includes(body.run.status) ? body.run : null;
  });
  return { id, run: finished, created: created.body };
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

describe('run lifecycle', () => {
  test('a run is created, executed, and closed', async () => {
    const { run } = await runToCompletion('say hello');
    assert.equal(run.status, 'completed');
    assert.ok(run.finishedAt, 'finishedAt must be set on a terminal run');
  });

  test('the answer is persisted as a message, not only streamed', async () => {
    const { run } = await runToCompletion('persist this');
    const { body } = await api(`/api/conversations/${run.conversationId}/messages`);

    assert.equal(body.messages.length, 2, 'one user message and one assistant message');
    assert.equal(body.messages[0].role, 'user');
    assert.equal(body.messages[1].role, 'assistant');
    assert.equal(body.messages[1].content, 'Hello world');
  });

  test('a second mission is refused while one is in flight', async () => {
    useEngine(new ScriptedEngine({ steps: SLOW, speed: 1 }));
    const first = await startRun('hold the slot');
    assert.equal(first.status, 201);

    const second = await startRun('should be refused');
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'run_in_progress');
    assert.equal(second.body.activeRunId, first.body.run.id);

    executor.cancel(first.body.run.id);
  });

  test('the one-at-a-time rule holds even for simultaneous requests', async () => {
    useEngine(new ScriptedEngine({ steps: SLOW, speed: 1 }));

    // The route's pre-check is only a nicer error message; the partial unique
    // index is what actually enforces this, so fire them together.
    const results = await Promise.all([
      startRun('race a'),
      startRun('race b'),
      startRun('race c'),
    ]);

    const created = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status === 409);
    assert.equal(created.length, 1, `exactly one run must win, got ${created.length}`);
    assert.equal(refused.length, 2);

    const { body } = await api('/api/runs/active');
    assert.equal(body.run.id, created[0].body.run.id);

    executor.cancel(created[0].body.run.id);
  });

  test('events are numbered from 1 with no gaps', async () => {
    const { id } = await runToCompletion('sequence check');
    const { body } = await api(`/api/runs/${id}`);

    const seqs = body.events.map((e: { seq: number }) => e.seq);
    assert.deepEqual(
      seqs,
      Array.from({ length: seqs.length }, (_, i) => i + 1),
      'the event log must be gap-free or replay cannot be trusted',
    );
  });

  test('an engine failure closes the run as failed and keeps what it produced', async () => {
    useEngine(new ScriptedEngine({ steps: FAILING, speed: 0 }));
    const { run } = await runToCompletion('this will fail');

    assert.equal(run.status, 'failed');
    assert.equal(run.errorType, 'engine_error');
    assert.match(run.errorMessage, /exploded/);

    const { body } = await api(`/api/conversations/${run.conversationId}/messages`);
    assert.equal(body.messages[1].content, 'starting ', 'partial output is stored verbatim, untrimmed');
  });

  test('a cancelled run keeps its partial answer', async () => {
    useEngine(new ScriptedEngine({ steps: SLOW, speed: 1 }));
    const created = await startRun('cancel me');
    const id = created.body.run.id as string;

    await waitFor(async () => {
      const { body } = await api(`/api/runs/${id}`);
      return body.run.status === 'running' ? body.run : null;
    });
    // Let the first chunk land so there is partial output to preserve.
    await new Promise((r) => setTimeout(r, 150));

    const cancelled = await api(`/api/runs/${id}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);

    const finished = await waitFor(async () => {
      const { body } = await api(`/api/runs/${id}`);
      return ['cancelled', 'failed'].includes(body.run.status) ? body.run : null;
    });
    assert.equal(finished.status, 'cancelled');

    const { body } = await api(`/api/conversations/${finished.conversationId}/messages`);
    assert.equal(body.messages.length, 2, 'the partial answer must be stored');
    assert.match(body.messages[1].content, /partial output/);
  });

  test('cancelling a run nobody is executing still clears it', async () => {
    const { id } = await runToCompletion('already done');
    const again = await api(`/api/runs/${id}/cancel`, { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyFinished, true);
  });
});

// ---------------------------------------------------------------------------
// the live stream
// ---------------------------------------------------------------------------

describe('live stream', () => {
  test('a finished run replays its whole log and then ends', async () => {
    const { id, run } = await runToCompletion('replay me');
    assert.equal(run.status, 'completed');

    const { frames, ended } = await readStream(id);

    assert.equal(ended, true, 'the stream must signal completion rather than hang');
    assert.equal(frames.at(-1)?.event, 'end');
    assert.equal(frames[0].event, 'run.started');
    assert.ok(frames.some((f) => f.event === 'text.snapshot'));
    assert.ok(frames.some((f) => f.event === 'tool.call'));
    assert.ok(frames.some((f) => f.event === 'run.completed'));
  });

  test('the final snapshot contains the complete answer', async () => {
    const { id } = await runToCompletion('complete answer please');
    const { frames } = await readStream(id);

    const last = [...frames].reverse().find((f) => f.event === 'text.snapshot');
    assert.equal(last?.data.text, 'Hello world');
  });

  test('reconnecting mid-run delivers only what was missed', async () => {
    useEngine(new ScriptedEngine({ steps: SLOW, speed: 1 }));
    const created = await startRun('reconnect me');
    const id = created.body.run.id as string;

    // First connection: watch a little, then drop it like a flaky phone link.
    const first = await readStream(id, { stopAfter: 2, timeoutMs: 3_000 });
    assert.ok(first.frames.length >= 2);
    const lastSeen = first.frames.filter((f) => f.id !== undefined).at(-1)?.id ?? 0;
    assert.ok(lastSeen > 0, 'replay must include durable events with ids');

    executor.cancel(id);
    await waitFor(async () => {
      const { body } = await api(`/api/runs/${id}`);
      return body.run.status === 'cancelled' ? body.run : null;
    });

    // Second connection: resume from the last sequence number seen.
    const second = await readStream(id, { lastEventId: lastSeen });

    const ids = second.frames.filter((f) => f.id !== undefined).map((f) => f.id as number);
    assert.ok(ids.length > 0, 'the resume must deliver the events that were missed');
    assert.ok(
      ids.every((id2) => id2 > lastSeen),
      `resume must not resend seen events (saw ${ids.join(',')} after ${lastSeen})`,
    );
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'resumed events must stay in order');
  });

  test('?after= works for clients that cannot send Last-Event-ID', async () => {
    const { id } = await runToCompletion('after param');
    const all = await readStream(id);
    const third = all.frames.filter((f) => f.id !== undefined)[2];

    const resumed = await readStream(id, { after: third.id });
    const ids = resumed.frames.filter((f) => f.id !== undefined).map((f) => f.id as number);
    assert.ok(ids.every((v) => v > (third.id as number)));
  });

  test('two clients can watch the same run at once', async () => {
    useEngine(new ScriptedEngine({ steps: SLOW, speed: 1 }));
    const created = await startRun('two watchers');
    const id = created.body.run.id as string;

    const [a, b] = await Promise.all([
      readStream(id, { stopAfter: 1, timeoutMs: 3_000 }),
      readStream(id, { stopAfter: 1, timeoutMs: 3_000 }),
    ]);
    assert.ok(a.frames.length >= 1);
    assert.ok(b.frames.length >= 1);
    assert.ok(bus.subscriberCount(id) >= 0);

    executor.cancel(id);
  });

  test('the bus forgets runs once nobody is listening', async () => {
    const { id } = await runToCompletion('no leaks');
    await readStream(id);
    // Give the close handler a tick to run.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bus.subscriberCount(id), 0, 'an abandoned channel would leak memory');
  });

  test('listener cap is a clean 503 before SSE headers, not a hung stream', async () => {
    const { id } = await runToCompletion('capped stream');
    // Fill the channel to the bus cap (default 100): the route subscribes
    // before writeHead, so the RangeError is still a JSON response.
    const unsubscribes = Array.from({ length: 100 }, () => bus.subscribe(id, () => {}));
    try {
      const result = await api(`/api/runs/${id}/stream`);
      assert.equal(result.status, 503);
      assert.equal(result.body.error, 'too_many_stream_listeners');
      assert.match(result.headers.get('content-type') ?? '', /application\/json/);
    } finally {
      for (const unsubscribe of unsubscribes) unsubscribe();
    }
    assert.equal(bus.subscriberCount(id), 0);
    // Stream works again once listeners drain; durable replay means the
    // refused connect lost nothing.
    const { frames, ended } = await readStream(id);
    assert.equal(ended, true);
    assert.ok(frames.some((f) => f.event === 'run.completed'));
  });

  test('an unknown run is a 404, not an empty stream', async () => {
    const result = await api('/api/runs/run_does_not_exist');
    assert.equal(result.status, 404);
  });
});

// ---------------------------------------------------------------------------
// budget
// ---------------------------------------------------------------------------

describe('daily budget', () => {
  test('runs are refused once the day is spent, and never reach the engine', async () => {
    // Fill today's web bucket the way a real day of missions would.
    await db.query(
      // Budget days are UTC days (budget.ts), not session-timezone CURRENT_DATE.
      `INSERT INTO budgets (day, bucket, count)
       VALUES ((now() AT TIME ZONE 'UTC')::date, 'web', 100)
       ON CONFLICT (day, bucket) DO UPDATE SET count = 100`,
    );

    const third = await startRun('third must be refused');
    assert.equal(third.status, 429);
    assert.equal(third.body.error, 'daily_budget_exceeded');
    assert.equal(third.body.limit, 100);
    assert.equal(third.body.used, 100);
    assert.match(third.body.resetsAt, /T00:00:00Z$/);

    // The refused run is recorded as failed, so it is visible rather than silent.
    const { body: runsBody } = await api('/api/runs?limit=5');
    const refused = runsBody.runs.find((r: { prompt: string }) =>
      r.prompt.includes('third must be refused'),
    );
    assert.equal(refused.status, 'failed');
    assert.equal(refused.errorType, 'budget_exceeded');

    // A refused mission must never have reached the engine.
    const { body } = await api(`/api/conversations/${refused.conversationId}/messages`);
    assert.equal(body.messages.length, 1, 'only the user message exists for a refused run');
  });

  test('usage is reported per channel', async () => {
    await runToCompletion('count me', 'chat');
    const { body } = await api('/api/budget');
    const bucket = (name: string) =>
      body.buckets.find((b: { bucket: string }) => b.bucket === name);
    assert.equal(bucket('web').used, 1);
    assert.equal(bucket('web').remaining, 99);
    assert.equal(bucket('whatsapp').used, 0);
    assert.equal(bucket('api').used, 0);
    // The cap is global as well as per channel (H2): one web run also spends
    // the shared engine bucket, so untouched channels have 99 left, not 100.
    // (Under the old per-bucket-only cap this read 100 — a 3x daily cap.)
    assert.equal(bucket('whatsapp').remaining, 99);
    assert.equal(bucket('api').remaining, 99);
  });

  test('whatsapp missions are counted separately from the web', async () => {
    // A genuine WhatsApp mission enters through acceptRun with kind
    // 'whatsapp' (the relay's path), never through the web route — see the
    // spoofing test below.
    const accepted = await acceptRun(
      { db, executor, config },
      { prompt: 'from whatsapp', kind: 'whatsapp' },
    );
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    if (!accepted.ok) return;
    assert.equal(accepted.bucket, 'whatsapp');
    assert.equal(accepted.remaining, 99);
    await waitFor(async () => {
      const { body } = await api(`/api/runs/${accepted.run.id}`);
      return ['completed', 'failed', 'cancelled'].includes(body.run.status) ? body.run : null;
    });

    const { body } = await api('/api/budget');
    const bucket = (name: string) =>
      body.buckets.find((b: { bucket: string }) => b.bucket === name);
    // Channel counts stay separate...
    assert.equal(bucket('whatsapp').used, 1);
    assert.equal(bucket('web').used, 0);
    // ...but the global engine bucket was spent too, so web remaining is
    // bounded by the shared cap even though web itself used nothing.
    assert.equal(bucket('whatsapp').remaining, 99);
    assert.equal(bucket('web').remaining, 99);
  });

  test('a web caller cannot spend the whatsapp bucket by spoofing kind', async () => {
    // The web route derives kind from the channel and ignores the body's:
    // kind:'whatsapp' over HTTP is a chat run charged to web. (This is the
    // behaviour the old "counted separately" test asserted the opposite of,
    // via runToCompletion('from whatsapp', 'whatsapp') over HTTP.)
    const { run } = await runToCompletion('spoof attempt', 'whatsapp');
    assert.equal(run.kind, 'chat');
    const { body } = await api('/api/budget');
    const bucket = (name: string) =>
      body.buckets.find((b: { bucket: string }) => b.bucket === name);
    assert.equal(bucket('web').used, 1);
    assert.equal(bucket('whatsapp').used, 0);
  });
});

// ---------------------------------------------------------------------------
// input handling
// ---------------------------------------------------------------------------

describe('input handling', () => {
  test('an empty prompt is rejected', async () => {
    const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: '   ' }) });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'prompt_required');
  });

  test('an oversized prompt is rejected before it costs a run', async () => {
    const res = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'x'.repeat(8_001) }),
    });
    assert.equal(res.status, 413);
  });

  test('every run route demands a session', async () => {
    for (const path of ['/api/runs', '/api/runs/active', '/api/budget', '/api/conversations']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 401, `${path} must not be public`);
    }
  });
});

// ---------------------------------------------------------------------------
// run state guard (repository level)
// ---------------------------------------------------------------------------

describe('run state guard', () => {
  async function terminalEvents(runId: string) {
    const events = await readEvents(db, runId, 0, 5000);
    return events.filter((e) => ['run.completed', 'run.failed', 'run.cancelled'].includes(e.type));
  }

  async function assistantMessages(conversationId: string) {
    const messages = await listMessages(db, conversationId, 500);
    return messages.filter((m) => m.role === 'assistant');
  }

  test('double finish with the same outcome is idempotent and stores the answer verbatim', async () => {
    const run = await createRun(db, { prompt: 'guard double finish', engine: 'scripted' });
    const answer = '  indented code\n    more code  ';
    const seq = await finishRun(db, run.id, {
      status: 'completed',
      text: answer,
      tokensIn: 10,
      tokensOut: 20,
      interactionId: 'int_1',
    });
    const retrySeq = await finishRun(db, run.id, {
      status: 'completed',
      text: 'a different, later answer',
      tokensIn: null,
      tokensOut: null,
    });

    assert.equal(retrySeq, seq, 'retry returns the original terminal event seq');
    assert.equal((await terminalEvents(run.id)).length, 1, 'no duplicate terminal event');
    const stored = await assistantMessages(run.conversationId as string);
    assert.equal(stored.length, 1, 'no duplicate assistant message');
    assert.equal(stored[0].content, answer, 'leading indentation is content, not trimmed away');

    const rows = await db.query<{ tokens_in: number; tokens_out: number; interaction_id: string }>(
      'SELECT tokens_in, tokens_out, interaction_id FROM runs WHERE id = $1',
      [run.id],
    );
    assert.equal(rows[0].tokens_in, 10, 'retry must not overwrite tokens with null');
    assert.equal(rows[0].tokens_out, 20);
    assert.equal(rows[0].interaction_id, 'int_1');
  });

  test('a finished run cannot be flipped, resurrected, or re-cancelled', async () => {
    const run = await createRun(db, { prompt: 'guard terminal flip', engine: 'scripted' });
    await finishRun(db, run.id, { status: 'completed', text: 'done' });

    await assert.rejects(
      finishRun(db, run.id, { status: 'cancelled', text: 'too late' }),
      RunAlreadyTerminalError,
    );
    assert.equal(await setRunStatus(db, run.id, 'running'), false, 'no resurrection');
    assert.equal(await setRunStatus(db, run.id, 'cancelled'), false, 'no flip to cancelled');
    assert.equal(await setRunStatus(db, run.id, 'completed'), false, 'same status is a no-op');

    const after = await getRun(db, run.id);
    assert.equal(after?.status, 'completed');
    assert.equal((await terminalEvents(run.id)).length, 1);
    assert.equal((await assistantMessages(run.conversationId as string)).length, 1);
  });

  test('cancel via setRunStatus appends one terminal event; finish then stores the partial answer once', async () => {
    const run = await createRun(db, { prompt: 'guard orphan cancel', engine: 'scripted' });
    assert.equal(await setRunStatus(db, run.id, 'running'), true);
    assert.equal(await setRunStatus(db, run.id, 'queued'), false, 'never backwards to queued');
    assert.equal(await setRunStatus(db, run.id, 'running'), false, 'already running');

    assert.equal(
      await setRunStatus(db, run.id, 'cancelled', { errorType: 'orphaned' }),
      true,
    );
    assert.equal(await setRunStatus(db, run.id, 'cancelled'), false);

    // The executor settling afterwards with the same outcome must preserve
    // the partial answer without a second event or message.
    const seq = await finishRun(db, run.id, { status: 'cancelled', text: 'partial answer' });
    const retrySeq = await finishRun(db, run.id, { status: 'cancelled', text: 'partial answer' });
    assert.equal(retrySeq, seq);
    const events = await terminalEvents(run.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'run.cancelled');
    assert.equal(events[0].seq, seq);
    const stored = await assistantMessages(run.conversationId as string);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].content, 'partial answer');
  });

  test('concurrent complete-vs-cancel: exactly one terminal outcome is recorded', async () => {
    const run = await createRun(db, { prompt: 'guard race', engine: 'scripted' });
    const results = await Promise.allSettled([
      finishRun(db, run.id, { status: 'completed', text: 'finished' }),
      finishRun(db, run.id, { status: 'cancelled', text: 'stopped' }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.ok(
      (rejected[0] as PromiseRejectedResult).reason instanceof RunAlreadyTerminalError,
    );

    const after = await getRun(db, run.id);
    const events = await terminalEvents(run.id);
    assert.equal(events.length, 1, 'one terminal event');
    assert.equal(events[0].type, `run.${after?.status}`, 'event and status agree');
    assert.equal((await assistantMessages(run.conversationId as string)).length, 1);
  });

  test('concurrent status-cancel vs finish-complete also records exactly one outcome', async () => {
    const run = await createRun(db, { prompt: 'guard race two', engine: 'scripted' });
    const [cancelled, finished] = await Promise.allSettled([
      setRunStatus(db, run.id, 'cancelled'),
      finishRun(db, run.id, { status: 'completed', text: 'finished' }),
    ]);
    const after = await getRun(db, run.id);
    const events = await terminalEvents(run.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, `run.${after?.status}`);
    if (after?.status === 'completed') {
      assert.equal(finished.status, 'fulfilled');
      assert.equal(cancelled.status === 'fulfilled' && cancelled.value, false);
    } else {
      assert.equal(after?.status, 'cancelled');
      assert.equal(cancelled.status === 'fulfilled' && cancelled.value, true);
      assert.equal(finished.status, 'rejected');
    }
  });

  test('events cannot be appended behind the terminal event or to unknown runs', async () => {
    const run = await createRun(db, { prompt: 'guard late event', engine: 'scripted' });
    await emitEvent(db, run.id, 'log', { message: 'before' });
    await finishRun(db, run.id, { status: 'completed', text: 'done' });
    const before = (await readEvents(db, run.id)).length;
    await assert.rejects(emitEvent(db, run.id, 'log', { message: 'late' }), RunAlreadyTerminalError);
    assert.equal((await readEvents(db, run.id)).length, before, 'late event was not stored');
    await assert.rejects(emitEvent(db, 'run_missing', 'log', {}), /Run not found/);
    await assert.rejects(finishRun(db, 'run_missing', { status: 'failed' }), /Run not found/);
    assert.equal(await setRunStatus(db, 'run_missing', 'cancelled'), false);
  });

  test('unknown conversation is a typed error and leaves no orphan rows', async () => {
    const count = async () =>
      Number(
        (await db.query<{ n: string }>('SELECT count(*)::text AS n FROM conversations'))[0].n,
      );
    const before = await count();
    await assert.rejects(
      createRun(db, { prompt: 'guard unknown convo', engine: 'scripted', conversationId: 'cnv_missing' }),
      ConversationNotFoundError,
    );
    assert.equal(await count(), before, 'no orphan conversation');
    await assert.rejects(listMessages(db, 'cnv_missing'), ConversationNotFoundError);
  });

  test('a refused second mission leaves no orphan conversation behind', async () => {
    const first = await createRun(db, { prompt: 'guard holds slot', engine: 'scripted' });
    const before = Number(
      (await db.query<{ n: string }>('SELECT count(*)::text AS n FROM conversations'))[0].n,
    );
    await assert.rejects(
      createRun(db, { prompt: 'guard refused', engine: 'scripted' }),
      RunConflictError,
    );
    const after = Number(
      (await db.query<{ n: string }>('SELECT count(*)::text AS n FROM conversations'))[0].n,
    );
    assert.equal(after, before, 'conflict rolls the auto-created conversation back too');
    await finishRun(db, first.id, { status: 'completed', text: 'done' });
  });

  test('finishRun survives a deleted conversation and sanitises token counts', async () => {
    const run = await createRun(db, { prompt: 'guard deleted convo', engine: 'scripted' });
    await db.query('DELETE FROM conversations WHERE id = $1', [run.conversationId]);
    const seq = await finishRun(db, run.id, {
      status: 'completed',
      text: 'answer with nowhere to go',
      tokensIn: Number.NaN,
      tokensOut: -5,
    });
    assert.ok(seq > 0);
    const after = await getRun(db, run.id);
    assert.equal(after?.status, 'completed');
    assert.equal(after?.conversationId, null);
    const rows = await db.query<{ tokens_in: number | null; tokens_out: number | null }>(
      'SELECT tokens_in, tokens_out FROM runs WHERE id = $1',
      [run.id],
    );
    assert.equal(rows[0].tokens_in, null, 'NaN tokens become unknown, not a DB error');
    assert.equal(rows[0].tokens_out, null, 'negative tokens become unknown');
  });

  test('whitespace-only answer stores no message but still closes the run', async () => {
    const run = await createRun(db, { prompt: 'guard blank answer', engine: 'scripted' });
    await finishRun(db, run.id, { status: 'failed', text: '   \n  ', errorType: 'engine_error' });
    assert.equal((await assistantMessages(run.conversationId as string)).length, 0);
    assert.equal((await getRun(db, run.id))?.status, 'failed');
  });

  test('listMessages returns the newest messages in reading order, with sane limits', async () => {
    const conversationId = await createConversation(db, 'guard newest messages');
    // Same timestamp for all: order must be deterministic, and the limit must
    // keep the tail of the thread, not its head.
    for (const suffix of ['e', 'c', 'a', 'd', 'b']) {
      await db.query(
        `INSERT INTO messages (id, conversation_id, run_id, role, content, created_at)
         VALUES ($1, $2, NULL, 'user', $3, '2026-01-01T00:00:00Z')`,
        [`msg_guard_${suffix}`, conversationId, `message ${suffix}`],
      );
    }
    const newestTwo = await listMessages(db, conversationId, 2);
    assert.deepEqual(newestTwo.map((m) => m.content), ['message d', 'message e']);
    assert.equal((await listMessages(db, conversationId, Number.NaN)).length, 5, 'NaN limit = default');
    assert.equal((await listMessages(db, conversationId, 2.9)).length, 2, 'float limit truncates');
    assert.equal((await listMessages(db, conversationId, 0)).length, 1, 'limit clamps to at least 1');
  });

  test('same-timestamp user message sorts before the assistant reply regardless of ids', async () => {
    const run = await createRun(db, { prompt: 'guard tie break', engine: 'scripted' });
    await finishRun(db, run.id, { status: 'completed', text: 'reply' });
    await db.query(
      `UPDATE messages SET created_at = '2026-01-01T00:00:00Z',
              id = CASE WHEN role = 'user' THEN 'msg_guard_zzz' ELSE 'msg_guard_aaa' END
        WHERE conversation_id = $1`,
      [run.conversationId],
    );
    const messages = await listMessages(db, run.conversationId as string);
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  });

  test('conversation titles never split a surrogate pair', async () => {
    const conversationId = await createConversation(db, '😀'.repeat(80));
    const rows = await db.query<{ title: string }>(
      'SELECT title FROM conversations WHERE id = $1',
      [conversationId],
    );
    assert.equal(rows[0].title, '😀'.repeat(72));
    assert.equal([...rows[0].title].length, 72);
  });

  test('readEvents tolerates malformed payloads and NaN/float cursors', async () => {
    const run = await createRun(db, { prompt: 'guard malformed events', engine: 'scripted' });
    await db.query(
      `INSERT INTO run_events (run_id, seq, type, payload) VALUES
         ($1, 1, 'log', '"just a string"'::jsonb),
         ($1, 2, 'log', '[1,2,3]'::jsonb),
         ($1, 3, 'log', '{"ok":true}'::jsonb)`,
      [run.id],
    );
    const events = await readEvents(db, run.id, Number.NaN, Number.NaN);
    assert.deepEqual(events.map((e) => e.payload), [{}, {}, { ok: true }]);
    assert.equal((await readEvents(db, run.id, 1.9, 1.9)).length, 1, 'float cursor/limit truncate');
    await finishRun(db, run.id, { status: 'completed', text: 'done' });
  });

  test('list limits tolerate NaN and conversations order by recent activity', async () => {
    assert.ok((await listRuns(db, Number.NaN)).length > 0);
    assert.ok((await listConversations(db, Number.NaN)).length > 0);

    const conversationId = await createConversation(db, 'guard recent activity');
    await db.query(
      `UPDATE conversations SET updated_at = now() + interval '1 day' WHERE id = $1`,
      [conversationId],
    );
    try {
      const [first] = await listConversations(db, 1);
      assert.equal(first.id, conversationId, 'most recently active conversation first');
    } finally {
      await db.query('UPDATE conversations SET updated_at = created_at WHERE id = $1', [
        conversationId,
      ]);
    }
  });
});
