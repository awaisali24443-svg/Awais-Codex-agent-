/**
 * The WhatsApp connection's lifetime, kept in step with its credential.
 *
 * Before this existed, the poller was built once during boot and only if a
 * token happened to be in the environment at that moment. Everything else was a
 * restart: storing the agent's API key in Settings did nothing until the next
 * deploy, and removing a compromised one kept the old poll alive. For a feature
 * whose entire setup is "paste the API key WhatsApp generated", that is a setup
 * step that exists only in our implementation.
 *
 * So the rule lives here instead:
 *
 *   poll  ⇔  POLLER_ENABLED is not 'off'  AND  a token exists somewhere
 *
 * `sync()` is called at boot, after every credential change, and can be called
 * again safely — it is the only place that starts or stops the loop, so there is
 * no second code path that can disagree about whether it is running.
 *
 * Details worth knowing:
 *
 *  - **Stopping really stops.** The platform allows one poller per agent and
 *    answers a second one with 409. A stale loop is therefore not a harmless
 *    leak; it is a connection that the next process cannot take over. If a
 *    stop fails, the poller reference is kept — the service still owns that
 *    loop, reports `deferred`, and retries the stop on the next sync instead
 *    of believing nothing is running and starting a second loop beside it.
 *  - **A replaced token is a new connection.** The token is snapshotted into
 *    the client at start, and sync compares a fingerprint of the current
 *    token against the running one: a different value stops the old poller
 *    and builds a fresh one, so no in-memory agent state from the old agent
 *    leaks into the new one. The fresh poller still loads the sole stored
 *    cursor (a re-issued key for the same agent should resume, not skip the
 *    queue); if that offset proves foreign to the new agent's sequence, the
 *    poller re-baselines at the head rather than erroring forever.
 *    Re-saving the same value changes nothing.
 *  - **Shutdown wins every race.** `shutdown()` bumps a generation counter
 *    and latches; a start still waiting on reconcile checks the generation
 *    afterwards and never starts its loop, so no zombie poller outlives
 *    shutdown. Shutdown itself does not wait for that reconcile.
 *  - **A failed start does not throw.** A wrong or expired key makes the first
 *    poll fail with an auth error, which the poller already reports through its
 *    own health (`state: 'error'`, `lastError`). Construction/start failures
 *    are likewise caught, logged, and reported as `deferred` with the reason
 *    in health detail — turning them into an exception would fail the request
 *    that saved the key and hide the useful message. The next sync retries.
 */
import { createHash } from 'node:crypto';

import type { AppConfig } from '../config.js';
import type { Db } from '../db.js';
import type { EventBus } from '../events.js';
import type { RunExecutor } from '../executor.js';
import type { SecretsStore } from '../settings.js';
import type { AcceptInput, AcceptResult } from '../accept.js';
import { WhatsAppClient } from './api.js';
import { WhatsAppSender } from './sender.js';
import { pruneProcessedPayloads } from './store.js';
import {
  DISABLED_HEALTH,
  WhatsAppPoller,
  type PollerHealth,
} from './poller.js';

export interface WhatsAppServiceDeps {
  db: Db;
  bus: EventBus;
  executor: RunExecutor;
  config: AppConfig;
  secrets: SecretsStore;
  /** The same acceptance path the web UI uses — one set of rules, two channels. */
  accept: (input: AcceptInput) => Promise<AcceptResult>;
  log?: (message: string, level?: 'info' | 'warn' | 'error') => void;
  /** Test seam: replaces the poller factory. */
  createPoller?: (deps: ConstructorParameters<typeof WhatsAppPoller>[0]) => WhatsAppPoller;
}

/**
 * `deferred`: the desired state could not be applied yet (a stop failed, a
 * start failed, or shutdown is in progress). The service keeps owning
 * whatever loop exists and the next `sync()` retries.
 */
export type SyncOutcome = 'started' | 'stopped' | 'unchanged' | 'deferred';

function fingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class WhatsAppService {
  private poller: WhatsAppPoller | null = null;
  /** Fingerprint of the token the current poller was built with. */
  private activeToken: string | null = null;
  private syncing: Promise<SyncOutcome> | null = null;
  /** In-flight stop, shared so shutdown and sync never stop twice at once. */
  private stopping: Promise<void> | null = null;
  private detail: string | null = null;
  /** Bumped by shutdown; a start that began under an older generation aborts. */
  private generation = 0;
  private shuttingDown = false;

  constructor(private readonly deps: WhatsAppServiceDeps) {}

  private log(message: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    (this.deps.log ?? ((m: string) => console.log(m)))(message, level);
  }

  /** The token currently in force: the encrypted store first, environment second. */
  private token(): string {
    return this.deps.secrets.get('whatsapp_token');
  }

  /**
   * Whether polling *should* be happening, and why not if it should not.
   * `config.pollerEnabled` is kept in step so the rest of the server (status
   * reports, logs) never disagrees with reality.
   */
  private shouldPoll(): { yes: boolean; detail: string | null } {
    const { config } = this.deps;
    if (config.pollerMode === 'off') {
      return { yes: false, detail: 'POLLER_ENABLED=false — another process owns the poller' };
    }
    if (!this.token()) {
      return {
        yes: false,
        detail: config.pollerMode === 'on'
          ? 'waiting for the agent API key — add it in Settings'
          : 'not connected — add the agent API key in Settings to connect',
      };
    }
    return { yes: true, detail: null };
  }

  get running(): boolean {
    return this.poller !== null;
  }

  get isPolling(): boolean {
    return this.poller?.isRunning ?? false;
  }

  /**
   * Health for `/readyz` and `/api/status`, including *why* nothing is running.
   * A bare `disabled` cannot distinguish "switched off on purpose" from
   * "someone deleted the key", which are different problems.
   */
  health(): PollerHealth {
    if (this.poller) {
      const health = this.poller.health();
      return this.detail ? { ...health, detail: this.detail } : health;
    }
    return { ...DISABLED_HEALTH, detail: this.detail };
  }

  /**
   * Bring the loop in line with the current token and flag.
   *
   * Serialised: two credential changes in quick succession must not race into
   * two pollers, which the platform would answer with a 409. Never throws for
   * a failed start or stop — see the file header.
   */
  async sync(reason: string): Promise<SyncOutcome> {
    const run = (): Promise<SyncOutcome> => this.applySync(reason);
    const previous = this.syncing;
    const next = previous ? previous.then(run, run) : run();
    this.syncing = next.catch(() => 'deferred' as SyncOutcome);
    return next;
  }

  private async applySync(reason: string): Promise<SyncOutcome> {
    if (this.shuttingDown) return 'deferred';

    const { yes, detail } = this.shouldPoll();
    let outcome: SyncOutcome;

    if (yes && this.poller && fingerprint(this.token()) !== this.activeToken) {
      // Token replaced under a running poller: the old loop's cursor and
      // agent state belong to the old agent. Stop it fully, then start fresh.
      // If the stop fails we keep owning the old loop and defer — starting a
      // second poller beside it is the 409 this class exists to prevent.
      outcome = (await this.stop(reason, 'agent API key replaced'))
        ? this.shuttingDown
          ? 'deferred'
          : await this.start(reason)
        : 'deferred';
    } else if (yes && !this.poller) {
      outcome = await this.start(reason);
    } else if (!yes && this.poller) {
      outcome = (await this.stop(reason, detail)) ? 'stopped' : 'deferred';
    } else {
      outcome = 'unchanged';
      this.detail = this.poller ? null : detail;
    }

    // Report reality, not intent: a poller we failed to stop is still polling.
    this.deps.config.pollerEnabled = this.poller !== null;
    return outcome;
  }

  private async start(reason: string): Promise<SyncOutcome> {
    const generation = this.generation;
    const { db, bus, executor, config } = this.deps;
    // Snapshot, not a live getter: this poller belongs to this token. A
    // replacement is handled by sync building a fresh poller, so the old
    // loop can never poll the new agent with the old agent's cursor.
    const token = this.token();

    let poller: WhatsAppPoller;
    try {
      const client = new WhatsAppClient({
        token,
        baseUrl: config.whatsappApiBase || undefined,
      });
      const deps = {
        db,
        bus,
        client,
        executor,
        config,
        sender: new WhatsAppSender(client, (message, level) =>
          level === 'error' ? console.error(`[wa] ${message}`) : console.log(`[wa] ${message}`),
        ),
        accept: this.deps.accept,
        log: (message: string, level?: 'info' | 'warn' | 'error') =>
          level === 'error' ? console.error(message) : console.log(message),
      };
      poller = this.deps.createPoller ? this.deps.createPoller(deps) : new WhatsAppPoller(deps);
    } catch (err) {
      this.detail = `WhatsApp failed to start: ${(err as Error).message}`;
      this.log(`[wa] ${this.detail}`, 'error');
      return 'deferred';
    }

    this.poller = poller;
    this.activeToken = fingerprint(token);
    this.detail = null;

    try {
      // A message that arrived while we were not polling is still in the
      // database as unprocessed; finish it before accepting new work.
      const resumed = await poller.reconcile();
      if (resumed > 0) this.log(`[boot] whatsapp: resumed ${resumed} unfinished message(s)`);
    } catch (err) {
      // The loop is fine to start regardless: the rows stay queued for the next
      // attempt, and the web app is unaffected.
      this.log(`[wa] reconcile failed: ${(err as Error).message}`, 'error');
    }

    if (generation !== this.generation || this.shuttingDown || this.poller !== poller) {
      // Shutdown (or a stop) landed while reconcile was running. Starting
      // now would leave a zombie loop polling after shutdown.
      if (this.poller === poller) {
        this.poller = null;
        this.activeToken = null;
      }
      await poller.stop().catch(() => undefined);
      this.log(`[wa] poller start cancelled (${reason})`, 'warn');
      return 'deferred';
    }

    try {
      poller.start();
    } catch (err) {
      this.detail = `WhatsApp failed to start: ${(err as Error).message}`;
      this.log(`[wa] ${this.detail}`, 'error');
      if (this.poller === poller) {
        this.poller = null;
        this.activeToken = null;
      }
      await poller.stop().catch(() => undefined);
      return 'deferred';
    }

    // Retention housekeeping, off the critical path: processed payloads are
    // the user's message text and have no use once handled.
    void pruneProcessedPayloads(db).catch((err: Error) =>
      this.log(`[wa] payload pruning failed: ${err.message}`, 'warn'),
    );

    this.log(`[wa] poller started (${reason})`);
    return 'started';
  }

  /**
   * Stop the current poller. Returns false when the stop failed — in which
   * case the reference is deliberately kept, so `running` stays truthful and
   * the next sync retries instead of starting a second loop.
   */
  private async stop(reason: string, detail: string | null): Promise<boolean> {
    const poller = this.poller;
    if (!poller) return true;
    try {
      await this.stopPoller(poller);
    } catch (err) {
      this.detail = `WhatsApp poller failed to stop: ${(err as Error).message}`;
      this.log(`[wa] ${this.detail}`, 'error');
      return false;
    }
    if (this.poller === poller) {
      this.poller = null;
      this.activeToken = null;
    }
    this.detail = detail;
    this.log(`[wa] poller stopped (${reason}${detail ? `: ${detail}` : ''})`);
    return true;
  }

  /** One in-flight stop per poller, shared by sync and shutdown. */
  private stopPoller(poller: WhatsAppPoller): Promise<void> {
    if (!this.stopping) {
      this.stopping = poller.stop().finally(() => {
        this.stopping = null;
      });
    }
    return this.stopping;
  }

  /**
   * Shutdown path: one place, so a half-stopped loop cannot outlive the
   * process. Latches — a sync after shutdown never restarts polling — and
   * does not wait for an in-flight reconcile: the generation check in
   * `start()` guarantees that loop never starts. A failed stop keeps the
   * poller reference and rethrows, so the caller knows and can retry.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.generation += 1;
    const poller = this.poller;
    if (!poller) return;
    await this.stopPoller(poller);
    if (this.poller === poller) {
      this.poller = null;
      this.activeToken = null;
    }
    this.deps.config.pollerEnabled = false;
  }
}
