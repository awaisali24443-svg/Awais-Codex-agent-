/**
 * Daily budget tests — real PostgreSQL (PGlite, in-process), no network.
 *
 * Covers the per-bucket cap multiplication (web+whatsapp+api each spending
 * the full limit), `limit <= 0` granting a first run, the DB-session
 * timezone day boundary, and cross-midnight / double refunds.
 */
import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import {
  BudgetExceededError,
  budgetSnapshot,
  consumeRunBudget,
  consumeRunBudgetClaim,
  peekBudget,
  refundBudgetClaim,
  refundRunBudget,
  type BudgetBucket,
} from './budget.js';

let db: Db;

before(async () => {
  db = await createDb('');
  await migrate(db);
});

after(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.query('DELETE FROM budgets');
});

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function utcDayOffset(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

async function seed(bucket: BudgetBucket, count: number, day = utcToday()): Promise<void> {
  await db.query(
    `INSERT INTO budgets (day, bucket, count) VALUES ($1::date, $2, $3)
     ON CONFLICT (day, bucket) DO UPDATE SET count = EXCLUDED.count`,
    [day, bucket, count],
  );
}

async function rowCount(bucket: string, day = utcToday()): Promise<number | null> {
  const rows = await db.query<{ count: number }>(
    'SELECT count FROM budgets WHERE day = $1::date AND bucket = $2',
    [day, bucket],
  );
  return rows[0]?.count ?? null;
}

describe('global + per-channel cap', () => {
  test('channels share one global cap instead of each getting the full limit', async () => {
    await consumeRunBudget(db, 'web', 2);
    await consumeRunBudget(db, 'whatsapp', 2);

    // The third channel still has its whole per-channel allowance, but the
    // global cap is spent — this used to succeed (3x the daily cap).
    await assert.rejects(
      () => consumeRunBudget(db, 'api', 2),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.equal(err.bucket, 'engine');
        assert.equal(err.used, 2);
        assert.equal(err.limit, 2);
        return true;
      },
    );
    assert.equal(await rowCount('api'), null, 'a refused claim charges no bucket');
    assert.equal(await peekBudget(db, 'engine'), 2);

    const snapshot = await budgetSnapshot(db, ['web', 'whatsapp', 'api'], 2);
    assert.deepEqual(
      snapshot.map((s) => [s.bucket, s.used, s.remaining]),
      [
        ['web', 1, 0],
        ['whatsapp', 1, 0],
        ['api', 0, 0],
      ],
      'remaining is bounded by the global cap, not just the channel count',
    );
  });

  test('a channel that spent the whole day is refused by name, spending nothing', async () => {
    await seed('whatsapp', 100);
    await assert.rejects(
      () => consumeRunBudget(db, 'whatsapp', 100),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.equal(err.bucket, 'whatsapp');
        assert.equal(err.used, 100);
        return true;
      },
    );
    assert.equal(await rowCount('whatsapp'), 100);
    assert.equal(await rowCount('engine'), null, 'refusal must not charge the global bucket');
  });

  test('consume returns the binding (global) usage so remaining is truthful', async () => {
    assert.equal(await consumeRunBudget(db, 'web', 10), 1);
    assert.equal(await consumeRunBudget(db, 'whatsapp', 10), 2);
    // Web has spent 1 of its own, but only 8 runs can still start today.
    assert.equal(await consumeRunBudget(db, 'web', 10), 3);
    assert.equal(await peekBudget(db, 'web'), 2);
  });

  test('claiming the engine bucket directly spends only the global cap', async () => {
    const claim = await consumeRunBudgetClaim(db, 'engine', 2);
    assert.equal(claim.used, 1);
    assert.equal(claim.globalUsed, 1);
    assert.equal(await rowCount('web'), null);
    await consumeRunBudget(db, 'web', 2);
    await assert.rejects(() => consumeRunBudget(db, 'api', 2), BudgetExceededError);
  });

  test('legacy channel rows with no engine row still count toward the global cap', async () => {
    // A day spent before the global bucket existed.
    await seed('web', 60);
    await seed('whatsapp', 30);
    assert.equal(await peekBudget(db, 'engine'), 90);

    const claim = await consumeRunBudgetClaim(db, 'api', 100);
    assert.equal(claim.globalUsed, 91);
    assert.equal(await rowCount('engine'), 91, 'first claim materialises the legacy floor');

    const snapshot = await budgetSnapshot(db, ['web', 'api', 'engine'], 100);
    assert.deepEqual(
      snapshot.map((s) => [s.bucket, s.used, s.remaining]),
      [
        ['web', 60, 9],
        ['api', 1, 9],
        ['engine', 91, 9],
      ],
    );
  });

  test('a legacy day already at the cap across channels refuses further runs', async () => {
    await seed('web', 60);
    await seed('whatsapp', 40);
    await assert.rejects(() => consumeRunBudget(db, 'api', 100), BudgetExceededError);
    assert.equal(await rowCount('api'), null);
  });

  test('concurrent claims across channels never exceed the cap', async () => {
    const buckets: BudgetBucket[] = ['web', 'whatsapp', 'api'];
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => consumeRunBudget(db, buckets[i % 3], 5)),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 7);
    assert.equal(await peekBudget(db, 'engine'), 5);
    const channelSum =
      (await peekBudget(db, 'web')) + (await peekBudget(db, 'whatsapp')) + (await peekBudget(db, 'api'));
    assert.equal(channelSum, 5);
  });

  test('a claim composes inside a caller transaction (no nested transaction)', async () => {
    const claim = await db.transaction((tx) => consumeRunBudgetClaim(tx, 'web', 10));
    assert.equal(claim.globalUsed, 1);
    assert.equal(await peekBudget(db, 'engine'), 1);

    // A refused claim inside a caller transaction spends nothing on either
    // bucket once the caller rolls back.
    await seed('whatsapp', 10);
    await assert.rejects(
      () => db.transaction((tx) => consumeRunBudgetClaim(tx, 'api', 10)),
      BudgetExceededError,
    );
    assert.equal(await rowCount('api'), null);
    assert.equal(await peekBudget(db, 'web'), 1);
  });
});

describe('limit and bucket validation', () => {
  test('limit <= 0 / non-finite grants no run and inserts no row', async () => {
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      await assert.rejects(
        () => consumeRunBudget(db, 'web', limit),
        BudgetExceededError,
        `limit ${limit} must refuse`,
      );
    }
    const rows = await db.query('SELECT bucket FROM budgets');
    assert.equal(rows.length, 0, 'the old insert-first-claim granted one run at limit 0');
  });

  test('a fractional limit floors instead of rounding past the cap', async () => {
    await consumeRunBudget(db, 'web', 2.9);
    await consumeRunBudget(db, 'web', 2.9);
    await assert.rejects(() => consumeRunBudget(db, 'web', 2.9), BudgetExceededError);
  });

  test('an unknown (spoofed) bucket cannot invent a fresh allowance', async () => {
    const spoofed = 'whatsapp-2' as BudgetBucket;
    await assert.rejects(() => consumeRunBudget(db, spoofed, 100), TypeError);
    await assert.rejects(() => peekBudget(db, spoofed), TypeError);
    await assert.rejects(() => budgetSnapshot(db, [spoofed], 100), TypeError);
    await assert.rejects(() => refundRunBudget(db, spoofed), TypeError);
    const rows = await db.query('SELECT bucket FROM budgets');
    assert.equal(rows.length, 0);
  });

  test('snapshot with a zero limit reports zero remaining, not NaN', async () => {
    const [web] = await budgetSnapshot(db, ['web'], 0);
    assert.equal(web.limit, 0);
    assert.equal(web.remaining, 0);
    assert.equal(web.day, utcToday());
  });
});

describe('UTC day boundary', () => {
  test('claims use the UTC date even when the DB session timezone disagrees', async () => {
    // Pick a zone whose local date currently differs from the UTC date:
    // UTC+14 is a day ahead from 10:00 UTC, UTC-12 is a day behind before
    // 12:00 UTC, so one of them always disagrees.
    const zone = new Date().getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
    await db.query(`SET TIME ZONE '${zone}'`);
    try {
      const [{ current_date: sessionDate }] = await db.query<{ current_date: string }>(
        `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS current_date`,
      );
      assert.notEqual(sessionDate, utcToday(), 'test setup: session date must differ from UTC');

      const claim = await consumeRunBudgetClaim(db, 'web', 10);
      assert.equal(claim.day, utcToday());
      assert.equal(await rowCount('web', utcToday()), 1);
      assert.equal(await rowCount('web', sessionDate), null);

      const [web] = await budgetSnapshot(db, ['web'], 10);
      assert.equal(web.day, utcToday());
      assert.equal(web.used, 1);
    } finally {
      await db.query(`SET TIME ZONE 'UTC'`);
    }
  });
});

describe('refunds', () => {
  test('refunding a claim releases both buckets, exactly once', async () => {
    const first = await consumeRunBudgetClaim(db, 'web', 10);
    await consumeRunBudgetClaim(db, 'web', 10);
    assert.equal(await peekBudget(db, 'engine'), 2);

    assert.equal(await refundBudgetClaim(db, first), true);
    assert.equal(await peekBudget(db, 'web'), 1);
    assert.equal(await peekBudget(db, 'engine'), 1);

    // A retrying cleanup path must not mint extra runs.
    assert.equal(await refundBudgetClaim(db, first), false);
    assert.equal(await peekBudget(db, 'web'), 1);
    assert.equal(await peekBudget(db, 'engine'), 1);
  });

  test('a refund pinned to the claim day does not steal from today', async () => {
    const yesterday = utcDayOffset(-1);
    await seed('web', 1, yesterday);
    await seed('engine', 1, yesterday);
    await seed('web', 1);
    await seed('engine', 1);

    assert.equal(await refundRunBudget(db, 'web', yesterday), true);
    assert.equal(await rowCount('web', yesterday), 0);
    assert.equal(await rowCount('engine', yesterday), 0);
    assert.equal(await rowCount('web'), 1, "today's count is untouched");
    assert.equal(await rowCount('engine'), 1);
  });

  test('refunding a channel with nothing claimed leaves the global count alone', async () => {
    await seed('engine', 5);
    assert.equal(await refundRunBudget(db, 'web'), false);
    assert.equal(await rowCount('engine'), 5);
  });

  test('counts floor at zero and an invalid day is rejected', async () => {
    await seed('web', 0);
    await seed('engine', 0);
    assert.equal(await refundRunBudget(db, 'web'), false);
    assert.equal(await rowCount('web'), 0);
    await assert.rejects(() => refundRunBudget(db, 'web', '2026-02-31'), TypeError);
    await assert.rejects(() => refundRunBudget(db, 'web', 'yesterday'), TypeError);
  });
});
