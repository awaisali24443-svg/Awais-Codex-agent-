/**
 * CLI: apply migrations and exit.
 *
 *   npm run db:migrate                        (uses DATABASE_URL)
 *   npm run db:migrate -- --force-pglite      (ephemeral in-process DB; smoke test only)
 *   npm run db:migrate -- --orphan-runs=60    (also fail runs idle > 60 min)
 *
 * Deliberately does NOT load the full app config: a pure migration must not
 * be blocked by unrelated production validation (session secret, access
 * key, engine key, …). It reads DATABASE_URL and nothing else.
 *
 * It also does NOT mark orphaned runs as a side effect any more: running
 * `db:migrate` against a live database used to fail that server's
 * in-flight missions. Orphan recovery is opt-in via --orphan-runs.
 */
import path from 'path';
import { pathToFileURL } from 'url';
import { createDb, isPooledHost, markOrphanedRuns, parseDatabaseUrl } from './db.js';
import { migrate } from './migrate.js';

export interface MigrateCliOptions {
  forcePglite: boolean;
  /** Minutes of lease expiry before orphaning; null = do not orphan. */
  orphanRunsMinutes: number | null;
  help: boolean;
}

export function parseMigrateArgs(argv: string[]): MigrateCliOptions {
  const options: MigrateCliOptions = { forcePglite: false, orphanRunsMinutes: null, help: false };
  for (const arg of argv) {
    if (arg === '--force-pglite') {
      options.forcePglite = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--orphan-runs') {
      options.orphanRunsMinutes = 60;
    } else if (arg.startsWith('--orphan-runs=')) {
      const raw = arg.slice('--orphan-runs='.length);
      const minutes = Number(raw);
      if (!raw.trim() || !Number.isFinite(minutes) || minutes < 0) {
        throw new Error(`--orphan-runs expects minutes >= 0, got: ${arg}`);
      }
      options.orphanRunsMinutes = minutes;
    } else {
      throw new Error(`Unknown argument: ${arg} (try --help)`);
    }
  }
  return options;
}

const HELP = `Usage: npm run db:migrate [-- --force-pglite] [-- --orphan-runs[=MINUTES]]

Applies pending migrations from server/migrations and exits.
Reads DATABASE_URL only; full app config is not validated.

  --force-pglite      Migrate an ephemeral in-process PGlite database.
                      Without DATABASE_URL this is refused by default,
                      because "success" against a throwaway DB is a lie.
  --orphan-runs[=N]   Also fail in-flight runs whose lease expired more
                      than N minutes ago (default 60, minimum enforced
                      by markOrphanedRuns). Off by default: migrating a
                      live database must not kill its missions.
`;

/**
 * Describe the target for logs: hostname and port only. The previous regex
 * (`//[^@]*@`) leaked the tail of any password containing an unencoded `@`.
 */
export function describeDatabaseTarget(connectionString: string): string {
  const url = parseDatabaseUrl(connectionString);
  const pooled = isPooledHost(connectionString) ? ' (pooled)' : '';
  return `${url.hostname}${url.port ? `:${url.port}` : ''}${pooled}`;
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseMigrateArgs(argv);
  if (options.help) {
    console.log(HELP);
    return;
  }

  const databaseUrl = (process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl && !options.forcePglite) {
    throw new Error(
      'DATABASE_URL is empty. Refusing to migrate an ephemeral PGlite database and report success; ' +
        'set DATABASE_URL, or pass --force-pglite for a smoke test.',
    );
  }
  if (!databaseUrl) {
    console.warn('[migrate] --force-pglite: migrating an ephemeral in-process database (nothing persists)');
  } else {
    console.log(`[migrate] target host: ${describeDatabaseTarget(databaseUrl)}`);
  }

  const db = await createDb(databaseUrl);
  try {
    const result = await migrate(db);
    if (options.orphanRunsMinutes !== null) {
      const orphans = await markOrphanedRuns(db, options.orphanRunsMinutes);
      if (orphans > 0) {
        console.log(`[migrate] marked ${orphans} orphaned run(s) as failed`);
      }
    }
    console.log(
      `[migrate] done — ${result.applied.length} applied, ${result.skipped.length} already present, ${result.total} total`,
    );
  } finally {
    await db.close();
  }
}

// Run only when invoked directly, so tests can import the parsers.
const invokedAs = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invokedAs) {
  main().catch((err) => {
    console.error('[migrate] failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
