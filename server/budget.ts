/**
 * Daily run budget.
 *
 * The free tier allows roughly 100 agent runs a day, and a run that starts is a
 * run that is spent. So the decision to spend must be atomic, not a read
 * followed by a write — otherwise two simultaneous requests both see "under
 * budget" and both spend.
 *
 * The cap is BOTH global and per channel (the settings copy promises "across
 * every channel and each channel separately"): claiming a run increments the
 * channel bucket (`web` / `whatsapp` / `api`) AND the global `engine` bucket,
 * each capped at the same limit. Claiming only the channel bucket — the old
 * behaviour — let the three channels spend 3× the daily cap between them.
 * Both increments happen in one statement, so a refusal on either cap rolls
 * the other increment back: a refused run spends nothing, on any bucket.
 *
 * The budget day is the UTC date, computed in SQL as
 * `(now() AT TIME ZONE 'UTC')::date` — never `CURRENT_DATE`, which follows the
 * database session's timezone and silently disagreed with the UTC reset time
 * the API reports whenever the session was not set to UTC.
 *
 * Rows written before the global bucket existed have channel counts but no
 * `engine` row. The effective global usage is therefore
 * `max(engine row, sum of channel rows)`, and the first claim after upgrade
 * materialises the `engine` row at that floor — otherwise a day that had
 * already spent 90 runs across channels would be granted a fresh 100.
 */
import type { Db } from './db.js';

export type BudgetBucket = 'web' | 'whatsapp' | 'api' | 'engine';

const BUDGET_BUCKETS: readonly BudgetBucket[] = ['web', 'whatsapp', 'api', 'engine'];
const CHANNEL_BUCKETS: readonly BudgetBucket[] = ['web', 'whatsapp', 'api'];

/** The global bucket every channel claim also spends from. */
export const GLOBAL_BUDGET_BUCKET: BudgetBucket = 'engine';

export interface BudgetSnapshot {
  day: string;
  bucket: BudgetBucket;
  used: number;
  limit: number;
  remaining: number;
}

/**
 * One claimed run. Keep it if the run may need refunding: it pins the claim to
 * the UTC day it was actually spent on (a refund after midnight must not
 * decrement the new day) and makes the refund idempotent in this process.
 */
export interface BudgetClaim {
  readonly bucket: BudgetBucket;
  /** UTC day the run was claimed on, `YYYY-MM-DD`. */
  readonly day: string;
  /** Channel-bucket usage after this claim (global usage for `engine`). */
  readonly used: number;
  /** Global (`engine`) usage after this claim — the binding cap. */
  readonly globalUsed: number;
}

export class BudgetExceededError extends Error {
  constructor(
    readonly bucket: BudgetBucket,
    readonly used: number,
    readonly limit: number,
  ) {
    super(`Daily ${bucket} run budget exhausted (${used}/${limit})`);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Runtime bucket check. The type alone is not a guard: a caller that forwards
 * an unvalidated string (e.g. a spoofed run `kind` mapped straight through)
 * must not be able to invent a fresh bucket with a fresh allowance. The table
 * CHECK constraint would reject unknown buckets too, but as an opaque 500;
 * this fails before any spend with a named error.
 */
function assertBucket(bucket: BudgetBucket): void {
  if (!BUDGET_BUCKETS.includes(bucket)) {
    throw new TypeError(`Unknown budget bucket: ${String(bucket)}`);
  }
}

/**
 * Normalise a caller-supplied limit. Config/settings already enforce
 * 1..10_000, but the claim path must fail closed on its own: the old
 * insert-first-claim SQL granted one run even at `limit <= 0` because its
 * `WHERE` only guarded the conflict path. A non-finite or sub-1 limit means
 * "no runs", a fractional limit floors — never rounds up past the cap.
 */
function effectiveLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 0;
  return Math.max(0, Math.floor(limit));
}

function assertDay(day: string): void {
  // Round-trip through Date so impossible dates (2026-02-31) are rejected too,
  // not just malformed strings.
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new TypeError(`Invalid budget day: ${String(day)} (want YYYY-MM-DD)`);
  }
}

interface BudgetUsage {
  /** UTC day these counts belong to, `YYYY-MM-DD`, as computed by the DB. */
  day: string;
  counts: Map<BudgetBucket, number>;
  /** max(engine row, sum of channel rows) — see the legacy-row note above. */
  globalUsed: number;
}

function cleanCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/**
 * Read one day's bucket counts. With no `day`, the day is today's UTC date as
 * computed by the database (not the app clock, not the session timezone), and
 * the LEFT JOIN guarantees that day is returned even when no budget row exists
 * yet — the snapshot used to fall back to the app's UTC date, which could
 * disagree with the database's day around midnight.
 */
async function readUsage(db: Db, day?: string): Promise<BudgetUsage> {
  const rows = await db.query<{ day: string; bucket: BudgetBucket | null; count: number | null }>(
    `WITH d AS (
       SELECT COALESCE($1::date, (now() AT TIME ZONE 'UTC')::date) AS day
     )
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day, b.bucket, b.count
       FROM d
       LEFT JOIN budgets b ON b.day = d.day`,
    [day ?? null],
  );

  const counts = new Map<BudgetBucket, number>();
  for (const row of rows) {
    if (row.bucket && BUDGET_BUCKETS.includes(row.bucket)) {
      counts.set(row.bucket, cleanCount(row.count));
    }
  }
  const channelSum = CHANNEL_BUCKETS.reduce((sum, bucket) => sum + (counts.get(bucket) ?? 0), 0);
  return {
    day: rows[0]?.day ?? new Date().toISOString().slice(0, 10),
    counts,
    globalUsed: Math.max(counts.get(GLOBAL_BUDGET_BUCKET) ?? 0, channelSum),
  };
}

/**
 * Marker raised inside the claim statement when a cap refuses, so the whole
 * statement — including the other bucket's increment — rolls back. A single
 * statement (rather than `db.transaction`) keeps the claim composable inside
 * a caller's transaction and avoids nested-transaction deadlocks on the
 * single-connection PGlite driver.
 */
const BUDGET_EXCEEDED_MARKER = 'budget_exceeded:';

/**
 * Atomically claim one run from today's budget, spending from both the
 * channel bucket and the global `engine` bucket (each capped at `limit`).
 * Claiming `engine` directly spends only the global bucket.
 *
 * The day boundary is UTC. That does not line up perfectly with the engine's
 * own reset, so the guard is deliberately conservative: it can refuse a run
 * the engine would still have allowed, and can never allow one past the cap.
 *
 * @throws BudgetExceededError when the channel or the global cap is spent
 *         (nothing is charged on either bucket), or when `limit` allows no
 *         runs at all. `error.bucket` names the cap that refused: the
 *         channel when its own cap is spent, `engine` when only the global
 *         cap is.
 * @throws TypeError for an unknown bucket.
 */
export async function consumeRunBudgetClaim(
  db: Db,
  bucket: BudgetBucket,
  limit: number,
): Promise<BudgetClaim> {
  assertBucket(bucket);
  const cap = effectiveLimit(limit);
  if (cap < 1) {
    const usage = await readUsage(db);
    const used = Math.max(usage.counts.get(bucket) ?? 0, usage.globalUsed);
    throw new BudgetExceededError(bucket, used, cap);
  }

  let rows: { day: string; global_used: number; channel_used: number | null }[];
  try {
    rows = await db.query(
      `WITH d AS (
         SELECT (now() AT TIME ZONE 'UTC')::date AS day
       ),
       pre AS (
         -- Effective global usage before this claim, including the legacy
         -- channel-sum floor when no engine row exists yet.
         SELECT GREATEST(
                  COALESCE(MAX(count) FILTER (WHERE bucket = 'engine'), 0),
                  COALESCE(SUM(count) FILTER (WHERE bucket IN ('web', 'whatsapp', 'api')), 0),
                  0
                ) AS global_used,
         COALESCE(MAX(count) FILTER (WHERE bucket = $1::text), 0) AS bucket_used
           FROM budgets, d
          WHERE budgets.day = d.day
       ),
       eng AS (
         INSERT INTO budgets (day, bucket, count)
         SELECT d.day, 'engine', pre.global_used + 1
           FROM d, pre
          WHERE pre.global_used < $2::int
         ON CONFLICT (day, bucket)
         DO UPDATE SET count = GREATEST(budgets.count, EXCLUDED.count - 1) + 1
               -- Re-checked against the row as locked, so a concurrent claim
               -- that filled the cap first makes this match nothing.
               WHERE GREATEST(budgets.count, EXCLUDED.count - 1) < $2::int
         RETURNING count
       ),
       chan AS (
         INSERT INTO budgets (day, bucket, count)
         SELECT d.day, $1::text, 1
           FROM d
          WHERE $1::text <> 'engine'
            AND EXISTS (SELECT 1 FROM eng)
         ON CONFLICT (day, bucket)
         DO UPDATE SET count = budgets.count + 1
               WHERE budgets.count < $2::int
         RETURNING count
       )
       SELECT to_char((SELECT day FROM d), 'YYYY-MM-DD') AS day,
              (SELECT count FROM eng) AS global_used,
              (SELECT count FROM chan) AS channel_used,
              -- Both increments or neither: if either cap refused, raise so
              -- the statement rolls the other increment back too.
              CASE WHEN (SELECT count(*) FROM eng) = 1
                    AND ($1::text = 'engine' OR (SELECT count(*) FROM chan) = 1)
                   THEN 1
                   -- Counts ride in the marker: after this error the
                   -- caller's transaction (if any) is aborted, so a
                   -- follow-up read to name the refusing cap may fail.
                   ELSE ('${BUDGET_EXCEEDED_MARKER}' || $1::text || ':'
                         || pre.bucket_used || ':' || pre.global_used)::int
              END AS ok
         FROM pre`,
      [bucket, cap],
    );
  } catch (err) {
    if (err instanceof Error && err.message.includes(BUDGET_EXCEEDED_MARKER)) {
      // Name the cap that refused: the channel when its own count is spent
      // (the single-channel-spent-the-day case), otherwise the global cap.
      // Prefer a fresh read; inside a caller's now-aborted transaction that
      // read fails, so fall back to the counts embedded in the marker.
      const marker = new RegExp(`${BUDGET_EXCEEDED_MARKER}[a-z]+:(\\d+):(\\d+)`).exec(err.message);
      let channelUsed = marker ? Number(marker[1]) : cap;
      let globalUsed = marker ? Number(marker[2]) : cap;
      try {
        const usage = await readUsage(db);
        channelUsed = usage.counts.get(bucket) ?? 0;
        globalUsed = usage.globalUsed;
      } catch {
        // Aborted caller transaction — marker counts stand.
      }
      if (bucket !== GLOBAL_BUDGET_BUCKET && channelUsed >= cap) {
        throw new BudgetExceededError(bucket, channelUsed, cap);
      }
      throw new BudgetExceededError(GLOBAL_BUDGET_BUCKET, Math.max(globalUsed, cap), cap);
    }
    throw err;
  }

  const row = rows[0];
  const globalUsed = cleanCount(row.global_used);
  return {
    bucket,
    day: row.day,
    used: bucket === GLOBAL_BUDGET_BUCKET ? globalUsed : cleanCount(row.channel_used),
    globalUsed,
  };
}

/**
 * Claim one run and return the binding usage afterwards — the global count,
 * which is always >= the channel count. `limit - returned` is therefore the
 * number of runs that can actually still start today, on any channel; the
 * old channel-only count overstated that whenever another channel had spent.
 *
 * Prefer {@link consumeRunBudgetClaim} when the claim may need refunding.
 */
export async function consumeRunBudget(
  db: Db,
  bucket: BudgetBucket,
  limit: number,
): Promise<number> {
  const claim = await consumeRunBudgetClaim(db, bucket, limit);
  return claim.globalUsed;
}

/**
 * Read today's usage without spending anything. Channel buckets report their
 * own count; `engine` reports the effective global usage (including the
 * legacy channel-sum floor when no engine row exists yet).
 */
export async function peekBudget(db: Db, bucket: BudgetBucket): Promise<number> {
  assertBucket(bucket);
  const usage = await readUsage(db);
  return bucket === GLOBAL_BUDGET_BUCKET ? usage.globalUsed : (usage.counts.get(bucket) ?? 0);
}

export async function budgetSnapshot(
  db: Db,
  buckets: BudgetBucket[],
  limit: number,
): Promise<BudgetSnapshot[]> {
  for (const bucket of buckets) assertBucket(bucket);
  const cap = effectiveLimit(limit);
  // One read for every bucket, mapped in code: `bucket = ANY($1)` needs the
  // driver to serialise a JS array as a Postgres array, and PGlite and
  // node-postgres do not agree on that — the query silently returned nothing
  // under test. A day's budget table has at most one row per channel anyway.
  const usage = await readUsage(db);

  return buckets.map((bucket) => {
    const used =
      bucket === GLOBAL_BUDGET_BUCKET ? usage.globalUsed : (usage.counts.get(bucket) ?? 0);
    return {
      day: usage.day,
      bucket,
      used,
      limit: cap,
      // Remaining is bounded by BOTH caps: a channel with 99 of its own runs
      // left still cannot start one when the global cap is spent.
      remaining: Math.max(0, cap - Math.max(used, usage.globalUsed)),
    };
  });
}

/**
 * Release a claimed run, decrementing both the channel bucket and the global
 * bucket on the day the claim was spent. Used when a run is refused *after*
 * the claim (for example the one-mission-at-a-time rule rejected it) so a
 * failed attempt never counts against the day.
 *
 * `day` defaults to today (UTC) for callers that never kept the claim, but
 * passing the claim's day — or using {@link refundBudgetClaim} — is the only
 * correct form across midnight: the old signature always refunded *today's*
 * row, stealing a run from the new day for a claim spent yesterday.
 *
 * Returns whether a count was actually decremented. This form cannot detect
 * a double refund (it carries no claim identity); prefer
 * {@link refundBudgetClaim}. Counts floor at 0 either way.
 */
export async function refundRunBudget(
  db: Db,
  bucket: BudgetBucket,
  day?: string,
): Promise<boolean> {
  assertBucket(bucket);
  if (day !== undefined) assertDay(day);

  // One statement, like the claim: composable inside a caller's transaction.
  // The global bucket is only decremented when the primary bucket actually
  // was — refunding a channel with nothing left must not steal from the
  // global count other claims paid into.
  const rows = await db.query<{ refunded: boolean }>(
    `WITH d AS (
       SELECT COALESCE($2::date, (now() AT TIME ZONE 'UTC')::date) AS day
     ),
     prim AS (
       UPDATE budgets
          SET count = count - 1
        WHERE day = (SELECT day FROM d) AND bucket = $1::text AND count > 0
       RETURNING count
     ),
     glob AS (
       UPDATE budgets
          SET count = count - 1
        WHERE day = (SELECT day FROM d)
          AND bucket = 'engine'
          AND $1::text <> 'engine'
          AND count > 0
          AND EXISTS (SELECT 1 FROM prim)
       RETURNING count
     )
     SELECT EXISTS (SELECT 1 FROM prim) AS refunded`,
    [bucket, day ?? null],
  );
  return rows[0]?.refunded === true;
}

/** Claims already refunded (or being refunded) by this process. */
const refundedClaims = new WeakSet<BudgetClaim>();

/**
 * Refund one specific claim, on its own day, at most once: a second call with
 * the same claim object is a no-op returning `false`, so a retrying cleanup
 * path cannot mint extra runs by refunding repeatedly. (Guarding the same
 * claim across processes/restarts would need a persisted claim token — a
 * schema change outside this module; counts still floor at 0.)
 */
export async function refundBudgetClaim(db: Db, claim: BudgetClaim): Promise<boolean> {
  if (refundedClaims.has(claim)) return false;
  // Mark before awaiting so two concurrent refunds of one claim cannot both
  // decrement; unmark on failure so the refund can be retried.
  refundedClaims.add(claim);
  try {
    return await refundRunBudget(db, claim.bucket, claim.day);
  } catch (err) {
    refundedClaims.delete(claim);
    throw err;
  }
}
