/**
 * Data-layer tests — run against real PostgreSQL (PGlite, in-process).
 *
 *   npm test
 *
 * No network, no credentials, no database server: PGlite is PostgreSQL compiled
 * to WASM, so the schema, the partial indexes, the advisory lock and the
 * jsonb columns all behave exactly as they will on Neon.
 */
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createDb,
  appendEvent,
  pruneRunEvents,
  pruneWaUpdates,
  markOrphanedRuns,
  heartbeatRun,
  resolvePgSsl,
  isNeonHost,
  isPooledHost,
  safeStringifyPayload,
  type Db,
} from './db.js';
import { migrate, loadMigrations, resolveMigrationsDir } from './migrate.js';
import { parseMigrateArgs, describeDatabaseTarget } from './migrate-cli.js';
import { loadConfig } from './config.js';

let db: Db;

async function makeRun(id: string, status = 'running', startedAt?: string): Promise<void> {
  await db.query(
    `INSERT INTO runs (id, kind, prompt, status, engine, started_at)
     VALUES ($1, 'chat', 'test prompt', $2, 'antigravity-preview-05-2026',
             COALESCE($3::timestamptz, now()))`,
    [id, status, startedAt ?? null],
  );
}

before(async () => {
  db = await createDb('');
  const result = await migrate(db);
  assert.deepEqual(result.applied, [1, 2], 'fresh database should apply migrations 001+002');
});

after(async () => {
  await db.close();
});

describe('migrations', () => {
  test('are idempotent', async () => {
    const again = await migrate(db);
    assert.deepEqual(again.applied, [], 'second run applies nothing');
    assert.deepEqual(again.skipped, [1, 2]);
    assert.equal(again.total, 2);
  });

  test('filenames follow NNN_name.sql and sort numerically', () => {
    const migrations = loadMigrations(resolveMigrationsDir());
    assert.ok(migrations.length >= 1);
    assert.equal(migrations[0].version, 1);
    for (let i = 1; i < migrations.length; i++) {
      assert.ok(migrations[i].version > migrations[i - 1].version, 'versions ascend');
    }
  });

  test('create every table the plan specifies', async () => {
    const expected = [
      'artifacts',
      'budgets',
      'conversations',
      'memories',
      'memory_profile',
      'messages',
      'run_events',
      'runs',
      'schema_migrations',
      'secrets',
      'settings',
      'wa_state',
      'wa_updates',
    ];
    const rows = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    assert.deepEqual(
      rows.map((r) => r.table_name),
      expected,
    );
  });
});

describe('run_events', () => {
  test('allocate a gap-free sequence starting at 1', async () => {
    await makeRun('run_seq');
    const seqs: number[] = [];
    for (const type of ['run.started', 'thought', 'run.completed']) {
      seqs.push(await db.transaction((tx) => appendEvent(tx, 'run_seq', type, { type })));
    }
    assert.deepEqual(seqs, [1, 2, 3]);

    const replay = await db.query<{ seq: number; type: string }>(
      'SELECT seq, type FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq',
      ['run_seq', 1],
    );
    assert.deepEqual(replay.map((r) => r.seq), [2, 3], '?after=1 replays only the tail');
  });

  test('reject duplicate sequence numbers for the same run', async () => {
    await assert.rejects(
      db.query(
        `INSERT INTO run_events (run_id, seq, type, payload) VALUES ('run_seq', 1, 'dup', '{}'::jsonb)`,
      ),
      /duplicate key|unique/i,
    );
  });

  test('cascade when a run is deleted', async () => {
    await db.exec(`DELETE FROM runs WHERE id = 'run_seq'`);
    const rows = await db.query('SELECT 1 FROM run_events WHERE run_id = $1', ['run_seq']);
    assert.equal(rows.length, 0);
  });

  test('prune only events older than the retention window', async () => {
    await makeRun('run_prune');
    await db.transaction((tx) => appendEvent(tx, 'run_prune', 'old', {}));
    await db.exec(`UPDATE run_events SET at = now() - interval '30 days' WHERE run_id = 'run_prune'`);
    await db.transaction((tx) => appendEvent(tx, 'run_prune', 'fresh', {}));

    const deleted = await pruneRunEvents(db, 14);
    assert.equal(deleted, 1, 'only the 30-day-old event is removed');

    const left = await db.query<{ type: string }>('SELECT type FROM run_events WHERE run_id = $1', [
      'run_prune',
    ]);
    assert.deepEqual(left.map((r) => r.type), ['fresh']);
  });
});

describe('quota guards', () => {
  // These tests share one database, and the "single active run" index is global,
  // so each case starts from a clean slate.
  async function completeAllRuns(): Promise<void> {
    await db.exec(`UPDATE runs SET status = 'completed' WHERE status IN ('queued','running','paused')`);
  }

  test('at most one run may be active at a time', async () => {
    await completeAllRuns();
    await makeRun('run_active_1');

    await assert.rejects(
      makeRun('run_active_2'),
      /duplicate key|unique/i,
      'a second concurrent run must be refused by the database',
    );

    await db.exec(`UPDATE runs SET status = 'completed' WHERE id = 'run_active_1'`);
    await makeRun('run_active_2');
    const rows = await db.query<{ status: string }>(`SELECT status FROM runs WHERE id = 'run_active_2'`);
    assert.equal(rows[0].status, 'running', 'once the first finishes, a new run is allowed');
  });

  test('mark stale in-flight runs as orphaned', async () => {
    await completeAllRuns();
    await makeRun('run_stale', 'running', new Date(Date.now() - 90 * 60_000).toISOString());

    const recovered = await markOrphanedRuns(db, 60);
    assert.equal(recovered, 1, 'exactly the stale run is recovered');

    const rows = await db.query<{ status: string; error_type: string }>(
      `SELECT status, error_type FROM runs WHERE id = 'run_stale'`,
    );
    assert.equal(rows[0].status, 'failed');
    assert.equal(rows[0].error_type, 'orphaned');
  });

  test('leaves fresh in-flight runs alone', async () => {
    await completeAllRuns();
    await makeRun('run_fresh', 'running', new Date().toISOString());

    const recovered = await markOrphanedRuns(db, 60);
    assert.equal(recovered, 0);

    const rows = await db.query<{ status: string }>(`SELECT status FROM runs WHERE id = 'run_fresh'`);
    assert.equal(rows[0].status, 'running');
    await completeAllRuns();
  });
});

describe('whatsapp idempotency', () => {
  test('a repeated wamid cannot create a second task', async () => {
    await db.query(`INSERT INTO wa_updates (wamid, kind) VALUES ('wamid_ABC', 'text')`);
    await assert.rejects(
      db.query(`INSERT INTO wa_updates (wamid, kind) VALUES ('wamid_ABC', 'text')`),
      /duplicate key|unique/i,
      'replaying an offset must never execute the same message twice',
    );
  });

  test('poll cursor is a true 64-bit value', async () => {
    const big = 9_007_199_254_740_993n; // > Number.MAX_SAFE_INTEGER
    await db.query(`INSERT INTO wa_state (agent_id, poll_offset) VALUES ('agent_1', $1)`, [
      big.toString(),
    ]);
    const rows = await db.query<{ poll_offset: string }>(
      `SELECT poll_offset::text FROM wa_state WHERE agent_id = 'agent_1'`,
    );
    assert.equal(rows[0].poll_offset, big.toString(), 'cursor survives as an exact integer');
  });
});

describe('memory constraints (ported from v1 behaviour)', () => {
  test('duplicate content is rejected even with different ids', async () => {
    await db.query(
      `INSERT INTO memories (id, category, content) VALUES ('mem_a', 'preference', 'User prefers React')`,
    );
    await assert.rejects(
      db.query(
        `INSERT INTO memories (id, category, content) VALUES ('mem_b', 'fact', 'user prefers react')`,
      ),
      /duplicate key|unique/i,
      'case-insensitive content dedup is enforced in the database, not in code',
    );
  });

  test('invalid category is rejected by the check constraint', async () => {
    await assert.rejects(
      db.query(`INSERT INTO memories (id, category, content) VALUES ('mem_c', 'nonsense', 'x')`),
      /check constraint|violates/i,
    );
  });
});

describe('config validation', () => {
  test('production requires DATABASE_URL and secrets', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv),
      /DATABASE_URL is required|SESSION_SECRET|MASTER_KEY/,
    );
  });

  /** The minimum a production deployment needs to boot. */
  const productionEnv = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/db?sslmode=require',
    SESSION_SECRET: 'a'.repeat(40),
    MASTER_KEY: 'b'.repeat(64),
    ACCESS_KEY: 'an-access-key-long-enough-to-pass',
    GEMINI_API_KEY: 'test-key',
    PORT: '10000',
  };

  test('a valid production environment passes', () => {
    const config = loadConfig({ ...productionEnv } as NodeJS.ProcessEnv);
    assert.equal(config.port, 10000);
    assert.equal(config.dailyRunBudget, 100);
    assert.equal(config.pollerEnabled, false);
  });

  test('the real agent is the default engine', () => {
    // Not scripted: a deployment that silently ran the demo engine would look
    // like the agent working while nothing real ever ran.
    assert.equal(loadConfig({ ...productionEnv } as NodeJS.ProcessEnv).engineName, 'antigravity');
  });

  test('production boots the real engine without an env key (Settings can supply it)', () => {
    // Boot must not hard-fail: the designed flow stores the key via the
    // Settings UI, which is unreachable if the process refuses to start.
    const { GEMINI_API_KEY: _omitted, ...withoutKey } = productionEnv;
    const config = loadConfig({ ...withoutKey } as NodeJS.ProcessEnv);
    assert.equal(config.engineName, 'antigravity');
    assert.equal(config.geminiApiKey, '');
  });

  test('but the scripted engine is allowed without a key', () => {
    const { GEMINI_API_KEY: _omitted, ...withoutKey } = productionEnv;
    const config = loadConfig({ ...withoutKey, ENGINE: 'scripted' } as NodeJS.ProcessEnv);
    assert.equal(config.engineName, 'scripted');
  });

  test('an unknown engine name is rejected rather than ignored', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, ENGINE: 'gpt5' } as NodeJS.ProcessEnv),
      /ENGINE must be/,
    );
  });

  test('the agent id is configurable, because it is date-stamped', () => {
    const config = loadConfig({
      ...productionEnv,
      ANTIGRAVITY_AGENT: 'antigravity-preview-12-2026',
    } as NodeJS.ProcessEnv);
    assert.equal(config.antigravityAgent, 'antigravity-preview-12-2026');
    assert.match(loadConfig({ ...productionEnv } as NodeJS.ProcessEnv).antigravityAgent, /^antigravity-preview-\d{2}-\d{4}$/);
  });

  test('refuses a weak access key in production', () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://u:p@host/db',
          SESSION_SECRET: 'a'.repeat(40),
          MASTER_KEY: 'b'.repeat(64),
          ACCESS_KEY: 'short',
        } as NodeJS.ProcessEnv),
      /ACCESS_KEY must be at least 12 characters/,
    );
  });

  test('open mode needs no key at all', () => {
    const { ACCESS_KEY: _omitted, ...rest } = productionEnv;
    const config = loadConfig({ ...rest, AUTH_MODE: 'open' } as NodeJS.ProcessEnv);
    assert.equal(config.authMode, 'open');
    assert.equal(config.accessKey, '');
  });

  test('key mode is the default', () => {
    assert.equal(loadConfig({ ...productionEnv } as NodeJS.ProcessEnv).authMode, 'key');
  });

  /**
   * The local papercut this covers: with key mode and no key, `checkAccessKey`
   * matches nothing, so `npm run dev` served a sign-in screen that could not be
   * passed — every route 401, including the form that issues the session.
   */
  test('a local run with no key opens rather than locking you out', () => {
    const config = loadConfig({ NODE_ENV: 'development' } as NodeJS.ProcessEnv);
    assert.equal(config.authMode, 'open');
    assert.equal(config.accessKey, '');
  });

  test('but asking for key mode explicitly without a key is an error', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'development', AUTH_MODE: 'key' } as NodeJS.ProcessEnv),
      /ACCESS_KEY/,
    );
  });

  test('a local run with a key keeps key mode', () => {
    const config = loadConfig({ NODE_ENV: 'development', ACCESS_KEY: 'local-dev-key' } as NodeJS.ProcessEnv);
    assert.equal(config.authMode, 'key');
    assert.equal(config.accessKey, 'local-dev-key');
  });

  test('an unknown AUTH_MODE is rejected rather than silently guessed', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, AUTH_MODE: 'yolo' } as NodeJS.ProcessEnv),
      /AUTH_MODE must be "key" or "open"/,
    );
  });

  test('refuses a poller with no token (the "silent spin" trap)', () => {
    assert.throws(
      () => loadConfig({ POLLER_ENABLED: 'true' } as NodeJS.ProcessEnv),
      /WHATSAPP_TOKEN is empty/,
    );
  });

  test('rejects a malformed MASTER_KEY', () => {
    assert.throws(
      () => loadConfig({ MASTER_KEY: 'not-hex' } as NodeJS.ProcessEnv),
      /64 hex characters/,
    );
  });
});

describe('transaction semantics (PGlite parity with pg)', () => {
  test('nested transaction is a savepoint: inner rollback keeps outer work', async () => {
    await db.transaction(async (tx) => {
      await tx.query(`INSERT INTO settings (key, value) VALUES ('tx_outer', '1'::jsonb)`);
      await assert.rejects(
        tx.transaction(async (inner) => {
          await inner.query(`INSERT INTO settings (key, value) VALUES ('tx_inner', '2'::jsonb)`);
          throw new Error('inner boom');
        }),
        /inner boom/,
      );
    });
    const rows = await db.query<{ key: string }>(
      `SELECT key FROM settings WHERE key IN ('tx_outer', 'tx_inner') ORDER BY key`,
    );
    assert.deepEqual(rows.map((r) => r.key), ['tx_outer']);
  });

  test('a plain query from another caller cannot interleave inside an open transaction', async () => {
    const order: string[] = [];
    const txDone = db.transaction(async (tx) => {
      await tx.query(`INSERT INTO settings (key, value) VALUES ('tx_iso', '1'::jsonb)`);
      await new Promise((r) => setTimeout(r, 50));
      order.push('tx-committing');
    });
    // Issued while the transaction is open: must queue behind it, not read
    // the uncommitted row (or be rolled back with the transaction).
    const seen = db
      .query<{ key: string }>(`SELECT key FROM settings WHERE key = 'tx_iso'`)
      .then((rows) => {
        order.push('outer-query');
        return rows;
      });
    await txDone;
    const rows = await seen;
    assert.deepEqual(order, ['tx-committing', 'outer-query']);
    assert.equal(rows.length, 1, 'outer query runs after commit and sees the row');
  });

  test('appendEvent survives circular and BigInt payloads', async () => {
    await db.exec(`UPDATE runs SET status = 'completed' WHERE status IN ('queued','running','paused')`);
    await makeRun('run_circular', 'completed');
    const payload: Record<string, unknown> = { big: 10n };
    payload.self = payload;
    const seq = await db.transaction((tx) => appendEvent(tx, 'run_circular', 'tool', payload));
    assert.equal(seq, 1);
    const rows = await db.query<{ payload: { self: string; big: string } }>(
      `SELECT payload FROM run_events WHERE run_id = 'run_circular'`,
    );
    assert.equal(rows[0].payload.self, '[Circular]');
    assert.equal(rows[0].payload.big, '10');
    assert.equal(safeStringifyPayload(undefined), '{}');
  });
});

describe('orphan recovery lease', () => {
  async function completeAllRuns(): Promise<void> {
    await db.exec(`UPDATE runs SET status = 'completed' WHERE status IN ('queued','running','paused')`);
  }

  test('maxAgeMinutes=0 no longer kills a fresh live run (rolling deploy)', async () => {
    await completeAllRuns();
    await makeRun('run_live', 'running', new Date().toISOString());
    assert.equal(await markOrphanedRuns(db, 0), 0);
    const rows = await db.query<{ status: string }>(`SELECT status FROM runs WHERE id = 'run_live'`);
    assert.equal(rows[0].status, 'running');
    await completeAllRuns();
  });

  test('paused runs are not orphaned unless explicitly included', async () => {
    await completeAllRuns();
    await makeRun('run_paused', 'paused', new Date(Date.now() - 90 * 60_000).toISOString());
    assert.equal(await markOrphanedRuns(db, 60), 0);
    assert.equal(await markOrphanedRuns(db, 60, { includePaused: true }), 1);
  });

  test('heartbeat ownership: a fresh heartbeat cannot be stolen or orphaned', async () => {
    await completeAllRuns();
    await makeRun('run_owned', 'running', new Date(Date.now() - 90 * 60_000).toISOString());
    assert.equal(await heartbeatRun(db, 'run_owned', 'instance-a'), true);
    assert.equal(await heartbeatRun(db, 'run_owned', 'instance-b'), false, 'fresh lease is owned');
    assert.equal(await markOrphanedRuns(db, 60), 0, 'heartbeat, not started_at, decides');
    await completeAllRuns();
  });

  test('orphaning appends a terminal event for replay', async () => {
    await completeAllRuns();
    await makeRun('run_orphan_event', 'running', new Date(Date.now() - 90 * 60_000).toISOString());
    assert.equal(await markOrphanedRuns(db, 60), 1);
    const rows = await db.query<{ type: string }>(
      `SELECT type FROM run_events WHERE run_id = 'run_orphan_event'`,
    );
    assert.deepEqual(rows.map((r) => r.type), ['run.failed']);
  });
});

describe('retention guards', () => {
  test('negative retention is rejected instead of deleting everything', async () => {
    await assert.rejects(pruneRunEvents(db, -1), /keepDays/);
    await assert.rejects(pruneRunEvents(db, Number.NaN), /keepDays/);
    await assert.rejects(pruneWaUpdates(db, -30), /keepDays/);
  });

  test('pruneWaUpdates only removes processed rows past the window', async () => {
    await db.query(
      `INSERT INTO wa_updates (wamid, kind, processed_at) VALUES ('wamid_old_done', 'text', now() - interval '40 days')`,
    );
    await db.query(
      `INSERT INTO wa_updates (wamid, kind, received_at) VALUES ('wamid_old_pending', 'text', now() - interval '40 days')`,
    );
    assert.equal(await pruneWaUpdates(db, 30), 1);
    const rows = await db.query<{ wamid: string }>(
      `SELECT wamid FROM wa_updates WHERE wamid IN ('wamid_old_done', 'wamid_old_pending')`,
    );
    assert.deepEqual(rows.map((r) => r.wamid), ['wamid_old_pending'], 'unprocessed work is never pruned');
  });
});

describe('002 schema hardening', () => {
  test('long memory content fits the hash dedup index and still dedupes', async () => {
    const long = 'x'.repeat(5000); // far past the old btree index row limit
    await db.query(`INSERT INTO memories (id, category, content) VALUES ('mem_long', 'fact', $1)`, [long]);
    await assert.rejects(
      db.query(`INSERT INTO memories (id, category, content) VALUES ('mem_long2', 'fact', $1)`, [long]),
      /duplicate key|unique/i,
    );
  });

  test('empty key, empty content, non-array tags and negative counters are rejected', async () => {
    await assert.rejects(
      db.query(`INSERT INTO memories (id, category, key, content) VALUES ('mem_k', 'fact', '', 'y')`),
      /check constraint|violates/i,
    );
    await assert.rejects(
      db.query(`INSERT INTO memories (id, category, content, tags) VALUES ('mem_t', 'fact', 'z', '{}'::jsonb)`),
      /check constraint|violates/i,
    );
    await assert.rejects(
      db.query(
        `INSERT INTO runs (id, kind, prompt, status, engine, tokens_in)
         VALUES ('run_neg', 'chat', 'p', 'completed', 'e', -5)`,
      ),
      /check constraint|violates/i,
    );
  });

  test('duplicate artifact (run_id, path) is rejected so ON CONFLICT can work', async () => {
    await makeRun('run_art', 'completed');
    await db.query(
      `INSERT INTO artifacts (id, run_id, name, path) VALUES ('art_1', 'run_art', 'app.apk', 'build/app.apk')`,
    );
    await assert.rejects(
      db.query(
        `INSERT INTO artifacts (id, run_id, name, path) VALUES ('art_2', 'run_art', 'app.apk', 'build/app.apk')`,
      ),
      /duplicate key|unique/i,
    );
  });

  test('conversations.updated_at is maintained by trigger on new messages', async () => {
    await db.query(
      `INSERT INTO conversations (id, title, created_at, updated_at)
       VALUES ('conv_touch', 't', now() - interval '2 days', now() - interval '2 days')`,
    );
    await db.query(
      `INSERT INTO messages (id, conversation_id, role, content) VALUES ('msg_touch', 'conv_touch', 'user', 'hi')`,
    );
    const rows = await db.query<{ fresh: boolean }>(
      `SELECT updated_at > now() - interval '1 minute' AS fresh FROM conversations WHERE id = 'conv_touch'`,
    );
    assert.equal(rows[0].fresh, true);
  });
});

describe('migration runner safety', () => {
  test('concurrent migrate() serialises; drift and future versions fail loudly', async () => {
    const fresh = await createDb('');
    try {
      const [a, b] = await Promise.all([migrate(fresh), migrate(fresh)]);
      assert.deepEqual([a.applied.length, b.applied.length].sort(), [0, 2]);

      const [{ checksum }] = await fresh.query<{ checksum: string }>(
        'SELECT checksum FROM schema_migrations WHERE version = 1',
      );
      await fresh.query(`UPDATE schema_migrations SET checksum = 'bogus' WHERE version = 1`);
      await assert.rejects(migrate(fresh), /drift/);
      await fresh.query('UPDATE schema_migrations SET checksum = $1 WHERE version = 1', [checksum]);

      await fresh.query(
        `INSERT INTO schema_migrations (version, name, checksum) VALUES (99, 'future', 'x')`,
      );
      await assert.rejects(migrate(fresh), /newer than the code/);
    } finally {
      await fresh.close();
    }
  });

  test('duplicate versions and empty directories are rejected', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'));
    try {
      assert.throws(() => loadMigrations(dir), /No migrations/);
      fs.writeFileSync(path.join(dir, '001_a.sql'), 'SELECT 1;');
      fs.writeFileSync(path.join(dir, '001_b.sql'), 'SELECT 2;');
      assert.throws(() => loadMigrations(dir), /Duplicate migration version 1/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('connection string parsing', () => {
  test('neon/pooler detection uses the hostname, not the password', () => {
    const sneaky = 'postgresql://u:neon.tech-pooler.@db.example.com/app?sslmode=disable';
    assert.equal(isNeonHost(sneaky), false);
    assert.equal(isPooledHost(sneaky), false);
    assert.equal(isNeonHost('postgresql://u:p@ep-x.aws.neon.tech/db'), true);
    assert.equal(isPooledHost('postgresql://u:p@ep-x-pooler.aws.neon.tech/db'), true);
  });

  test('TLS certificates are verified; sslmode is honoured, not downgraded', () => {
    assert.deepEqual(
      resolvePgSsl('postgresql://u:p@ep-x.aws.neon.tech/db?sslmode=require', {}),
      { rejectUnauthorized: true },
    );
    assert.deepEqual(
      resolvePgSsl('postgresql://u:p@db.example.com/db?sslmode=verify-full', {}),
      { rejectUnauthorized: true },
    );
    assert.equal(resolvePgSsl('postgresql://u:p@db.example.com/db?sslmode=disable', {}), undefined);
    assert.equal(resolvePgSsl('postgresql://u:p@db.example.com/db', {}), undefined);
    assert.deepEqual(
      resolvePgSsl('postgresql://u:p@db.example.com/db?sslmode=require', {
        DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
      }),
      { rejectUnauthorized: false },
      'only the explicit env opt-out disables verification',
    );
  });

  test('migrate-cli target description never leaks the password', () => {
    const described = describeDatabaseTarget(
      'postgresql://user:p@ss@word@ep-x-pooler.aws.neon.tech:5432/db',
    );
    assert.equal(described, 'ep-x-pooler.aws.neon.tech:5432 (pooled)');
    assert.ok(!described.includes('ss'));
  });

  test('migrate-cli does not orphan by default and rejects unknown args', () => {
    assert.deepEqual(parseMigrateArgs([]), {
      forcePglite: false,
      orphanRunsMinutes: null,
      help: false,
    });
    assert.equal(parseMigrateArgs(['--orphan-runs=30']).orphanRunsMinutes, 30);
    assert.throws(() => parseMigrateArgs(['--orphan-runs=-1']), /orphan-runs/);
    assert.throws(() => parseMigrateArgs(['--nope']), /Unknown argument/);
  });
});
