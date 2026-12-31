/**
 * Migration runner.
 *
 * Applies `server/migrations/NNN_name.sql` in numeric order, recording each
 * in `schema_migrations` with a SHA-256 checksum of its contents.
 *
 * Safety properties (each was a bug before):
 *   - The whole run happens in ONE transaction under a transaction-scoped
 *     advisory lock, so two instances booting together serialise instead of
 *     racing the same DDL / primary key. (Consequence: migrations must not
 *     use statements that cannot run in a transaction, e.g.
 *     CREATE INDEX CONCURRENTLY.)
 *   - Duplicate versions, an empty migrations directory, a renamed or
 *     edited already-applied migration (checksum drift), and a database
 *     that has applied versions this code does not know all fail loudly
 *     instead of silently reporting "up to date" on a wrong schema.
 *   - Legacy rows applied before checksums existed (checksum IS NULL) are
 *     verified by name and backfilled once, with a warning — trust on
 *     first use, because there is nothing older to compare against.
 *
 * On Render's free tier there is no shell and no one-off jobs, so this runs
 * at boot from `npm start` — applying migrations is idempotent and cheap.
 */
import crypto from 'crypto';
import fs from 'fs';
import { findDir } from './paths.js';
import path from 'path';
import type { Db } from './db.js';

export interface MigrationResult {
  applied: number[];
  skipped: number[];
  /** Total migrations recorded in the database after this run. */
  total: number;
}

export interface Migration {
  version: number;
  name: string;
  file: string;
  checksum: string;
}

/** Checksum of migration contents, line-ending normalised for stable hashes. */
export function migrationChecksum(sql: string): string {
  return crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf-8').digest('hex');
}

/**
 * Locate the migrations directory.
 *
 * `server/migrations` is where it lives in the repo; `migrations` covers a
 * container or bundle that copied it next to the compiled output. The
 * `001_init.sql` marker is required: falling back to any directory that
 * merely exists could run zero (or the wrong) migrations and boot
 * "healthy" with a missing schema.
 */
export function resolveMigrationsDir(): string {
  const found = findDir(['server/migrations', 'migrations'], '001_init.sql');
  if (!found) {
    throw new Error(
      'Could not find the migrations directory (no server/migrations/001_init.sql) — see the [paths] warning above.',
    );
  }
  return found;
}

export function loadMigrations(dir = resolveMigrationsDir()): Migration[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    throw new Error(`Cannot read migrations directory ${dir}: ${(err as Error).message}`);
  }

  const migrations = entries
    .filter((f) => f.endsWith('.sql'))
    .map((file) => {
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!match) {
        throw new Error(`Migration filename must look like 001_name.sql, got: ${file}`);
      }
      const version = Number(match[1]);
      if (!Number.isSafeInteger(version) || version < 1) {
        throw new Error(`Migration version must be a positive integer, got: ${file}`);
      }
      const fullPath = path.join(dir, file);
      if (!fs.statSync(fullPath).isFile()) {
        throw new Error(`Migration path is not a file: ${file}`);
      }
      const sql = fs.readFileSync(fullPath, 'utf-8');
      if (!sql.trim()) {
        throw new Error(`Migration file is empty: ${file}`);
      }
      return { version, name: match[2], file: fullPath, checksum: migrationChecksum(sql) };
    })
    .sort((a, b) => a.version - b.version);

  if (migrations.length === 0) {
    throw new Error(`No migrations found in ${dir} — refusing to report "up to date" on an unknown schema`);
  }
  const seen = new Map<number, string>();
  for (const migration of migrations) {
    const previous = seen.get(migration.version);
    if (previous) {
      throw new Error(
        `Duplicate migration version ${migration.version}: ${previous} and ${path.basename(migration.file)}`,
      );
    }
    seen.set(migration.version, path.basename(migration.file));
  }
  if (migrations[0].version !== 1) {
    throw new Error(
      `Migrations in ${dir} start at version ${migrations[0].version}, expected 001 — wrong directory?`,
    );
  }
  return migrations;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string | null;
}

export async function migrate(db: Db, dir?: string): Promise<MigrationResult> {
  const migrations = loadMigrations(dir);
  const byVersion = new Map(migrations.map((m) => [m.version, m]));

  return db.transaction(async (tx) => {
    // Migrations may legitimately wait for a concurrent boot and run longer
    // than the pool's 30s statement timeout.
    await tx.exec(`SET LOCAL statement_timeout = 0`);
    await tx.exec(`SET LOCAL lock_timeout = 0`);
    // Serialise concurrent boots. Transaction-scoped, so it is safe through
    // PgBouncer transaction pooling and released automatically on commit.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('schema_migrations'))`);

    await tx.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer PRIMARY KEY,
        name       text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now(),
        checksum   text
      );
    `);
    // Databases created by 001 before checksums existed.
    await tx.exec(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text`);

    const rows = await tx.query<AppliedRow>(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
    );
    const already = new Map(rows.map((r) => [Number(r.version), r]));

    // Drift checks before applying anything new.
    for (const row of rows) {
      const version = Number(row.version);
      const migration = byVersion.get(version);
      if (!migration) {
        throw new Error(
          `Database has migration ${version} (${row.name}) applied, but this code has no such ` +
            'migration file. Refusing to run against a schema newer than the code.',
        );
      }
      if (row.name !== migration.name) {
        throw new Error(
          `Migration ${version} drift: database recorded "${row.name}", file is "${migration.name}". ` +
            'Applied migrations must never be renamed; add a new migration instead.',
        );
      }
      if (row.checksum && row.checksum !== migration.checksum) {
        throw new Error(
          `Migration ${version} (${migration.name}) drift: file contents changed after it was applied. ` +
            'Applied migrations are immutable; add a new migration instead.',
        );
      }
      if (!row.checksum) {
        console.warn(
          `[migrate] migration ${version} (${migration.name}) predates checksums; recording its current checksum`,
        );
        await tx.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [
          migration.checksum,
          version,
        ]);
      }
    }

    const applied: number[] = [];
    const skipped: number[] = [];

    for (const migration of migrations) {
      if (already.has(migration.version)) {
        skipped.push(migration.version);
        continue;
      }
      const sql = fs.readFileSync(migration.file, 'utf-8');
      // Re-check: the file could have changed between load and apply.
      if (migrationChecksum(sql) !== migration.checksum) {
        throw new Error(`Migration ${migration.version} changed while migrating; aborting`);
      }
      // Nested transaction = savepoint on both drivers, so one bad
      // migration still aborts (and rolls back) the whole run.
      await tx.transaction(async (inner) => {
        await inner.exec(sql);
        await inner.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.name, migration.checksum],
        );
      });
      applied.push(migration.version);
      console.log(
        `[migrate] applied ${String(migration.version).padStart(3, '0')}_${migration.name}`,
      );
    }

    if (applied.length === 0) {
      console.log(`[migrate] up to date (${skipped.length} migration(s) already applied)`);
    }

    return { applied, skipped, total: skipped.length + applied.length };
  });
}
