/**
 * Database adapter — one Postgres dialect, two drivers.
 *
 *   DATABASE_URL set  -> `pg` Pool   (Neon, or any Postgres)
 *   DATABASE_URL unset-> PGlite      (in-process Postgres, for tests/local dev)
 *
 * Keeping a single dialect means the schema, migrations and every query are
 * identical in dev, CI and production. The driver is the only difference.
 *
 * Neon specifics handled here:
 *   - SSL is required (sslmode=require in the connection string) and the
 *     certificate IS verified. Neon's certificates chain to a public CA, so
 *     `rejectUnauthorized: false` was never necessary — it only opened a
 *     MITM hole and silently downgraded even `sslmode=verify-full`.
 *     The single escape hatch is an explicit
 *     DATABASE_SSL_REJECT_UNAUTHORIZED=false (self-signed private Postgres),
 *     which logs a loud warning.
 *   - Neon hands out a *pooled* URL (PgBouncer, transaction mode) on hosts
 *     containing "-pooler". In that mode only transaction-scoped advisory
 *     locks and unnamed statements are safe, so:
 *       * we never use named prepared statements
 *       * we only take `pg_advisory_xact_lock`, never session-level locks
 *   - compute scales to zero, so the first query after idle pays a cold start;
 *     connect() therefore retries once instead of failing the request
 *
 * Transaction semantics are the same on both drivers:
 *   - `tx.transaction(fn)` nests via SAVEPOINT, never a second BEGIN and
 *     never `client.connect()` on an already-connected pooled client.
 *   - PGlite is single-connection, so EVERY operation (not just
 *     transactions) goes through one serial queue. A plain `query()` from
 *     another caller can no longer interleave inside an open transaction,
 *     read uncommitted rows, or be rolled back with somebody else's work.
 *     Re-entrancy is detected with AsyncLocalStorage, so code inside a
 *     transaction callback that mistakenly uses the outer `db` handle joins
 *     the transaction instead of deadlocking on the queue.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

export type Dialect = 'pg' | 'pglite';

export interface Db {
  readonly dialect: Dialect;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run several statements with no parameters (migrations, DDL). */
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Thrown when the pool wait queue is saturated; map to HTTP 503 upstream. */
export class DbSaturatedError extends Error {
  readonly statusCode = 503;
  constructor(message = 'Database pool is saturated; retry shortly') {
    super(message);
    this.name = 'DbSaturatedError';
  }
}

const PG_RETRY_DELAY_MS = 750;
/** Hard cap on callers queued waiting for a pooled client (was: unbounded). */
const MAX_POOL_WAITING = 100;
const STATEMENT_TIMEOUT_MS = 30_000;

/**
 * Parse a Postgres URL without ever echoing it back: the string carries the
 * password, so error messages must not include it.
 */
export function parseDatabaseUrl(connectionString: string): URL {
  let url: URL;
  try {
    url = new URL(connectionString.trim());
  } catch {
    throw new Error('DATABASE_URL is not a valid URL (value withheld: it contains credentials)');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`DATABASE_URL must use postgres:// or postgresql://, got ${url.protocol}//`);
  }
  if (!url.hostname) {
    throw new Error('DATABASE_URL has no hostname');
  }
  return url;
}

/** True only when the *hostname* is a Neon host — not when "neon.tech" appears in a password/path. */
export function isNeonHost(connectionString: string): boolean {
  const host = parseDatabaseUrl(connectionString).hostname.toLowerCase();
  return host === 'neon.tech' || host.endsWith('.neon.tech');
}

/** True only when the *hostname* carries PgBouncer's "-pooler" label. */
export function isPooledHost(connectionString: string): boolean {
  const host = parseDatabaseUrl(connectionString).hostname.toLowerCase();
  return host.split('.').some((label) => label.endsWith('-pooler'));
}

/**
 * Resolve TLS options from the URL properly (host + sslmode query param),
 * honouring the requested mode instead of downgrading it.
 *
 *   sslmode=disable            -> no TLS (explicit operator choice; warned for Neon)
 *   sslmode=require|prefer|verify-ca|verify-full, or a Neon host
 *                              -> TLS with certificate verification
 *   otherwise                  -> undefined (driver/URL defaults)
 *
 * DATABASE_SSL_REJECT_UNAUTHORIZED=false is the only way to get unverified
 * TLS, and only when TLS is on at all.
 */
export function resolvePgSsl(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): { rejectUnauthorized: boolean } | undefined {
  const url = parseDatabaseUrl(connectionString);
  const host = url.hostname.toLowerCase();
  const neon = host === 'neon.tech' || host.endsWith('.neon.tech');
  const sslmode = (url.searchParams.get('sslmode') ?? '').toLowerCase();

  if (sslmode === 'disable') {
    if (neon) {
      console.warn('[db] sslmode=disable against a Neon host — Neon requires TLS; this will likely fail');
    }
    return undefined;
  }
  const wantsTls =
    neon || ['require', 'prefer', 'verify-ca', 'verify-full'].includes(sslmode);
  if (!wantsTls) return undefined;

  const rejectUnauthorized = env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false';
  if (!rejectUnauthorized) {
    console.warn(
      '[db] DATABASE_SSL_REJECT_UNAUTHORIZED=false — TLS certificates will NOT be verified (MITM risk)',
    );
  }
  return { rejectUnauthorized };
}

// ---------------------------------------------------------------------------
// pg driver
// ---------------------------------------------------------------------------

interface PgWrapperState {
  closed: boolean;
  savepointSeq: number;
}

/**
 * Wrap a `pg` Pool as a Db. The pool/client distinction is explicit state,
 * never duck-typing: a PoolClient also has `connect`/`end`, which is exactly
 * how nested transactions used to call `client.connect()` on a connected
 * client and `tx.close()` used to end a pooled client under the pool.
 */
function pgPoolDb(pool: pg.Pool, dialect: Dialect = 'pg'): Db {
  const state: PgWrapperState = { closed: false, savepointSeq: 0 };

  const assertOpen = (): void => {
    if (state.closed) throw new Error('Database pool is closed');
    if (pool.waitingCount >= MAX_POOL_WAITING) throw new DbSaturatedError();
  };

  const db: Db = {
    dialect,
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      assertOpen();
      const res = await pool.query(sql, params as never[]);
      return res.rows as T[];
    },
    async exec(sql: string): Promise<void> {
      assertOpen();
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      assertOpen();
      const client = await pool.connect();
      let destroy: Error | undefined;
      try {
        await client.query('BEGIN');
      } catch (err) {
        // A client that cannot even BEGIN is broken; never return it to the pool.
        client.release(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
      try {
        const result = await fn(pgClientDb(client, dialect, state));
        try {
          await client.query('COMMIT');
        } catch (err) {
          // Commit outcome is ambiguous and the connection state unknown.
          destroy = err instanceof Error ? err : new Error(String(err));
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
        return result;
      } catch (err) {
        if (!destroy) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackErr) {
            destroy = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
          }
        }
        throw err;
      } finally {
        // release(err) destroys the client instead of recycling a broken one.
        client.release(destroy);
      }
    },
    async close(): Promise<void> {
      if (state.closed) return;
      state.closed = true;
      await pool.end();
    },
  };
  return db;
}

/** Wrap one checked-out client. Nested transactions become savepoints. */
function pgClientDb(client: pg.PoolClient, dialect: Dialect, state: PgWrapperState): Db {
  return {
    dialect,
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await client.query(sql, params as never[]);
      return res.rows as T[];
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      const name = `sp_${++state.savepointSeq}`;
      await client.query(`SAVEPOINT ${name}`);
      try {
        const result = await fn(pgClientDb(client, dialect, state));
        await client.query(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
        await client.query(`RELEASE SAVEPOINT ${name}`).catch(() => {});
        throw err;
      }
    },
    async close(): Promise<void> {
      // No-op by design: this client belongs to the pool and to the outer
      // transaction. Ending it here would corrupt both.
    },
  };
}

// ---------------------------------------------------------------------------
// PGlite driver
// ---------------------------------------------------------------------------

interface PgliteTxContext {
  active: boolean;
  savepointSeq: number;
}

/** In-process Postgres for tests and local development without a database server. */
async function createPgliteDb(): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const lite = await PGlite.create();

  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  const txContext = new AsyncLocalStorage<PgliteTxContext>();

  /** Serialise one unit of work on the single connection. */
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    // The queue itself must survive a failed unit.
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const rawQuery = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const res = await lite.query(sql, params as never[]);
    return res.rows as T[];
  };
  const rawExec = async (sql: string): Promise<void> => {
    await lite.exec(sql);
  };

  const db: Db = {
    dialect: 'pglite',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      if (closed) throw new Error('Database is closed');
      // Inside a transaction callback (same async context): join it.
      // Any other caller queues behind the open transaction.
      if (txContext.getStore()?.active) return rawQuery<T>(sql, params);
      return enqueue(() => rawQuery<T>(sql, params));
    },
    async exec(sql: string): Promise<void> {
      if (closed) throw new Error('Database is closed');
      if (txContext.getStore()?.active) return rawExec(sql);
      return enqueue(() => rawExec(sql));
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      if (closed) throw new Error('Database is closed');
      const parent = txContext.getStore();
      if (parent?.active) {
        // Nested transaction: savepoint on the same connection, no queueing
        // (queueing here is what used to deadlock on the tail promise).
        const name = `sp_${++parent.savepointSeq}`;
        await rawExec(`SAVEPOINT ${name}`);
        try {
          const result = await fn(db);
          await rawExec(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (err) {
          await rawExec(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
          await rawExec(`RELEASE SAVEPOINT ${name}`).catch(() => {});
          throw err;
        }
      }
      return enqueue(async () => {
        const context: PgliteTxContext = { active: true, savepointSeq: 0 };
        await rawExec('BEGIN');
        try {
          const result = await txContext.run(context, () => fn(db));
          await rawExec('COMMIT');
          return result;
        } catch (err) {
          await rawExec('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          // Fire-and-forget work spawned inside the callback must not join a
          // transaction that no longer exists.
          context.active = false;
        }
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await enqueue(async () => {
        await lite.close();
      });
    },
  };

  return db;
}

export async function createDb(connectionString = process.env.DATABASE_URL): Promise<Db> {
  if (!connectionString || !connectionString.trim()) {
    return createPgliteDb();
  }

  const url = connectionString.trim();
  const parsed = parseDatabaseUrl(url); // throws a credential-free error on garbage
  const pooled = isPooledHost(url);
  const ssl = resolvePgSsl(url);

  const pool = new pg.Pool({
    connectionString: url,
    ssl,
    // Free-tier friendly. Keep small: the server is a relay, not a data cruncher.
    max: pooled ? 3 : 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // Timeouts apply on EVERY connection, pooled or not: a non-pooled query
    // used to be able to hang forever. Migrations raise these locally
    // (SET LOCAL) inside their transaction.
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: STATEMENT_TIMEOUT_MS + 5_000,
    lock_timeout: 15_000,
    idle_in_transaction_session_timeout: 60_000,
    // Pin the session timezone so CURRENT_DATE-style logic cannot drift with
    // the server default. Startup `options` are not safe through PgBouncer
    // transaction pooling, so pooled connections rely on queries using
    // `(now() AT TIME ZONE 'UTC')::date` instead (see budget.ts).
    ...(pooled ? {} : { options: '-c timezone=UTC' }),
  });
  void parsed;

  // A pool-level error must never crash the process (Neon recycling connections
  // during scale-to-zero is normal and expected).
  pool.on('error', (err) => {
    console.error('[db] idle client error (recovering):', err.message);
  });

  const db = pgPoolDb(pool);

  // Warm the connection once, tolerating the Neon cold start.
  try {
    await db.query('SELECT 1');
  } catch (firstErr) {
    await new Promise((r) => setTimeout(r, PG_RETRY_DELAY_MS));
    try {
      await db.query('SELECT 1');
    } catch (secondErr) {
      console.error('[db] could not reach Postgres:', (secondErr as Error).message);
      await db.close().catch(() => {});
      throw secondErr;
    }
    console.warn('[db] connected after cold-start retry:', (firstErr as Error).message);
  }

  return db;
}

// ---------------------------------------------------------------------------
// run_events
// ---------------------------------------------------------------------------

const MAX_EVENT_PAYLOAD_CHARS = 1_000_000;

/**
 * JSON-stringify an event payload without ever throwing inside the caller's
 * transaction: circular structures and BigInts (both plausible in tool
 * output) become explicit markers instead of aborting the whole append.
 */
export function safeStringifyPayload(payload: unknown): string {
  const seen = new WeakSet<object>();
  let text: string | undefined;
  try {
    text = JSON.stringify(payload ?? {}, (_key, value: unknown) => {
      if (typeof value === 'bigint') return value.toString();
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
      }
      return value;
    });
  } catch {
    text = undefined;
  }
  if (text === undefined) text = '{"unserializable":true}';
  if (text.length > MAX_EVENT_PAYLOAD_CHARS) {
    return JSON.stringify({
      truncated: true,
      originalChars: text.length,
      preview: text.slice(0, MAX_EVENT_PAYLOAD_CHARS),
    });
  }
  return text;
}

/**
 * Allocate the next gap-free sequence number for a run and append an event.
 * Must run inside a transaction: the advisory lock is transaction-scoped, which
 * is exactly what PgBouncer transaction pooling supports.
 */
export async function appendEvent(
  tx: Db,
  runId: string,
  type: string,
  payload: unknown,
): Promise<number> {
  if (!runId || typeof runId !== 'string') throw new Error('appendEvent: runId is required');
  if (!type || typeof type !== 'string') throw new Error('appendEvent: type is required');
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [runId]);
  const rows = await tx.query<{ seq: number }>(
    `INSERT INTO run_events (run_id, seq, type, payload)
     VALUES ($1, COALESCE((SELECT MAX(seq) FROM run_events WHERE run_id = $1), 0) + 1, $2, $3::jsonb)
     RETURNING seq`,
    [runId, type, safeStringifyPayload(payload)],
  );
  const seq = rows[0]?.seq;
  if (typeof seq !== 'number' || !Number.isFinite(seq)) {
    throw new Error(`appendEvent: insert for run ${runId} returned no sequence number`);
  }
  return seq;
}

function validateKeepDays(keepDays: number, fn: string): number {
  if (typeof keepDays !== 'number' || !Number.isFinite(keepDays) || keepDays < 0) {
    // A negative/garbage retention must never silently become "delete
    // everything" (keepDays=0 already means that, explicitly).
    throw new Error(`${fn}: keepDays must be a finite number >= 0, got ${String(keepDays)}`);
  }
  return keepDays;
}

/**
 * Retention: run_events is append-only and grows with every mission.
 * Neon's free tier is 0.5 GB, so prune on a schedule (or at boot).
 * Run rows survive — only the replayable event tail is trimmed.
 */
export async function pruneRunEvents(db: Db, keepDays = 14): Promise<number> {
  const days = validateKeepDays(keepDays, 'pruneRunEvents');
  const rows = await db.query<{ count: string }>(
    `WITH deleted AS (
       DELETE FROM run_events WHERE at < now() - ($1 || ' days')::interval RETURNING 1
     )
     SELECT count(*)::text AS count FROM deleted`,
    [String(days)],
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Retention for WhatsApp updates: payloads hold full message PII and were
 * previously kept forever. Only processed rows are pruned — an unprocessed
 * row is still owed work, however old it is.
 */
export async function pruneWaUpdates(db: Db, keepDays = 30): Promise<number> {
  const days = validateKeepDays(keepDays, 'pruneWaUpdates');
  const rows = await db.query<{ count: string }>(
    `WITH deleted AS (
       DELETE FROM wa_updates
        WHERE processed_at IS NOT NULL
          AND processed_at < now() - ($1 || ' days')::interval
        RETURNING 1
     )
     SELECT count(*)::text AS count FROM deleted`,
    [String(days)],
  );
  return Number(rows[0]?.count ?? 0);
}

// ---------------------------------------------------------------------------
// Run ownership / orphan recovery
// ---------------------------------------------------------------------------

/**
 * Minimum lease age before a run may be declared orphaned, whatever the
 * caller asks for. Boot used to pass 0 ("every in-flight run is orphaned by
 * definition"), which is only true for a guaranteed single instance: during
 * a rolling deploy the new instance killed the old instance's live mission,
 * freed the single-active slot, and allowed a duplicate spend.
 */
export const MIN_ORPHAN_AGE_MINUTES = 10;

export interface MarkOrphanedOptions {
  /**
   * Also orphan 'paused' runs. Default false: a paused run is waiting on
   * purpose and must not be failed by a restart. (It still occupies the
   * single-active slot; cancel it explicitly if it is truly abandoned.)
   */
  includePaused?: boolean;
  /** Only orphan runs owned by this instance id (or unowned when omitted). */
  ownerId?: string;
}

/**
 * Claim/refresh ownership of a run. The executor should call this when a run
 * starts and then heartbeat (same call) well inside MIN_ORPHAN_AGE_MINUTES,
 * so another instance booting can tell a live mission from a crashed one.
 * Returns false when the run is no longer in-flight or owned by someone else
 * with a fresh heartbeat.
 */
export async function heartbeatRun(db: Db, runId: string, ownerId: string): Promise<boolean> {
  if (!runId || !ownerId) throw new Error('heartbeatRun: runId and ownerId are required');
  const rows = await db.query<{ id: string }>(
    `UPDATE runs
        SET owner_id = $2, heartbeat_at = now()
      WHERE id = $1
        AND status IN ('queued', 'running', 'paused')
        AND (owner_id IS NULL OR owner_id = $2
             OR COALESCE(heartbeat_at, started_at) < now() - ($3 || ' minutes')::interval)
      RETURNING id`,
    [runId, ownerId, String(MIN_ORPHAN_AGE_MINUTES)],
  );
  return rows.length > 0;
}

/**
 * Orphan recovery: fail in-flight runs whose lease has expired.
 *
 * A run is orphaned only when its heartbeat (falling back to started_at for
 * rows written before heartbeats existed) is older than the lease window.
 * `maxAgeMinutes` below MIN_ORPHAN_AGE_MINUTES is raised to the minimum —
 * passing 0 no longer kills every live run on a second instance. Each
 * orphan also gets a terminal `run.failed` event in the same transaction,
 * so SSE replay shows why the run ended instead of a silent status flip.
 */
export async function markOrphanedRuns(
  db: Db,
  maxAgeMinutes = 60,
  options: MarkOrphanedOptions = {},
): Promise<number> {
  if (typeof maxAgeMinutes !== 'number' || !Number.isFinite(maxAgeMinutes) || maxAgeMinutes < 0) {
    throw new Error(`markOrphanedRuns: maxAgeMinutes must be finite and >= 0, got ${String(maxAgeMinutes)}`);
  }
  const age = Math.max(maxAgeMinutes, MIN_ORPHAN_AGE_MINUTES);
  // Fixed enum literals, never caller input. (A JS array parameter is not
  // serialised the same way by pg and PGlite — see budget.ts.)
  const statusList = options.includePaused
    ? `'queued', 'running', 'paused'`
    : `'queued', 'running'`;

  return db.transaction(async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `UPDATE runs
          SET status = 'failed',
              error_type = 'orphaned',
              error_message = 'Server restarted while this run was in flight',
              finished_at = now()
        WHERE status IN (${statusList})
          AND ($2::text IS NULL OR owner_id IS NULL OR owner_id = $2)
          AND (started_at IS NULL
               OR COALESCE(heartbeat_at, started_at) < now() - ($1 || ' minutes')::interval)
        RETURNING id`,
      [String(age), options.ownerId ?? null],
    );
    for (const row of rows) {
      await appendEvent(tx, row.id, 'run.failed', {
        status: 'failed',
        errorType: 'orphaned',
        error: 'Server restarted while this run was in flight',
      });
    }
    return rows.length;
  });
}
