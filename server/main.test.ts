/**
 * Boot orphan-recovery tests (bug C3): a second instance must not fail the
 * live instance's in-flight run; once the owner is gone, stale runs are
 * recovered and young/completed runs are left alone.
 */
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { createInstanceLease, recoverOrphanedRuns, type InstanceLease } from './main.js';

let db: Db;
const leases: InstanceLease[] = [];

before(async () => {
  db = await createDb('');
  await migrate(db);
});

after(async () => {
  for (const lease of leases) await lease.stop().catch(() => undefined);
  await db.close();
});

async function insertRun(id: string, status: string, ageMinutes: number): Promise<void> {
  await db.query(
    `INSERT INTO runs (id, kind, prompt, status, engine, started_at)
     VALUES ($1, 'chat', 'test', $2, 'scripted', now() - ($3 || ' minutes')::interval)`,
    [id, status, String(ageMinutes)],
  );
}

async function runStatus(id: string): Promise<string> {
  const rows = await db.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [id]);
  return rows[0].status;
}

describe('instance lease orphan recovery', () => {
  test('a live peer protects its run; a dead peer\'s stale run is recovered', async () => {
    // Single-active index: only one in-flight run at a time, like production.
    await insertRun('run-old', 'running', 30);

    const owner = await createInstanceLease(db, 'owner-instance', 60_000);
    const newcomer = await createInstanceLease(db, 'newcomer-instance', 60_000);
    leases.push(owner, newcomer);

    const whileAlive = await recoverOrphanedRuns(db, newcomer, 0);
    assert.equal(whileAlive.orphaned, 0);
    assert.equal(whileAlive.skipped, 'other-instance-alive');
    assert.equal(await runStatus('run-old'), 'running');

    // Owner shuts down cleanly (row removed): the run is now ownerless.
    await owner.stop();
    const afterDeath = await recoverOrphanedRuns(db, newcomer, 0);
    assert.equal(afterDeath.orphaned, 1);
    assert.equal(await runStatus('run-old'), 'failed');
  });

  test('young runs and own active runs are never orphaned', async () => {
    await insertRun('run-young', 'running', 0);
    const lease = await createInstanceLease(db, 'solo-instance', 60_000);
    leases.push(lease);

    const young = await recoverOrphanedRuns(db, lease, 0);
    assert.equal(young.orphaned, 0, 'grace window protects a just-started run');
    assert.equal(await runStatus('run-young'), 'running');

    const own = await recoverOrphanedRuns(db, lease, 1);
    assert.equal(own.skipped, 'own-run-active');
    assert.equal(await runStatus('run-young'), 'running');

    await db.query(`UPDATE runs SET status = 'completed', finished_at = now() WHERE id = 'run-young'`);
  });

  test('completed/paused runs are untouched by the no-lease fallback', async () => {
    await insertRun('run-done', 'completed', 500);
    await insertRun('run-paused', 'paused', 120);

    const pausedFallback = await recoverOrphanedRuns(db, null, 0);
    assert.equal(pausedFallback.orphaned, 0, 'paused is waiting on purpose');
    assert.equal(await runStatus('run-paused'), 'paused');
    assert.equal(await runStatus('run-done'), 'completed');

    await db.query(`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = 'run-paused'`);
    await insertRun('run-stale', 'running', 120);
    const fallback = await recoverOrphanedRuns(db, null, 0);
    assert.equal(fallback.orphaned, 1, 'only the >60m running run');
    assert.equal(await runStatus('run-stale'), 'failed');
  });
});
