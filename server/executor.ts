/**
 * Run executor — turns an engine's output into a durable, replayable stream.
 *
 * The resilience rules of this project all land here, in one place:
 *
 *   NOTHING IS LOST TO A DROPPED CONNECTION
 *     The browser is not in the loop. A run keeps going whether or not anyone
 *     is watching; every durable event goes to Postgres before it goes on the
 *     wire. A client that reconnects replays from where it stopped.
 *
 *   TERMINAL EVENTS CANNOT RACE THE FINAL TEXT
 *     Field snapshots are flushed and awaited *before* the run is closed, and
 *     tracked artifact recording is awaited too, so an `artifact` event can
 *     never land after `run.completed`. The close itself is one transaction
 *     that appends `run.completed` before the status changes. So "status is
 *     terminal" implies "the whole log is readable", which is what lets the
 *     SSE handler end a finished stream without guessing.
 *
 *   TWO VIEWS OF THE STREAM, ONE TRUTH
 *     Transient `*.delta` events (no sequence number, never stored) make tokens
 *     appear instantly. Durable `*.snapshot` events carry the *full* text so
 *     far, not a delta — so replay is idempotent and a lost delta costs
 *     nothing. Deltas are decoration; snapshots are the record. A timer
 *     flushes a paused stream's tail, so a reconnect never sees a stale
 *     snapshot just because the engine went quiet mid-interval.
 *
 *   A FAILED DB WRITE DOES NOT KILL THE MISSION — BUT IT IS NOT SILENT
 *     Ordinary event persistence is best effort: if Postgres blinks, the run
 *     continues and the failure is logged. Snapshot persistence is stricter:
 *     the write failure propagates to the FieldBuffer, which keeps the text
 *     marked dirty and retries with backoff instead of believing a snapshot
 *     landed when it did not.
 *
 *   BOUNDED MEMORY, REDACTED TOOL DATA
 *     Streamed fields, the durable-write queue, pending artifacts and tool
 *     payloads are all capped, and tool args/results/logs are secret-redacted
 *     before they are persisted — the event log is replayable by design, so
 *     anything written there must be safe to read back forever.
 */
import { randomUUID } from 'node:crypto';

import { heartbeatRun, type Db } from './db.js';
import type { EventBus } from './events.js';
import { EngineAbortedError, type Engine, type EngineContext, type LogLevel } from './engine/types.js';
import { emitEvent, finishRun, setRunStatus, type Run } from './runs.js';
import {
  applyMemory,
  extractAndStoreMemories,
  sourceForKind,
  type MemoryProfile,
} from './memory.js';
import { recordArtifact } from './artifacts.js';

/** How often the full text so far is written to Postgres while streaming. */
const DEFAULT_SNAPSHOT_INTERVAL_MS = 750;
/**
 * Run-lease heartbeat cadence. Well inside db.ts MIN_ORPHAN_AGE_MINUTES
 * (10 min), so a live long run is never orphaned by a peer instance's
 * recovery sweep, while costing one tiny UPDATE a minute.
 */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;

/** Caps that keep one runaway engine from growing process memory without bound. */
const MAX_TEXT_CHARS = 2_000_000;
const MAX_THINKING_CHARS = 1_000_000;
/** Droppable (log/tool) durable writes queued behind a slow database. */
const MAX_PENDING_WRITES = 512;
/** Artifact recordings tracked per run; beyond this, mentions are dropped+logged. */
const MAX_PENDING_ARTIFACTS = 128;
/** Serialised size cap for one persisted tool payload. */
const MAX_TOOL_PAYLOAD_CHARS = 32_768;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_ITEMS = 100;
const MAX_SANITIZE_STRING = 8_192;

/**
 * Which profile fields the memory block actually carried.
 *
 * Recorded on the `memory.recall` event so "why did it answer like that?" has a
 * visible answer. `updatedAt` is bookkeeping and is left out.
 */
function profileFieldsUsed(profile: MemoryProfile): string[] {
  const fields: Array<[string, unknown]> = [
    ['name', profile.name],
    ['role', profile.role],
    ['preferredLanguage', profile.preferredLanguage],
    ['preferredFrameworks', profile.preferredFrameworks],
    ['environment', profile.environment],
    ['customDirectives', profile.customDirectives],
  ];

  return fields
    .filter(([, value]) =>
      Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value.length > 0,
    )
    .map(([field]) => field);
}

export interface ExecutorDeps {
  db: Db;
  bus: EventBus;
  engine: Engine;
  snapshotIntervalMs?: number;
  /**
   * Lease owner id written by heartbeatRun. Pass the instance-lease id
   * (main.ts) so run ownership and instance ownership agree; defaults to a
   * fresh per-executor UUID.
   */
  ownerId?: string;
  /** heartbeatRun cadence during a run (tests shrink this). */
  heartbeatIntervalMs?: number;
}

/* ------------------------------------------------------------------ */
/* Secret redaction for anything persisted from engine/tool output     */
/* ------------------------------------------------------------------ */

const SECRET_KEY_RE =
  /(api[_-]?key|access[_-]?key|secret|token|password|passwd|pwd|authorization|cookie|credential|private[_-]?key|session[_-]?key|(^|[_-])auth($|[_-]))/i;

const SECRET_TEXT_RES: Array<[RegExp, string]> = [
  // PEM private keys, whole block.
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[redacted private key]'],
  // Authorization-style bearer tokens.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  // Well-known token shapes (OpenAI-style, GitHub, AWS access key id, Slack, Google API key).
  [
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{10,})/g,
    '[redacted]',
  ],
  // key=value / key: value pairs naming a secret.
  [
    /((?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|cookie|credential)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1[redacted]',
  ],
  // Credentials embedded in URLs: scheme://user:pass@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[redacted]@'],
];

/** Redact recognisable secrets from free text before it is persisted. */
export function redactSecretsInText(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_TEXT_RES) out = out.replace(re, replacement);
  return out;
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    const redacted = redactSecretsInText(value);
    return redacted.length > MAX_SANITIZE_STRING
      ? `${redacted.slice(0, MAX_SANITIZE_STRING)}…[truncated]`
      : redacted;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return `[${typeof value}]`; // function/symbol: never persistable
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_SANITIZE_DEPTH) return '[truncated: too deep]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_SANITIZE_ITEMS)
        .map((item) => sanitizeValue(item, depth + 1, seen));
      if (value.length > MAX_SANITIZE_ITEMS) items.push(`…[${value.length - MAX_SANITIZE_ITEMS} more]`);
      return items;
    }
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, entry] of entries.slice(0, MAX_SANITIZE_ITEMS)) {
      out[key] = SECRET_KEY_RE.test(key) ? '[redacted]' : sanitizeValue(entry, depth + 1, seen);
    }
    if (entries.length > MAX_SANITIZE_ITEMS) out['…'] = `[${entries.length - MAX_SANITIZE_ITEMS} more keys]`;
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Make an arbitrary tool arg/result safe and bounded to persist: secrets
 * redacted by key name and by recognisable shape, circular/deep/huge
 * structures truncated instead of throwing or bloating the event log.
 */
export function redactToolData(value: unknown): unknown {
  const sanitized = sanitizeValue(value ?? {}, 0, new WeakSet());
  let serialised: string;
  try {
    serialised = JSON.stringify(sanitized) ?? '';
  } catch {
    return { truncated: true, preview: '[unserialisable tool data]' };
  }
  if (serialised.length <= MAX_TOOL_PAYLOAD_CHARS) return sanitized;
  return { truncated: true, preview: serialised.slice(0, MAX_TOOL_PAYLOAD_CHARS) };
}

/* ------------------------------------------------------------------ */
/* DurableWriter                                                       */
/* ------------------------------------------------------------------ */

/** Event types that may be shed under queue pressure rather than grow memory. */
const DROPPABLE_TYPES = new Set(['log', 'tool.call', 'tool.result']);

/**
 * Serialises durable writes so that the order events were *raised* is the order
 * they receive sequence numbers.
 *
 * Without this, two concurrent inserts can be numbered out of order and a
 * replayed stream shows a step's result before the step itself. Durable events
 * are low frequency, so a queue costs nothing and removes the whole class of
 * bug. The queue is bounded for droppable event types: a flooding engine
 * behind a slow database sheds log/tool events (counted and logged) instead
 * of accumulating payloads in memory forever.
 */
class DurableWriter {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private dropped = 0;

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly runId: string,
    private readonly onError: (err: Error) => void,
    private readonly onDrop?: (droppedTotal: number) => void,
  ) {}

  private enqueue(
    type: string,
    payload: Record<string, unknown>,
    droppable: boolean,
  ): Promise<void> | null {
    if (droppable && this.pending >= MAX_PENDING_WRITES) {
      this.dropped += 1;
      if (this.dropped === 1 || this.dropped % 100 === 0) this.onDrop?.(this.dropped);
      return null;
    }
    this.pending += 1;
    const task = this.chain.then(async () => {
      try {
        const seq = await emitEvent(this.db, this.runId, type, payload);
        this.bus.publish(this.runId, { seq, type, payload });
      } finally {
        this.pending -= 1;
      }
    });
    // The chain itself never stays rejected: one failed write must not poison
    // every write queued behind it. Callers who need the failure use
    // writeStrict() and observe `task` directly.
    this.chain = task.catch(() => undefined);
    return task;
  }

  /** Never rejects: a persistence failure must not abort the mission. */
  write(type: string, payload: Record<string, unknown>): Promise<void> {
    const task = this.enqueue(type, payload, DROPPABLE_TYPES.has(type));
    if (!task) return Promise.resolve();
    return task.catch((err: Error) => {
      this.onError(err);
    });
  }

  /**
   * Like write(), but the failure propagates to the caller. Snapshot
   * persistence uses this so a failed write is retried instead of being
   * mistaken for a landed snapshot (the old silent-loss bug).
   */
  writeStrict(type: string, payload: Record<string, unknown>): Promise<void> {
    // Snapshots/terminal-adjacent events are never shed for queue pressure.
    return this.enqueue(type, payload, false) as Promise<void>;
  }

  /** Resolves once every queued write has settled. */
  idle(): Promise<void> {
    return this.chain;
  }
}

/* ------------------------------------------------------------------ */
/* FieldBuffer                                                         */
/* ------------------------------------------------------------------ */

export interface FieldBufferOptions {
  maxChars?: number;
  onPersistError?: (err: Error, consecutiveFailures: number) => void;
  onTruncate?: (maxChars: number) => void;
}

/**
 * Accumulates a streaming field and writes the complete value at a bounded rate.
 *
 * Snapshots are full text rather than deltas, so writes are throttled by time
 * instead of by chunk: a fast stream produces no more database load than a slow
 * one, which matters when the free tier counts every query and the database is
 * on the other side of the internet. The throttle stretches as the field
 * grows, so re-writing an ever-longer snapshot does not become O(n²) database
 * traffic. A timer flushes the tail when the stream pauses, and a failed
 * persist keeps the field dirty and retries with backoff — `flushedValue`
 * only ever advances on a write that actually landed.
 *
 * Only one write is ever in flight, which guarantees the visible text can only
 * move forward even if the network reorders responses.
 */
export class FieldBuffer {
  private value = '';
  private flushedValue = '';
  private dirty = false;
  private inFlight: Promise<void> | null = null;
  private lastFlushAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private truncated = false;
  private readonly maxChars: number;

  constructor(
    private readonly intervalMs: number,
    private readonly persist: (text: string) => Promise<void>,
    private readonly options: FieldBufferOptions = {},
  ) {
    this.maxChars = options.maxChars ?? MAX_TEXT_CHARS;
  }

  get text(): string {
    return this.value;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }

  append(chunk: string): void {
    if (!chunk) return;
    if (this.value.length >= this.maxChars) {
      if (!this.truncated) {
        this.truncated = true;
        this.options.onTruncate?.(this.maxChars);
      }
      return;
    }
    const room = this.maxChars - this.value.length;
    if (chunk.length > room) {
      chunk = chunk.slice(0, room);
      if (!this.truncated) {
        this.truncated = true;
        this.options.onTruncate?.(this.maxChars);
      }
    }
    this.value += chunk;
    this.dirty = true;
    this.maybeFlush(false);
  }

  /** Throttle stretches with size: big snapshots are written less often. */
  private effectiveIntervalMs(): number {
    const stretch = 1 + Math.floor(this.value.length / 200_000);
    return Math.min(this.intervalMs * stretch, 10_000);
  }

  private scheduleFlush(delayMs: number): void {
    if (this.timer || this.inFlight) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.maybeFlush(true);
    }, Math.max(0, delayMs));
    // A pending snapshot must never hold the process open on its own.
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private maybeFlush(force: boolean): void {
    if (this.inFlight || !this.dirty) return;
    const waitMs = this.effectiveIntervalMs() - (Date.now() - this.lastFlushAt);
    if (!force && waitMs > 0) {
      // Paused stream: the timer still lands this tail for reconnects.
      this.scheduleFlush(waitMs);
      return;
    }

    this.clearTimer();
    this.dirty = false;
    this.lastFlushAt = Date.now();
    const snapshot = this.value;

    const pending: Promise<void> = this.persist(snapshot)
      .then(() => {
        this.flushedValue = snapshot;
        this.consecutiveFailures = 0;
      })
      .catch((err: Error) => {
        // The snapshot did NOT land. Stay dirty and retry with backoff;
        // never advance flushedValue on a failed write.
        this.dirty = true;
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures === 1 || this.consecutiveFailures % 10 === 0) {
          this.options.onPersistError?.(err, this.consecutiveFailures);
        }
      })
      .finally(() => {
        if (this.inFlight === pending) this.inFlight = null;
        if (this.dirty) {
          const backoff =
            this.consecutiveFailures > 0
              ? Math.min(this.intervalMs * 2 ** Math.min(this.consecutiveFailures, 4), 5_000)
              : this.effectiveIntervalMs() - (Date.now() - this.lastFlushAt);
          this.scheduleFlush(backoff);
        }
      });

    this.inFlight = pending;
  }

  /**
   * Write whatever remains, retrying failures with backoff.
   * @returns true if the full current value is durably persisted.
   * Bounded so a dead database cannot hang shutdown; a false return is
   * logged by the caller rather than silently losing the snapshot.
   */
  async final(): Promise<boolean> {
    this.clearTimer();
    for (let attempt = 0; attempt < 6; attempt++) {
      if (!this.inFlight && this.value === this.flushedValue) return true;
      if (!this.inFlight) {
        this.dirty = true;
        this.maybeFlush(true);
      }
      if (this.inFlight) await this.inFlight;
      if (this.value === this.flushedValue) return true;
      if (attempt < 5) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(100 * 2 ** attempt, 500)),
        );
      }
    }
    return this.value === this.flushedValue;
  }
}

/* ------------------------------------------------------------------ */
/* RunExecutor                                                         */
/* ------------------------------------------------------------------ */

interface ActiveRun {
  controller: AbortController;
  done: Promise<void>;
}

export class RunExecutor {
  private readonly active = new Map<string, ActiveRun>();
  /** Memory extractions still writing; shutdown waits for these too. */
  private readonly pendingExtractions = new Set<Promise<void>>();
  private readonly snapshotIntervalMs: number;
  private readonly ownerId: string;
  private readonly heartbeatIntervalMs: number;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(private readonly deps: ExecutorDeps) {
    this.snapshotIntervalMs = deps.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
    this.ownerId =
      typeof deps.ownerId === 'string' && deps.ownerId.trim() ? deps.ownerId : randomUUID();
    this.heartbeatIntervalMs =
      typeof deps.heartbeatIntervalMs === 'number' &&
      Number.isFinite(deps.heartbeatIntervalMs) &&
      deps.heartbeatIntervalMs > 0
        ? deps.heartbeatIntervalMs
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  isRunning(runId: string): boolean {
    return this.active.has(runId);
  }

  get activeCount(): number {
    return this.active.size;
  }

  /**
   * Begin a run. Returns immediately — the execution promise is deliberately
   * not exposed, because a run outlives the HTTP request that created it.
   *
   * @returns false if the run is already active (duplicate start: the second
   * call must not overwrite the AbortController or double-execute) or the
   * executor is shutting down.
   */
  start(run: Run): boolean {
    if (this.shuttingDown) {
      console.warn(`[executor] refusing to start ${run.id}: executor is shutting down`);
      return false;
    }
    if (this.active.has(run.id)) {
      console.warn(`[executor] refusing duplicate start of ${run.id}: already active`);
      return false;
    }
    const controller = new AbortController();
    const entry: ActiveRun = { controller, done: Promise.resolve() };
    // Registered synchronously, before any await, so a same-tick duplicate
    // start or cancel always sees this run.
    this.active.set(run.id, entry);
    entry.done = this.execute(run, controller).catch((err: Error) => {
      // execute() handles every expected failure itself; reaching here means a
      // bug. Log it loudly but never crash the process: on Render a crash takes
      // the whole service down, and a lost mission is better than a lost server.
      console.error(`[executor] unexpected failure for ${run.id}:`, err.stack ?? err.message);
    });
    return true;
  }

  /** @returns true if a live run was aborted by this call. */
  cancel(runId: string): boolean {
    const entry = this.active.get(runId);
    if (!entry || entry.controller.signal.aborted) return false;
    entry.controller.abort();
    return true;
  }

  /**
   * Abort everything in flight (shutdown). Resolves when every run has
   * settled and every tracked memory extraction has finished, or when the
   * timeout passes — whichever comes first. Awaits the runs' own promises;
   * no polling. Idempotent: concurrent callers share one shutdown.
   */
  shutdown(timeoutMs = 8_000): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    const budget = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 8_000;
    this.shutdownPromise = (async () => {
      if (this.active.size > 0) {
        console.log(`[executor] aborting ${this.active.size} run(s) for shutdown`);
        for (const entry of this.active.values()) entry.controller.abort();
      }
      if (this.active.size === 0 && this.pendingExtractions.size === 0) return;

      // Extractions are registered before their run leaves `active`, so
      // re-checking after each settle round cannot miss one — and waiting
      // for them keeps the database from closing under a live write.
      const settleAll = (async () => {
        while (this.active.size > 0 || this.pendingExtractions.size > 0) {
          await Promise.allSettled([
            ...[...this.active.values()].map((entry) => entry.done),
            ...this.pendingExtractions,
          ]);
        }
      })();

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), budget);
      });
      const outcome = await Promise.race([settleAll.then(() => 'settled' as const), timedOut]);
      if (timer) clearTimeout(timer);
      if (outcome === 'timeout') {
        console.warn(
          `[executor] shutdown timed out with ${this.active.size} run(s) and ` +
            `${this.pendingExtractions.size} memory extraction(s) still in flight`,
        );
      }
    })();
    return this.shutdownPromise;
  }

  private async execute(run: Run, controller: AbortController): Promise<void> {
    const { bus, engine } = this.deps;
    const writer = new DurableWriter(
      this.deps.db,
      bus,
      run.id,
      (err) => {
        console.error(`[executor] event write failed for ${run.id}:`, err.message);
      },
      (dropped) => {
        console.warn(
          `[executor] dropped ${dropped} log/tool event(s) for ${run.id}: write queue full`,
        );
      },
    );

    let text: FieldBuffer | null = null;
    let thinking: FieldBuffer | null = null;
    let finished = false;

    // Lease heartbeat: claim ownership now, refresh for the whole run
    // (engine + closing writes), stop in finally. Best-effort — a DB blink
    // must not kill the mission; the next tick retries, and the 10-minute
    // orphan floor leaves ample slack. A `false` (fresh peer owner or
    // already terminal) is logged, not acted on here: duplicate-start is
    // already refused in-process, and settling would steal a peer's run.
    let heartbeatInFlight = false;
    const heartbeat = async (): Promise<void> => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      try {
        const owned = await heartbeatRun(this.deps.db, run.id, this.ownerId);
        if (!owned) {
          console.warn(
            `[executor] heartbeat for ${run.id} not accepted ` +
              '(owned by a fresh peer or already terminal)',
          );
        }
      } catch (err) {
        console.warn(
          `[executor] heartbeat failed for ${run.id}: ${(err as Error).message}; will retry`,
        );
      } finally {
        heartbeatInFlight = false;
      }
    };
    const heartbeatTimer = setInterval(() => void heartbeat(), this.heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    try {
      await heartbeat();
      await setRunStatus(this.deps.db, run.id, 'running');
      if (controller.signal.aborted) throw new EngineAbortedError();

      // Cross-session memory, recalled before the engine sees the prompt. The
      // stored prompt stays exactly what the operator wrote — the memory block
      // exists only on the wire to the model, so history and search never show
      // a mission that "said" things the operator did not type.
      const memory = await applyMemory(this.deps.db, run.prompt);

      await writer.write('run.started', {
        kind: run.kind,
        engine: engine.name,
        prompt: run.prompt,
        conversationId: run.conversationId,
      });

      if (memory.applied) {
        await writer.write('memory.recall', {
          recalled: memory.recalled.length,
          ids: memory.recalled.map((item) => item.id),
          profileFields: profileFieldsUsed(memory.profile),
        });
      }

      if (controller.signal.aborted) throw new EngineAbortedError();

      const bufferOptions = (label: string): FieldBufferOptions => ({
        onPersistError: (err, failures) => {
          console.error(
            `[executor] ${label} snapshot persist failed for ${run.id} ` +
              `(${failures} consecutive): ${err.message}; will retry`,
          );
        },
        onTruncate: (maxChars) => {
          console.warn(
            `[executor] ${label} for ${run.id} exceeded ${maxChars} chars; ` +
              'further streamed output is not retained in snapshots',
          );
        },
      });
      text = new FieldBuffer(
        this.snapshotIntervalMs,
        (value) => writer.writeStrict('text.snapshot', { text: value }),
        { ...bufferOptions('text'), maxChars: MAX_TEXT_CHARS },
      );
      thinking = new FieldBuffer(
        this.snapshotIntervalMs,
        (value) => writer.writeStrict('thinking.snapshot', { text: value }),
        { ...bufferOptions('thinking'), maxChars: MAX_THINKING_CHARS },
      );
      const textBuffer = text;
      const thinkingBuffer = thinking;

      // Artifact recording is tracked and serialised, and awaited before the
      // run closes — a terminal event must never overtake an artifact event.
      const pendingArtifacts = new Set<Promise<void>>();
      let artifactChain: Promise<void> = Promise.resolve();
      // Late engine callbacks (after run() settles) are ignored: nothing may
      // be appended to the log after the closing sequence begins.
      let accepting = true;

      const ctx: EngineContext = {
        runId: run.id,
        signal: controller.signal,
        previousInteractionId: run.previousInteractionId,
        environmentId: run.environmentId,

        text: (chunk) => {
          if (!accepting) return;
          textBuffer.append(chunk);
          // Straight to the browser, never stored: the snapshot is the record.
          bus.publishTransient(run.id, 'text.delta', { chunk });
        },

        thinking: (chunk) => {
          if (!accepting) return;
          thinkingBuffer.append(chunk);
          bus.publishTransient(run.id, 'thinking.delta', { chunk });
        },

        tool: (name, args) => {
          if (!accepting) return;
          void writer.write('tool.call', {
            name: String(name).slice(0, 200),
            args: redactToolData(args ?? {}),
          });
        },

        toolResult: (name, result) => {
          if (!accepting) return;
          void writer.write('tool.result', {
            name: String(name).slice(0, 200),
            result: redactToolData(result ?? {}),
          });
        },

        log: (message, level: LogLevel = 'info') => {
          if (!accepting) return;
          void writer.write('log', {
            message: redactSecretsInText(String(message)).slice(0, 4_000),
            level,
          });
        },

        /**
         * A produced file. The row is written first so the durable event can
         * carry its id — that is what lets the client offer a download link
         * straight from the live stream instead of re-reading the whole run.
         */
        artifact: (filePath: string) => {
          if (!accepting) {
            console.warn(`[executor] ignoring late artifact for ${run.id}: ${filePath}`);
            return;
          }
          if (pendingArtifacts.size >= MAX_PENDING_ARTIFACTS) {
            console.warn(
              `[executor] dropping artifact mention for ${run.id} (${filePath}): ` +
                `${MAX_PENDING_ARTIFACTS} already pending`,
            );
            return;
          }
          const task: Promise<void> = artifactChain
            .then(async () => {
              const artifact = await recordArtifact(this.deps.db, run.id, filePath);
              if (!artifact) return;
              await writer.write('artifact', {
                id: artifact.id,
                name: artifact.name,
                path: artifact.path,
                mime: artifact.mime,
              });
            })
            .catch((err: Error) => {
              console.warn(`[executor] artifact record failed for ${run.id}:`, err.message);
            });
          artifactChain = task;
          pendingArtifacts.add(task);
          void task.then(() => pendingArtifacts.delete(task));
        },
      };

      let result;
      try {
        result = await engine.run(memory.prompt, ctx);
      } finally {
        // Runs even on failure: whatever the engine produced is still worth
        // keeping, and the closing event must not overtake it — snapshots,
        // artifact rows/events, or queued durable writes.
        accepting = false;
        if (!(await textBuffer.final())) {
          console.error(
            `[executor] final text snapshot for ${run.id} could not be persisted; ` +
              'the run record still carries the text',
          );
        }
        if (!(await thinkingBuffer.final())) {
          console.error(`[executor] final thinking snapshot for ${run.id} could not be persisted`);
        }
        while (pendingArtifacts.size > 0) {
          await Promise.allSettled([...pendingArtifacts]);
        }
        await writer.idle();
      }

      // A cancelled run is cancelled even if the engine returned normally.
      if (controller.signal.aborted) {
        await this.settle(run.id, 'cancelled', textBuffer.text, null, null);
        finished = true;
        return;
      }

      // The engine's final answer is authoritative — including when it is a
      // corrected, *shorter* version of what streamed. Only an empty final
      // answer falls back to the streamed text (some engines stream the
      // whole answer and return nothing at the end).
      const streamed = textBuffer.text;
      const authoritative = typeof result.text === 'string' ? result.text : '';
      const finalText = authoritative.trim().length > 0 ? authoritative : streamed;
      try {
        await writer.writeStrict('text.snapshot', { text: finalText, final: true });
      } catch (err) {
        // finishRun below still stores finalText as the assistant message;
        // log loudly instead of failing a completed mission over the snapshot.
        console.error(
          `[executor] final snapshot write failed for ${run.id}: ${(err as Error).message}`,
        );
      }
      await writer.write('run.environment', {
        interactionId: result.interactionId ?? null,
        environmentId: result.environmentId ?? null,
      });

      // Cancel can land while the closing writes above are in flight; honour
      // it up to the last moment before the terminal transaction.
      if (controller.signal.aborted) {
        await this.settle(run.id, 'cancelled', finalText, null, null);
        finished = true;
        return;
      }

      const seq = await finishRun(this.deps.db, run.id, {
        status: 'completed',
        text: finalText,
        tokensIn: result.tokensIn ?? null,
        tokensOut: result.tokensOut ?? null,
        // Stored so a follow-up message resumes this sandbox instead of
        // starting a new one and losing the agent's workspace.
        interactionId: result.interactionId ?? null,
        environmentId: result.environmentId ?? null,
      });
      finished = true;
      bus.publish(run.id, { seq, type: 'run.completed', payload: { status: 'completed' } });
      console.log(
        `[run] ${run.id} completed (${finalText.length} chars, ${thinkingBuffer.text.length} chars thinking)`,
      );
    } catch (err) {
      if (finished) {
        // The terminal transaction already landed; a late throw (e.g. from
        // publishing) must not overwrite a completed run as failed/cancelled.
        console.error(`[run] ${run.id} error after terminal close:`, (err as Error).message);
        return;
      }
      const error = err as Error & { errorType?: string };
      const aborted = controller.signal.aborted || error instanceof EngineAbortedError;
      const status = aborted ? 'cancelled' : 'failed';
      // Engines label their own failures so the run records something the
      // operator can act on (quota_exceeded vs auth_failed vs engine_error)
      // rather than a bare stack-trace-shaped string.
      const type = aborted ? null : error.errorType ?? (error.name === 'Error' ? 'engine_error' : error.name);
      await this.settle(
        run.id,
        status,
        text?.text ?? '',
        type,
        aborted ? null : error.message,
      );
    } finally {
      clearInterval(heartbeatTimer);
      // Learning happens after the run is settled, on purpose: extraction can
      // never delay a mission or fail one. It reads the operator's own words,
      // so a cancelled mission teaches the same things a completed one does.
      // Tracked (and rejection-caught) so shutdown can wait for it instead of
      // closing the database under a live write or crashing on an unhandled
      // rejection.
      this.trackMemoryExtraction(run);
      // Only remove our own registration: a stale execution must never evict
      // a newer run that reused the id.
      if (this.active.get(run.id)?.controller === controller) {
        this.active.delete(run.id);
      }
    }
  }

  private trackMemoryExtraction(run: Run): void {
    const task: Promise<void> = (async () => {
      try {
        await extractAndStoreMemories(this.deps.db, run.prompt, sourceForKind(run.kind));
      } catch (err) {
        console.warn(
          `[executor] memory extraction failed for ${run.id}: ${(err as Error).message}`,
        );
      }
    })();
    this.pendingExtractions.add(task);
    void task.then(() => this.pendingExtractions.delete(task));
  }

  /**
   * Close a run after a failure or cancellation.
   *
   * The partial text comes from memory when available (it includes anything
   * not yet snapshotted); the last persisted snapshot is the fallback for
   * failures before streaming began.
   */
  private async settle(
    runId: string,
    status: 'failed' | 'cancelled',
    inMemoryText: string,
    errorType: string | null,
    errorMessage: string | null,
  ): Promise<void> {
    const text = inMemoryText || (await this.snapshotOf(runId));
    const safeError = errorMessage
      ? redactSecretsInText(errorMessage).slice(0, 2_000)
      : null;
    try {
      const seq = await finishRun(this.deps.db, runId, {
        status,
        text,
        errorType,
        errorMessage: safeError,
      });
      this.deps.bus.publish(runId, { seq, type: `run.${status}`, payload: { status, errorType } });
      console.log(`[run] ${runId} ${status}${safeError ? `: ${safeError}` : ''}`);
    } catch (err) {
      console.error(`[run] ${runId} could not be closed as ${status}:`, (err as Error).message);
    }
  }

  /** Best-effort read of the last persisted text snapshot. */
  private async snapshotOf(runId: string): Promise<string> {
    try {
      const rows = await this.deps.db.query<{ text: string | null }>(
        `SELECT payload->>'text' AS text FROM run_events
          WHERE run_id = $1 AND type = 'text.snapshot'
          ORDER BY seq DESC LIMIT 1`,
        [runId],
      );
      return rows[0]?.text ?? '';
    } catch {
      return '';
    }
  }
}
