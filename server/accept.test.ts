/**
 * Accept-path tests: the one-active-run rule, the daily budget (global cap
 * across channels *and* each channel separately), and cleanup when something
 * fails after the run row exists.
 *
 * These run against a real Postgres (PGlite) with the shipped migrations, so
 * the unique index, the budget upserts, and transaction rollback are the code
 * that ships. Only the executor is faked — starting the engine is not what is
 * under test, and a fake can throw on demand, which the real one (by design)
 * almost never does.
 */
import test, { before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { acceptRun, budgetResetsAt, remainingRuns, type AcceptDeps } from './accept.js';
import { peekBudget } from './budget.js';
import type { AppConfig } from './config.js';
import { createDb, type Db } from './db.js';
import type { RunExecutor } from './executor.js';
import { migrate } from './migrate.js';
import { getActiveRun, getRun, setRunStatus, type Run } from './runs.js';

let db: Db;

// One PGlite instance for the file (creating + migrating per test is slow);
// each test starts from empty tables instead.
before(async () => {
  db = await createDb('');
  await migrate(db);
});

beforeEach(async () => {
  await db.exec('TRUNCATE runs, budgets, conversations, messages RESTART IDENTITY CASCADE');
});

after(async () => {
  await db.close();
});

interface FakeExecutor {
  started: Run[];
  cancelled: string[];
  executor: RunExecutor;
}

function fakeExecutor(onStart?: (run: Run) => void): FakeExecutor {
  const started: Run[] = [];
  const cancelled: string[] = [];
  const executor = {
    start(run: Run) {
      if (onStart) onStart(run);
      started.push(run);
    },
    cancel(runId: string) {
      cancelled.push(runId);
      return false;
    },
    isRunning: () => false,
  } as unknown as RunExecutor;
  return { started, cancelled, executor };
}

function deps(executor: RunExecutor, dailyRunBudget = 2, database: Db = db): AcceptDeps {
  return {
    db: database,
    executor,
    config: { dailyRunBudget, engineName: 'scripted' } as AppConfig,
  };
}

/** Finish the accepted run so the next accept is not refused as in-progress. */
async function complete(run: Run): Promise<void> {
  await setRunStatus(db, run.id, 'completed');
}

async function seedBudget(bucket: string, count: number): Promise<void> {
  await db.query("INSERT INTO budgets (day, bucket, count) VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2)", [
    bucket,
    count,
  ]);
}

/**
 * Wrap a Db so matching queries fail a set number of times. `transaction`
 * delegates to the real one but hands the callback a wrapped tx, so failures
 * can be injected inside the budget claim as well as outside it.
 */
function failingDb(match: (sql: string) => boolean, failures: number): Db {
  let remaining = failures;
  const wrap = (inner: Db): Db => ({
    dialect: inner.dialect,
    async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
      if (remaining > 0 && match(sql)) {
        remaining -= 1;
        throw new Error('injected database failure');
      }
      return inner.query<T>(sql, params);
    },
    exec: (sql) => inner.exec(sql),
    transaction: (fn) => inner.transaction((tx) => fn(wrap(tx))),
    close: () => inner.close(),
  });
  return wrap(db);
}

// All suites share one database, so they must not run concurrently.
describe('acceptRun', { concurrency: false }, () => {
describe('acceptRun budget', () => {
  test('the daily cap is global across channels, not the full limit each', async () => {
    const { executor, started } = fakeExecutor();

    const first = await acceptRun(deps(executor), { prompt: 'web task', kind: 'chat' });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.remaining, 1);
    await complete(first.run);

    const second = await acceptRun(deps(executor), { prompt: 'phone task', kind: 'whatsapp' });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.remaining, 0);
    await complete(second.run);

    // The api bucket has spent nothing of its own, but the day is gone.
    const third = await acceptRun(deps(executor), { prompt: 'api task', kind: 'api' });
    assert.equal(third.ok, false);
    if (third.ok || third.reason !== 'budget') return assert.fail('expected budget refusal');
    assert.equal(third.used, 2);
    assert.equal(third.limit, 2);
    assert.equal(started.length, 2);

    assert.equal(await peekBudget(db, 'engine'), 2);
    assert.equal(await peekBudget(db, 'web'), 1);
    assert.equal(await peekBudget(db, 'whatsapp'), 1);
    assert.equal(await peekBudget(db, 'api'), 0);
    // The refused run was closed, not left queued blocking the next task.
    assert.equal(await getActiveRun(db), null);
  });

  test('channel rows from before the global bucket still count toward the cap', async () => {
    // A day that started under per-channel accounting: 1 web + 1 whatsapp
    // already spent, no engine row yet, limit 2. Nothing is left.
    await seedBudget('web', 1);
    await seedBudget('whatsapp', 1);
    const { executor, started } = fakeExecutor();

    const result = await acceptRun(deps(executor), { prompt: 'one more', kind: 'chat' });
    assert.equal(result.ok, false);
    if (result.ok || result.reason !== 'budget') return assert.fail('expected budget refusal');
    assert.equal(started.length, 0);
    // The refused claim spent nothing and left no queued run behind.
    assert.equal(await peekBudget(db, 'web'), 1);
    assert.equal(await peekBudget(db, 'whatsapp'), 1);
    assert.equal(await getActiveRun(db), null);
  });

  test('a budget refusal closes the run as budget_exceeded', async () => {
    const { executor } = fakeExecutor();
    const first = await acceptRun(deps(executor, 1), { prompt: 'only task', kind: 'chat' });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    await complete(first.run);

    const refused = await acceptRun(deps(executor, 1), { prompt: 'too many', kind: 'chat' });
    assert.equal(refused.ok, false);
    assert.equal(await getActiveRun(db), null);
    const rows = await db.query<{ status: string; error_type: string }>(
      "SELECT status, error_type FROM runs WHERE prompt = 'too many'",
    );
    assert.deepEqual(rows, [{ status: 'failed', error_type: 'budget_exceeded' }]);
    assert.equal(await peekBudget(db, 'engine'), 1);
    assert.equal(await peekBudget(db, 'web'), 1);
  });

  test('closing a budget-refused run is retried after a transient DB failure', async () => {
    const { executor } = fakeExecutor();
    const first = await acceptRun(deps(executor, 1), { prompt: 'only task', kind: 'chat' });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    await complete(first.run);

    const flaky = failingDb((sql) => sql.includes('UPDATE runs'), 1);
    const refused = await acceptRun(deps(executor, 1, flaky), { prompt: 'too many', kind: 'chat' });
    assert.equal(refused.ok, false);
    if (refused.ok) return;
    assert.equal(refused.reason, 'budget');
    assert.equal(await getActiveRun(db), null);
  });

  test('remainingRuns reflects the global cap, not just the channel bucket', async () => {
    await seedBudget('web', 2);
    await seedBudget('whatsapp', 1);
    await seedBudget('engine', 3);
    const { executor } = fakeExecutor();
    // WhatsApp spent 1 of 3 itself, but the day as a whole is exhausted.
    assert.equal(await remainingRuns(deps(executor, 3), 'whatsapp'), 0);
    assert.equal(await remainingRuns(deps(executor, 3), 'api'), 0);
  });

  test('remainingRuns counts pre-global-bucket channel rows toward the cap', async () => {
    await seedBudget('web', 2);
    const { executor } = fakeExecutor();
    assert.equal(await remainingRuns(deps(executor, 3), 'chat'), 1);
    assert.equal(await remainingRuns(deps(executor, 3), 'whatsapp'), 1);
  });
});

describe('acceptRun failure cleanup', () => {
  test('executor.start throwing closes the run, refunds both buckets, and unblocks the queue', async () => {
    let shouldThrow = true;
    const { executor, cancelled } = fakeExecutor(() => {
      if (shouldThrow) throw new Error('executor exploded');
    });

    await assert.rejects(
      acceptRun(deps(executor), { prompt: 'doomed task', kind: 'chat' }),
      /executor exploded/,
    );

    assert.equal(await getActiveRun(db), null);
    assert.equal(await peekBudget(db, 'engine'), 0);
    assert.equal(await peekBudget(db, 'web'), 0);
    const rows = await db.query<{ id: string; status: string; error_type: string }>(
      "SELECT id, status, error_type FROM runs WHERE prompt = 'doomed task'",
    );
    assert.equal(rows[0].status, 'failed');
    assert.equal(rows[0].error_type, 'accept_failed');
    assert.deepEqual(cancelled, [rows[0].id]);

    // The next task is accepted and charged normally — nothing is wedged.
    shouldThrow = false;
    const next = await acceptRun(deps(executor), { prompt: 'next task', kind: 'chat' });
    assert.equal(next.ok, true);
    assert.equal(await peekBudget(db, 'engine'), 1);
    assert.equal(await peekBudget(db, 'web'), 1);
  });

  test('a database failure during the budget claim closes the run and spends nothing', async () => {
    const { executor, started } = fakeExecutor();
    const broken = failingDb((sql) => sql.includes('INSERT INTO budgets'), 1);

    await assert.rejects(
      acceptRun(deps(executor, 2, broken), { prompt: 'unlucky task', kind: 'whatsapp' }),
      /injected database failure/,
    );

    assert.equal(started.length, 0);
    assert.equal(await getActiveRun(db), null);
    assert.equal(await peekBudget(db, 'engine'), 0);
    assert.equal(await peekBudget(db, 'whatsapp'), 0);

    const next = await acceptRun(deps(executor), { prompt: 'retry task', kind: 'whatsapp' });
    assert.equal(next.ok, true);
  });

  test('cleanup closing is retried after a transient DB failure', async () => {
    const { executor } = fakeExecutor(() => {
      throw new Error('executor exploded');
    });
    const flaky = failingDb((sql) => sql.includes('UPDATE runs'), 1);

    await assert.rejects(
      acceptRun(deps(executor, 2, flaky), { prompt: 'doomed task', kind: 'chat' }),
      /executor exploded/,
    );
    assert.equal(await getActiveRun(db), null);
    assert.equal(await peekBudget(db, 'engine'), 0);
    assert.equal(await peekBudget(db, 'web'), 0);
  });
});

describe('acceptRun validation and conflicts', () => {
  test('runtime-invalid input is a validation error, not a TypeError, and creates nothing', async () => {
    const { executor } = fakeExecutor();
    const invalid: unknown[] = [
      null,
      { prompt: null, kind: 'chat' },
      { prompt: '   ', kind: 'chat' },
      { prompt: 'task', kind: 'carrier-pigeon' },
      { prompt: 'task', kind: 'chat', conversationId: 42 },
      { prompt: 'task', kind: 'chat', conversationId: '' },
      { prompt: 'task', kind: 'chat', fresh: 'yes' },
    ];
    for (const input of invalid) {
      await assert.rejects(
        acceptRun(deps(executor), input as never),
        (err: Error) => err instanceof Error && !(err instanceof TypeError) && /acceptRun:/.test(err.message),
      );
    }
    await assert.rejects(remainingRuns(deps(executor), 'carrier-pigeon' as never), /remainingRuns:/);
    assert.equal(await getActiveRun(db), null);
    assert.equal(await peekBudget(db, 'engine'), 0);
  });

  test('a non-positive budget limit is refused before any run or claim exists', async () => {
    const { executor } = fakeExecutor();
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(
        acceptRun(deps(executor, limit), { prompt: 'task', kind: 'chat' }),
        /dailyRunBudget must be a positive integer/,
      );
    }
    assert.equal(await getActiveRun(db), null);
    assert.equal(await peekBudget(db, 'web'), 0);
    assert.equal(await peekBudget(db, 'engine'), 0);
  });

  test('an in-progress refusal names the active run', async () => {
    const { executor } = fakeExecutor();
    const first = await acceptRun(deps(executor), { prompt: 'running task', kind: 'chat' });
    assert.equal(first.ok, true);
    if (!first.ok) return;

    const second = await acceptRun(deps(executor), { prompt: 'queued task', kind: 'whatsapp' });
    assert.equal(second.ok, false);
    if (second.ok || second.reason !== 'in_progress') return assert.fail('expected in_progress');
    assert.equal(second.active.id, first.run.id);
    assert.equal(second.active.prompt, 'running task');
    // A refused task spends nothing.
    assert.equal(await peekBudget(db, 'whatsapp'), 0);
    assert.equal(await peekBudget(db, 'engine'), 1);
  });

  test('losing the insert race with an unreadable winner returns a complete stub run', async () => {
    const { executor } = fakeExecutor();
    const first = await acceptRun(deps(executor), { prompt: 'running task', kind: 'chat' });
    assert.equal(first.ok, true);
    if (!first.ok) return;

    // Simulate the race: the active-run reads see nothing (the winner is not
    // readable yet), so the insert hits the unique index and the fallback
    // stub is what the caller gets.
    const blind: Db = {
      dialect: db.dialect,
      async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
        if (sql.includes("status IN ('queued'")) return [];
        return db.query<T>(sql, params);
      },
      exec: (sql) => db.exec(sql),
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
    };

    const result = await acceptRun(deps(executor, 2, blind), { prompt: 'racing task', kind: 'api' });
    assert.equal(result.ok, false);
    if (result.ok || result.reason !== 'in_progress') return assert.fail('expected in_progress');
    const stub = result.active;
    assert.equal(stub.prompt, 'Another task');
    assert.equal(stub.kind, 'api');
    assert.equal(stub.status, 'running');
    assert.equal(stub.engine, 'scripted');
    assert.equal(stub.conversationId, null);
    assert.equal(stub.interactionId, null);
    assert.equal(stub.environmentId, null);
    assert.equal(stub.previousInteractionId, null);
    assert.equal(stub.errorType, null);
    assert.equal(stub.errorMessage, null);
    assert.equal(stub.finishedAt, null);
    assert.ok(!Number.isNaN(Date.parse(stub.startedAt)), 'startedAt must be a real timestamp');
    // Every field of Run is present — no undefined for the UI to trip over.
    for (const [key, value] of Object.entries(stub)) {
      assert.notEqual(value, undefined, `stub.${key} must not be undefined`);
    }
    // The real winner is untouched.
    const winner = await getRun(db, first.run.id);
    assert.equal(winner?.status, 'queued');
  });
});

describe('budgetResetsAt', () => {
  test('is the next UTC midnight', () => {
    assert.equal(budgetResetsAt(Date.UTC(2026, 0, 1, 0, 0, 0)), '2026-01-02T00:00:00Z');
    assert.equal(budgetResetsAt(Date.UTC(2026, 0, 1, 23, 59, 59)), '2026-01-02T00:00:00Z');
    assert.equal(budgetResetsAt(Date.UTC(2026, 11, 31, 12, 0, 0)), '2027-01-01T00:00:00Z');
  });

  test('rejects a non-finite timestamp instead of throwing a RangeError', () => {
    assert.throws(() => budgetResetsAt(Number.NaN), /finite timestamp/);
  });
});
});
