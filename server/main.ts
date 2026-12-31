/**
 * Server entry point.
 *
 * Boot order matters: validate config, connect to Postgres, apply migrations,
 * prune, recover orphans, then listen. On Render's free tier there is no shell
 * and no one-off jobs, so schema setup must happen here on every boot.
 *
 * Orphan recovery is lease-based (bug C3): every instance heartbeats into
 * `server_instances`, and a boot/sweep only fails in-flight runs when no
 * *other* instance has a fresh heartbeat. The old behaviour — fail every
 * active run at boot, age window zero — meant a rolling deploy or a second
 * instance killed the live instance's mission and freed the single-active
 * slot for a duplicate, double-spending run.
 */
import crypto from 'crypto';

import { loadConfig, type AppConfig } from './config.js';
import { createDb, markOrphanedRuns, pruneRunEvents, type Db } from './db.js';
import { pruneArtifacts } from './artifacts.js';
import { createStores, type SecretsStore } from './settings.js';
import { migrate } from './migrate.js';
import { createApp } from './app.js';
import { EventBus } from './events.js';
import { RunExecutor } from './executor.js';
import { ScriptedEngine } from './engine/scripted.js';
import { AntigravityEngine } from './engine/antigravity.js';
import type { Engine } from './engine/types.js';
import { acceptRun } from './accept.js';
import { WhatsAppService } from './whatsapp/lifecycle.js';
import type { Server } from 'node:http';

/** How often an instance proves it is alive. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A heartbeat older than this means the instance is presumed dead. */
export const HEARTBEAT_STALE_SECONDS = 90;
/**
 * Requested orphan grace; markOrphanedRuns raises it to its own minimum
 * lease age (MIN_ORPHAN_AGE_MINUTES in db.ts), so young runs — including
 * the accept race where a row exists before the executor registers it —
 * are never orphaned. The periodic sweep picks a run up once it is older
 * and still ownerless.
 */
export const ORPHAN_GRACE_MINUTES = 2;

export interface InstanceLease {
  readonly instanceId: string;
  /** True when another instance has a fresh heartbeat (i.e. owns any run). */
  otherInstanceAlive(): Promise<boolean>;
  /** Stop heartbeating and remove our row so a successor need not wait. */
  stop(): Promise<void>;
}

/**
 * Register this process in `server_instances` and heartbeat until stopped.
 * The table is created here rather than in a migration so the lease works
 * even against a database migrated by an older build.
 */
export async function createInstanceLease(
  db: Db,
  instanceId: string = crypto.randomUUID(),
  heartbeatMs: number = HEARTBEAT_INTERVAL_MS,
): Promise<InstanceLease> {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS server_instances (
       id text PRIMARY KEY,
       heartbeat_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const beat = async (): Promise<void> => {
    await db.query(
      `INSERT INTO server_instances (id, heartbeat_at) VALUES ($1, now())
       ON CONFLICT (id) DO UPDATE SET heartbeat_at = now()`,
      [instanceId],
    );
  };
  await beat();
  // Hygiene: rows from long-dead instances are noise.
  await db
    .query(`DELETE FROM server_instances WHERE heartbeat_at < now() - interval '1 day'`)
    .catch(() => undefined);

  const timer = setInterval(() => {
    beat().catch((err: unknown) => {
      console.warn('[lease] heartbeat failed:', (err as Error).message);
    });
  }, heartbeatMs);
  timer.unref?.();

  let stopped = false;
  return {
    instanceId,
    async otherInstanceAlive(): Promise<boolean> {
      const rows = await db.query<{ id: string }>(
        `SELECT id FROM server_instances
          WHERE id <> $1
            AND heartbeat_at > now() - ($2 || ' seconds')::interval
          LIMIT 1`,
        [instanceId, String(HEARTBEAT_STALE_SECONDS)],
      );
      return rows.length > 0;
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await db.query('DELETE FROM server_instances WHERE id = $1', [instanceId]);
    },
  };
}

export interface OrphanRecovery {
  orphaned: number;
  /** Why nothing was recovered, when a live owner may exist. */
  skipped?: 'own-run-active' | 'other-instance-alive';
}

/**
 * Fail in-flight runs that no live instance owns.
 *
 * Safe to call at boot and periodically: it does nothing while this process
 * is executing a run (the single-active index means that run is the only
 * active one), nothing while another instance heartbeats, and never touches
 * runs younger than the grace window. Without a lease (heartbeat table
 * unavailable) it falls back to the conservative age-only recovery.
 */
export async function recoverOrphanedRuns(
  db: Db,
  lease: InstanceLease | null,
  ownActiveRuns: number,
): Promise<OrphanRecovery> {
  if (ownActiveRuns > 0) return { orphaned: 0, skipped: 'own-run-active' };
  if (!lease) {
    return { orphaned: await markOrphanedRuns(db, 60) };
  }
  if (await lease.otherInstanceAlive()) {
    return { orphaned: 0, skipped: 'other-instance-alive' };
  }
  // No live owner exists, so paused runs are ownerless too and would block
  // the single-active slot forever if left. markOrphanedRuns applies its
  // own minimum lease age (db.ts) and appends the terminal event.
  const orphaned = await markOrphanedRuns(db, ORPHAN_GRACE_MINUTES, {
    includePaused: true,
  });
  return { orphaned };
}

/**
 * Pick the engine.
 *
 * There is no silent fallback in either direction: the operator always knows
 * which one is running, because the difference between them is the difference
 * between a real agent and a convincing demo.
 */
function createEngine(config: AppConfig, secrets: SecretsStore): Engine {
  if (config.engineName === 'scripted') {
    console.warn('[boot] ENGINE=scripted — missions will not reach the real agent');
    return new ScriptedEngine();
  }

  console.log(`[boot] agent: ${config.antigravityAgent}`);
  if (config.antigravityMaxTokens > 0) {
    console.log(`[boot] token ceiling per interaction: ${config.antigravityMaxTokens}`);
  }
  return new AntigravityEngine({
    // Deferred on purpose: both values are resolved per request, so a key
    // stored in Settings or a newer agent id takes effect without a restart.
    apiKey: () => secrets.get('gemini_api_key'),
    agent: () => config.antigravityAgent,
    apiBase: config.antigravityApiBase || undefined,
    maxTotalTokens: config.antigravityMaxTokens || undefined,
  });
}

async function boot(): Promise<void> {
  const startedAt = Date.now();

  // Everything shutdown needs, filled in as boot progresses. Signal handlers
  // are registered before any of it exists (bug M12): a SIGTERM during a slow
  // migration must still shut down cleanly instead of being ignored until
  // listen, and a second signal must force the exit.
  let db: Db | null = null;
  let server: Server | null = null;
  let whatsapp: WhatsAppService | null = null;
  let executor: RunExecutor | null = null;
  let lease: InstanceLease | null = null;
  const timers: NodeJS.Timeout[] = [];
  let shuttingDown = false;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) {
      console.warn(`[shutdown] second ${signal} — exiting now`);
      process.exit(1);
    }
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received — draining`);
    // Bounded: if any step wedges, force the exit rather than hang until the
    // platform's kill timer. Unref'd so a clean drain exits on its own.
    setTimeout(() => {
      console.error('[shutdown] drain timed out — forcing exit');
      process.exit(1);
    }, 15_000).unref?.();

    let failed = false;
    const step = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
      try {
        await fn();
      } catch (err) {
        failed = true;
        console.error(`[shutdown] ${name} failed:`, (err as Error).message);
      }
    };

    for (const timer of timers) clearInterval(timer);

    // Stop accepting first; existing connections drain below.
    let serverClosed: Promise<void> | null = null;
    if (server) {
      const srv = server;
      serverClosed = new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // Stop the long poll: it holds a request open for up to 25 seconds, and a
    // message arriving during shutdown belongs to the next boot's reconcile
    // rather than to a half-dead process.
    if (whatsapp) await step('whatsapp shutdown', () => whatsapp!.shutdown());

    // Abort runs before closing the pool. Each cancellation writes a terminal
    // event, which also lets its SSE stream end on its own — otherwise those
    // connections would hold the server open until Render's kill timer fires,
    // and the last thing a mission produced would be lost.
    if (executor) await step('executor shutdown', () => executor!.shutdown());

    if (server && serverClosed) {
      // Give terminal frames a moment to leave the socket, then stop waiting
      // on anything still connected (EventSource clients reconnect alone),
      // and actually await the close instead of assuming it.
      await new Promise((resolve) => setTimeout(resolve, 250));
      server.closeAllConnections?.();
      await step('http server close', async () => {
        await Promise.race([
          serverClosed!,
          new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
        ]);
        console.log('[shutdown] http server closed');
      });
    }

    // Remove our heartbeat so the successor can recover orphans immediately
    // instead of waiting out the stale window.
    if (lease) await step('lease release', () => lease!.stop());
    if (db) {
      await step('database close', async () => {
        await db!.close();
        console.log('[shutdown] database pool closed');
      });
    }
    process.exit(failed ? 1 : exitCode);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    // Continuing in unknown state after an unhandled rejection is how state
    // silently corrupts; drain and exit non-zero so the platform restarts us.
    console.error('[fatal] unhandled rejection:', reason);
    void shutdown('unhandledRejection', 1);
  });

  const config: AppConfig = loadConfig();

  console.log('[boot] Awais Codex v2');
  // Only the public case deserves a banner. A development box with no access
  // key is open too, but nobody deployed it to the internet by accident, and
  // config.ts has already said so once.
  if (config.authMode === 'open' && config.isProduction) {
    console.warn('[boot] **********************************************************');
    console.warn('[boot] AUTH_MODE=open — this deployment is PUBLIC.');
    console.warn('[boot] Anyone with the URL can run missions on your quota.');
    console.warn('[boot] **********************************************************');
  }
  // Budget is logged after settings load below: the env value is not the
  // effective one once database overrides apply (bug L6).
  console.log(`[boot] env=${config.nodeEnv} port=${config.port}`);

  db = await createDb(config.databaseUrl);
  console.log(`[boot] database: ${db.dialect === 'pg' ? 'Postgres' : 'PGlite (dev/test)'}`);

  const migration = await migrate(db);
  console.log(`[boot] migrations: ${migration.applied.length} applied, ${migration.skipped.length} present`);

  const prune = async (): Promise<void> => {
    const pruned = await pruneRunEvents(db!, config.eventRetentionDays);
    if (pruned > 0) console.log(`[prune] pruned ${pruned} run event(s) older than ${config.eventRetentionDays}d`);
    // Artifact files live on the ephemeral disk, so this is hygiene rather
    // than storage management — but a disk that fills up takes the service
    // with it.
    const prunedArtifacts = await pruneArtifacts(db!, config.artifactRetentionDays);
    if (prunedArtifacts > 0) {
      console.log(`[prune] pruned ${prunedArtifacts} artifact(s) older than ${config.artifactRetentionDays}d`);
    }
  };
  await prune();

  // Lease first, then orphan recovery: if another instance is heartbeating,
  // its in-flight run is alive and must not be failed from under it.
  try {
    lease = await createInstanceLease(db);
  } catch (err) {
    console.warn(
      '[boot] instance lease unavailable, falling back to age-only orphan recovery:',
      (err as Error).message,
    );
  }
  const recovery = await recoverOrphanedRuns(db, lease, 0);
  if (recovery.orphaned > 0) console.log(`[boot] recovered ${recovery.orphaned} orphaned run(s)`);
  if (recovery.skipped === 'other-instance-alive') {
    console.log('[boot] another instance is alive — leaving its in-flight runs alone');
  }

  // ---- settings & secrets ------------------------------------------------
  // Loaded after migrations (the tables must exist) and before anything reads
  // a credential or a limit, so `config` is fully overridden by the time the
  // app, the executor and the poller see it.
  const { settings, secrets } = createStores(db, config);
  const settingsLoaded = await settings.load();
  if (settingsLoaded.applied > 0) {
    console.log(`[boot] settings: ${settingsLoaded.applied} override(s) applied from the database`);
  }
  if (settingsLoaded.rejected.length > 0) {
    console.warn(`[boot] settings: ignoring invalid row(s): ${settingsLoaded.rejected.join(', ')}`);
  }
  console.log(`[boot] budget=${config.dailyRunBudget}/day (effective, after settings)`);

  const secretsLoaded = await secrets.load();
  if (secretsLoaded.loaded > 0) {
    console.log(
      `[boot] secrets: ${secretsLoaded.loaded} loaded from the encrypted store ` +
        `(${secretsLoaded.loaded === 1 ? '1 credential' : 'credentials'})`,
    );
  }
  if (!secrets.encryptionAvailable && config.isProduction) {
    // config.ts already refuses a production boot without MASTER_KEY; this is
    // the belt-and-braces case where the key exists but is unusable.
    console.warn('[boot] MASTER_KEY is not usable — stored credentials are unavailable');
  }

  const bus = new EventBus();
  executor = new RunExecutor({
    db,
    bus,
    engine: createEngine(config, secrets),
    // Run-lease owner = instance-lease owner, so heartbeatRun claims and
    // orphan recovery agree on who owns a live run.
    ownerId: lease?.instanceId,
  });
  console.log(`[boot] engine: ${config.engineName}`);

  // ---- WhatsApp -----------------------------------------------------------
  // Polling is driven by the credential, not by a variable: the service starts
  // the loop when a token exists and stops it when one is removed, so pasting
  // the agent's API key WhatsApp generated is the entire setup.
  whatsapp = new WhatsAppService({
    db,
    bus,
    executor,
    config,
    secrets,
    accept: (input) => acceptRun({ db: db!, executor: executor!, config }, input),
  });

  const status = {
    startedAt,
    // Total migrations present in the database, not just newly applied —
    // "0 applied" on every reboot read as "no schema" (bug L6).
    migrationsApplied: migration.applied.length + migration.skipped.length,
    orphanedRuns: recovery.orphaned,
    poller: () => whatsapp!.health(),
  };

  const app = createApp({
    config,
    db,
    bus,
    executor,
    settings,
    secrets,
    // A stored credential must take effect on the connection that uses it —
    // that is the difference between a settings screen and a settings file.
    onCredentialChanged: async () => {
      await whatsapp!.sync('credential changed');
    },
    status,
  });

  // Periodic maintenance (bug M12): pruning only at boot let a long-lived
  // process grow events/artifacts unbounded, and orphan recovery only at
  // boot left a dead peer's run blocking the slot until the next restart.
  const pruneTimer = setInterval(() => {
    prune().catch((err: unknown) =>
      console.warn('[prune] failed:', (err as Error).message),
    );
  }, 12 * 60 * 60_000);
  pruneTimer.unref?.();
  timers.push(pruneTimer);

  const orphanTimer = setInterval(() => {
    recoverOrphanedRuns(db!, lease, executor?.activeCount ?? 0)
      .then(({ orphaned }) => {
        if (orphaned > 0) {
          status.orphanedRuns += orphaned;
          console.log(`[orphans] recovered ${orphaned} orphaned run(s)`);
        }
      })
      .catch((err: unknown) =>
        console.warn('[orphans] sweep failed:', (err as Error).message),
      );
  }, 60_000);
  orphanTimer.unref?.();
  timers.push(orphanTimer);

  // Listen before syncing WhatsApp (bug M12): a slow/hung reconcile must not
  // delay the port opening and fail the platform health check.
  server = app.listen(config.port, '0.0.0.0');
  await new Promise<void>((resolve, reject) => {
    server!.once('listening', resolve);
    server!.once('error', reject);
  });
  server.on('error', (err) => {
    console.error('[server] error:', err.message);
    void shutdown('server error', 1);
  });

  console.log(`[boot] listening on http://0.0.0.0:${config.port}`);
  console.log(
    `[boot] health: /healthz   readiness: /readyz   poller: ${
      whatsapp.isPolling ? 'running' : 'stopped'
    }`,
  );
  if (config.authMode === 'open') {
    console.log('[boot] access: open — no key needed (set ACCESS_KEY to require one)');
  } else {
    console.log('[boot] access: your saved ?k=... link, or the x-access-key header');
    // APP_URL is only useful for exactly this, so keep it honest: a real,
    // clickable link rather than a description of where to find one.
    if (config.appUrl) {
      console.log(`[boot] your link: ${config.appUrl.replace(/\/+$/, '')}/?k=<ACCESS_KEY>`);
    }
  }
  if (config.engineName === 'antigravity') {
    const keySource = secrets.source('gemini_api_key');
    if (keySource === 'missing') {
      console.warn(
        '[boot] no Gemini key — agent runs will be refused until one is set in the ' +
          'environment or in Settings',
      );
    }
  }

  // Now that health endpoints answer, start the poller. Failure here degrades
  // WhatsApp, not the whole service.
  void whatsapp
    .sync('boot')
    .then((whatsappSync) => {
      if (whatsappSync === 'unchanged' && !whatsapp!.health().detail && !whatsapp!.running) {
        // Nothing to say: either polling is on, or it is off on purpose.
      } else if (!whatsapp!.running) {
        console.log(`[boot] whatsapp: ${whatsapp!.health().detail}`);
      }
    })
    .catch((err: unknown) => {
      console.error('[boot] whatsapp sync failed:', (err as Error).message);
    });
}

// Only boot when run as the entry point (`tsx server/main.ts` in dev,
// `node dist/server.cjs` in production) — tests import the lease helpers.
const entryPoint = process.argv[1] ?? '';
if (/(^|[/\\])(main\.(ts|js|cjs|mjs)|server\.cjs)$/.test(entryPoint)) {
  boot().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[boot] failed:', message);
    process.exit(1);
  });
}
