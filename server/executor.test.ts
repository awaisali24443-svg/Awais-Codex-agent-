/**
 * Regression tests for the executor findings (bugs-1-server.md 10/11/12/42/72):
 * FieldBuffer failure propagation + flush timer, tracked artifacts, duplicate
 * start / cancel correctness, secret redaction, corrected-shorter final
 * answer, cancel during finish, and shutdown semantics.
 */
import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { EventBus } from './events.js';
import { FieldBuffer, RunExecutor, redactToolData } from './executor.js';
import { createRun, getRun, readEvents } from './runs.js';
import type { Engine, EngineContext, EngineResult } from './engine/types.js';

let db: Db;

before(async () => {
  db = await createDb('');
  await migrate(db);
});

after(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.query('DELETE FROM artifacts');
  await db.query('DELETE FROM runs');
  await db.query('DELETE FROM conversations');
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(15);
  }
  throw new Error('waitFor timed out');
}

async function waitSettled(runId: string): Promise<string> {
  let status = '';
  await waitFor(async () => {
    const run = await getRun(db, runId);
    status = run?.status ?? '';
    return ['completed', 'failed', 'cancelled'].includes(status);
  });
  return status;
}

class StubEngine implements Engine {
  readonly name = 'stub';
  calls = 0;
  constructor(private readonly impl: (ctx: EngineContext) => Promise<EngineResult>) {}
  async run(_prompt: string, ctx: EngineContext): Promise<EngineResult> {
    this.calls += 1;
    return this.impl(ctx);
  }
}

async function startRun(engine: Engine, snapshotIntervalMs = 20) {
  const bus = new EventBus();
  const executor = new RunExecutor({ db, bus, engine, snapshotIntervalMs });
  const run = await createRun(db, { prompt: 'do the thing', engine: engine.name });
  return { bus, executor, run };
}

describe('FieldBuffer', () => {
  test('a failed persist is retried, not believed (finding 10)', async () => {
    const persisted: string[] = [];
    let failuresLeft = 2;
    const buffer = new FieldBuffer(10, async (text) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('db blink');
      }
      persisted.push(text);
    });
    buffer.append('hello');
    assert.equal(await buffer.final(), true);
    assert.deepEqual(persisted, ['hello']);
  });

  test('final() reports false when persistence never lands', async () => {
    const buffer = new FieldBuffer(10, async () => {
      throw new Error('db down');
    });
    buffer.append('lost?');
    assert.equal(await buffer.final(), false);
    assert.equal(buffer.text, 'lost?'); // still in memory for the run record
  });

  test('flush timer lands a paused stream tail without another append (finding 42)', async () => {
    const persisted: string[] = [];
    const buffer = new FieldBuffer(40, async (text) => {
      persisted.push(text);
    });
    buffer.append('a'); // flushes immediately (first write)
    await sleep(5);
    buffer.append('b'); // inside the throttle window: timer must flush it
    await waitFor(async () => persisted.includes('ab'), 2_000);
    assert.equal(await buffer.final(), true);
  });

  test('buffer is bounded at maxChars', async () => {
    const buffer = new FieldBuffer(10, async () => undefined, { maxChars: 5 });
    buffer.append('123456789');
    assert.equal(buffer.text, '12345');
    assert.equal(buffer.isTruncated, true);
  });
});

describe('redactToolData', () => {
  test('redacts by key name and by secret shape, survives cycles', () => {
    const input: Record<string, unknown> = {
      apiKey: 'supersecretvalue',
      nested: { authorization: 'Bearer abcdef123456', note: 'token=hunter2value' },
      header: 'Bearer abcdef123456',
      url: 'postgres://user:p4ssw0rd@host/db',
      plain: 'nothing to hide',
    };
    input.self = input;
    const out = redactToolData(input) as Record<string, any>;
    const serialised = JSON.stringify(out);
    for (const secret of ['supersecretvalue', 'abcdef123456', 'hunter2value', 'p4ssw0rd']) {
      assert.ok(!serialised.includes(secret), `leaked ${secret}`);
    }
    assert.equal(out.plain, 'nothing to hide');
    assert.equal(out.self, '[circular]');
  });
});

describe('RunExecutor', () => {
  test('duplicate start is rejected and cancel reaches the one execution (finding 12)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const engine = new StubEngine(async (ctx) => {
      ctx.text('working');
      await gate;
      return { text: 'working' };
    });
    const { executor, run } = await startRun(engine);
    assert.equal(executor.start(run), true);
    assert.equal(executor.start(run), false); // duplicate: no overwrite, no re-run
    await waitFor(async () => engine.calls === 1);
    assert.equal(executor.cancel(run.id), true);
    assert.equal(executor.cancel(run.id), false); // already aborted
    release();
    assert.equal(await waitSettled(run.id), 'cancelled');
    assert.equal(engine.calls, 1);
    await executor.shutdown(2_000);
  });

  test('corrected shorter final answer wins over streamed text (finding 42)', async () => {
    const engine = new StubEngine(async (ctx) => {
      ctx.text('a long rambling draft that was later corrected');
      return { text: 'short answer' };
    });
    const { executor, run } = await startRun(engine);
    executor.start(run);
    assert.equal(await waitSettled(run.id), 'completed');
    const events = await readEvents(db, run.id);
    const finals = events.filter(
      (e) => e.type === 'text.snapshot' && (e.payload as any).final === true,
    );
    assert.equal((finals.at(-1)?.payload as any).text, 'short answer');
    const messages = await db.query<{ content: string }>(
      "SELECT content FROM messages WHERE run_id = $1 AND role = 'assistant'",
      [run.id],
    );
    assert.equal(messages[0]?.content, 'short answer');
    await executor.shutdown(2_000);
  });

  test('empty final answer falls back to streamed text', async () => {
    const engine = new StubEngine(async (ctx) => {
      ctx.text('streamed only');
      return { text: '' };
    });
    const { executor, run } = await startRun(engine);
    executor.start(run);
    assert.equal(await waitSettled(run.id), 'completed');
    const messages = await db.query<{ content: string }>(
      "SELECT content FROM messages WHERE run_id = $1 AND role = 'assistant'",
      [run.id],
    );
    assert.equal(messages[0]?.content, 'streamed only');
    await executor.shutdown(2_000);
  });

  test('artifact event is recorded before the terminal event (finding 11)', async () => {
    const engine = new StubEngine(async (ctx) => {
      ctx.artifact?.('/sandbox/out/result.apk');
      ctx.text('done');
      return { text: 'done' }; // returns immediately; recording is async
    });
    const { executor, run } = await startRun(engine);
    executor.start(run);
    assert.equal(await waitSettled(run.id), 'completed');
    const events = await readEvents(db, run.id);
    const artifactIdx = events.findIndex((e) => e.type === 'artifact');
    const terminalIdx = events.findIndex((e) => e.type === 'run.completed');
    assert.ok(artifactIdx >= 0, 'artifact event missing');
    assert.ok(artifactIdx < terminalIdx, 'artifact event landed after terminal event');
    await executor.shutdown(2_000);
  });

  test('tool args/results and logs are persisted redacted (finding 42)', async () => {
    const engine = new StubEngine(async (ctx) => {
      ctx.tool('deploy', { apiKey: 'supersecretvalue', region: 'us' });
      ctx.toolResult('deploy', { note: 'used Bearer abcdef123456' });
      ctx.log('connecting with password=hunter2value');
      ctx.text('ok');
      return { text: 'ok' };
    });
    const { executor, run } = await startRun(engine);
    executor.start(run);
    assert.equal(await waitSettled(run.id), 'completed');
    const events = await readEvents(db, run.id);
    const serialised = JSON.stringify(events);
    for (const secret of ['supersecretvalue', 'abcdef123456', 'hunter2value']) {
      assert.ok(!serialised.includes(secret), `event log leaked ${secret}`);
    }
    await executor.shutdown(2_000);
  });

  test('cancel landing during the closing writes records cancelled (finding 42)', async () => {
    const engine = new StubEngine(async (ctx) => {
      ctx.text('answer');
      return { text: 'answer' };
    });
    const { bus, executor, run } = await startRun(engine);
    // Cancel the moment the final snapshot is published — i.e. while the
    // executor is in its closing sequence, before finishRun.
    bus.subscribe(run.id, (event) => {
      if (event.type === 'text.snapshot' && (event.payload as any).final === true) {
        executor.cancel(run.id);
      }
    });
    executor.start(run);
    assert.equal(await waitSettled(run.id), 'cancelled');
    await executor.shutdown(2_000);
  });

  test('snapshot tail is flushed for reconnects while the engine pauses (finding 42)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const engine = new StubEngine(async (ctx) => {
      ctx.text('a');
      await sleep(5);
      ctx.text('b'); // throttled; the flush timer must persist 'ab'
      await gate;
      return { text: 'ab' };
    });
    const { executor, run } = await startRun(engine, 40);
    executor.start(run);
    await waitFor(async () => {
      const events = await readEvents(db, run.id);
      return events.some(
        (e) => e.type === 'text.snapshot' && (e.payload as any).text === 'ab',
      );
    }, 2_000);
    release();
    assert.equal(await waitSettled(run.id), 'completed');
    await executor.shutdown(2_000);
  });

  test('shutdown aborts, waits for settlement, and refuses new starts (finding 72)', async () => {
    const engine = new StubEngine(async (ctx) => {
      ctx.text('working');
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { text: 'working' };
    });
    const { executor, run } = await startRun(engine);
    executor.start(run);
    await waitFor(async () => engine.calls === 1);
    await executor.shutdown(5_000);
    assert.equal(executor.activeCount, 0);
    assert.equal((await getRun(db, run.id))?.status, 'cancelled');
    const next = await createRun(db, { prompt: 'another', engine: engine.name });
    assert.equal(executor.start(next), false);
    await db.query('DELETE FROM runs WHERE id = $1', [next.id]);
  });

  test('heartbeatRun claims the run and refreshes during a long run, then stops', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const engine = new StubEngine(async (ctx) => {
      ctx.text('working');
      await gate;
      return { text: 'working' };
    });
    const executor = new RunExecutor({
      db,
      bus: new EventBus(),
      engine,
      snapshotIntervalMs: 20,
      ownerId: 'instance-heartbeat-test',
      heartbeatIntervalMs: 20,
    });
    const run = await createRun(db, { prompt: 'long mission', engine: engine.name });
    const lease = async () =>
      (
        await db.query<{ owner_id: string | null; heartbeat_at: string | null }>(
          'SELECT owner_id, heartbeat_at FROM runs WHERE id = $1',
          [run.id],
        )
      )[0];

    executor.start(run);
    await waitFor(async () => (await lease())?.owner_id === 'instance-heartbeat-test');
    assert.ok((await lease()).heartbeat_at, 'heartbeat_at set on claim');

    // Backdate: only a live interval refresh can bring it forward again.
    await db.query("UPDATE runs SET heartbeat_at = '2000-01-01T00:00:00Z' WHERE id = $1", [
      run.id,
    ]);
    await waitFor(async () => {
      const at = (await lease())?.heartbeat_at;
      return !!at && new Date(at).getFullYear() > 2000;
    });

    release();
    assert.equal(await waitSettled(run.id), 'completed');
    await executor.shutdown(2_000);

    // Timer cleared on settle: no heartbeat writes after the run ends
    // (heartbeatRun also refuses terminal rows, belt and braces).
    await db.query("UPDATE runs SET heartbeat_at = '2000-01-01T00:00:00Z' WHERE id = $1", [
      run.id,
    ]);
    await sleep(90);
    assert.equal(new Date((await lease()).heartbeat_at as string).getFullYear(), 2000);
  });
});
