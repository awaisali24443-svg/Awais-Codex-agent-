/**
 * The WhatsApp poll loop.
 *
 * One long poll per agent, forever, with a cursor that is only advanced once
 * the batch it covers is durable. The rules this file exists to keep:
 *
 *   NOTHING IS LOST
 *     Every message in a batch is written to `wa_updates` before the cursor
 *     moves and before anything is marked read (marking read deletes it from
 *     the platform's buffer). A crash after that point is recovered from the
 *     stored rows by reconcile()/the in-loop sweep, not from the platform.
 *     A task that arrives while another is running is queued in
 *     `wa_updates` (left unprocessed) and started when the slot frees —
 *     never replied-to-and-dropped.
 *
 *   NOTHING IS DONE TWICE
 *     `wa_updates.wamid` is unique, so replays converge on "already
 *     recorded". A run is bound to its message with retries; if binding
 *     still fails, the run id is written into the row's `error` column and
 *     the run is watched anyway, and a replay that finds no `run_id` first
 *     looks for the unattached WhatsApp run its prompt already created
 *     before it would ever start a second one.
 *
 *   ONE POLLER, RESTARTABLE
 *     A second poll for the same agent replaces the first (409); the loop
 *     backs off (every wait floored and capped) and keeps trying. Each
 *     start gets a fresh AbortController, and stop() awaits the actual
 *     loop exit before returning, so a restart can never run two loops.
 *
 *   ONLY THE OWNER, ONLY TEXT TASKS
 *     The platform agent has exactly one recipient — its creator. Senders
 *     are checked against `allowedSenders` when configured, otherwise the
 *     first sender ever recorded is bound (trust-on-first-use) and later
 *     senders are refused silently. Prompts are capped like the web path.
 *     Logs carry ids, types and lengths — never message text or profile
 *     names.
 *
 *   POLLING IS NOT WORK
 *     The web app is the place to watch a task. This loop acknowledges,
 *     hands the run to a detached relay, and goes straight back to polling,
 *     so a ten-minute task never blocks the next message. A relay that
 *     detaches (run outlived its watch window) is re-checked on a timer
 *     until the outcome can be delivered in-process.
 */
import { createHash } from 'node:crypto';

import type { AppConfig } from '../config.js';
import { appendEvent, type Db } from '../db.js';
import type { EventBus } from '../events.js';
import type { RunExecutor } from '../executor.js';
import type { AcceptInput, AcceptResult } from '../accept.js';
import { remainingRuns } from '../accept.js';
import { TERMINAL_STATUSES, getActiveRun, getRun, type Run } from '../runs.js';
import { WhatsAppError, type InboundMessage, type WhatsAppClient } from './api.js';
import { relayRun } from './relay.js';
import type { WhatsAppSender } from './sender.js';
import {
  attachRun,
  countUnprocessed,
  latestWhatsappConversation,
  loadCursor,
  markProcessed,
  noteError,
  recordMessage,
  resetCursor,
  saveCursor,
  type RecordedMessage,
} from './store.js';

export type PollerState = 'disabled' | 'running' | 'error';

export interface PollerHealth {
  state: PollerState;
  /**
   * Why polling is not happening, in words. `disabled` on its own cannot tell
   * "switched off on purpose" from "the key was deleted", and those need
   * different fixes.
   */
  detail?: string | null;
  agentId: string | null;
  offset: number | null;
  lastPollAt: string | null;
  lastError: string | null;
  /** Messages handled since boot, and replayed ones skipped. */
  handled: number;
  duplicates: number;
  receipts: number;
  /** Runs currently being watched for their answer. */
  watching: number;
}

export const DISABLED_HEALTH: PollerHealth = {
  state: 'disabled',
  agentId: null,
  offset: null,
  lastPollAt: null,
  lastError: null,
  handled: 0,
  duplicates: 0,
  receipts: 0,
  watching: 0,
};

export interface PollerDeps {
  db: Db;
  bus: EventBus;
  client: WhatsAppClient;
  sender: WhatsAppSender;
  executor: RunExecutor;
  config: AppConfig;
  /** Same acceptance path the web UI uses — one set of rules, two channels. */
  accept: (input: AcceptInput) => Promise<AcceptResult>;
  log?: (message: string, level?: 'info' | 'warn' | 'error') => void;
  now?: () => number;
  /** Seconds to hold each poll open (platform max: 25). */
  pollTimeoutSeconds?: number;
  /**
   * Floor on the gap between two polls.
   *
   * A real long poll already takes 25 seconds, so this normally never applies.
   * It bites when the platform answers *instantly* — a 204 that comes straight
   * back, or a proxy closing the connection — and without it the loop would
   * hammer the endpoint at ~60 requests a minute against a documented cap of 15
   * and earn a 429 for its trouble. Four seconds keeps us comfortably under.
   */
  minPollIntervalMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Test hook: how long to wait after a 409 before polling again. */
  replacedBackoffMs?: number;
  /**
   * Senders (`user:<id>`) allowed to command the agent. When unset/empty the
   * first sender ever recorded is bound and everyone else is refused.
   */
  allowedSenders?: readonly string[];
  /** Prompt length cap, matching the web path. Default 8,000. */
  maxPromptChars?: number;
  /** How often a detached relay's run is re-checked. Default 60s. */
  detachedRecheckMs?: number;
}

const HELP = [
  'Send me a task and I will run it on the agent.',
  '',
  '/status — what is running right now',
  '/cancel — stop the current task',
  '/new <task> — start a fresh sandbox, with no memory of before',
  '/help — this message',
].join('\n');

/** The only slash-words that are commands; anything else is a task prompt. */
const COMMANDS = new Set(['help', 'start', 'new', 'status', 'cancel']);

/** Sentinel cursor owner until the platform first names its agent. */
const UNKNOWN_AGENT = 'unknown';
/** Hard ceiling for any single backoff wait, whatever the platform asks. */
const HARD_BACKOFF_CAP_MS = 300_000;
/** Failed handling attempts (spaced by backoff) before a row is given up on. */
const MAX_HANDLE_ATTEMPTS = 12;
/** Rows one reconcile() will work through before leaving the rest queued. */
const RECONCILE_MAX_ROWS = 200;
/** Rows one in-loop sweep will work through. */
const SWEEP_MAX_ROWS = 25;
const DRAIN_BATCH = 25;

type HandleOutcome = 'done' | 'queued' | 'failed' | 'duplicate';

/** A poll that reached the platform but left part of its batch unfinished. */
class PartialPollError extends Error {
  constructor(readonly failures: number) {
    super(`${failures} message(s) in the batch could not be finished; they stay queued for retry`);
    this.name = 'PartialPollError';
  }
}

function truncate(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

/** Single-line, length-capped error text: safe for logs and health output. */
function safeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length <= 200 ? clean : `${clean.slice(0, 199)}…`;
}

/** Short, non-reversible tag for a sender id, for privacy-safe logs. */
function senderTag(from: string): string {
  return createHash('sha256').update(from).digest('hex').slice(0, 8);
}

function shortId(id: string): string {
  return id.length <= 24 ? id : `${id.slice(0, 23)}…`;
}

function formatElapsed(startedAt: string, now: number): string {
  const ms = now - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** A finite, in-range millisecond value, or the fallback. */
function saneMs(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

interface BackoffConfig {
  min: number;
  max: number;
  replaced: number;
}

/**
 * How long to wait after a failure. Every wait is floored at `min` (a
 * `Retry-After: 0` must not turn into a hammer) and capped at `max` (an auth
 * failure or a huge Retry-After must not park the poller for minutes past
 * what the operator configured). The explicit 409 wait is honoured but
 * still hard-capped.
 */
function planBackoff(err: unknown, attempt: number, cfg: BackoffConfig): number {
  const clamp = (ms: number): number =>
    Math.min(cfg.max, Math.max(cfg.min, Number.isFinite(ms) ? ms : cfg.min));
  if (err instanceof WhatsAppError) {
    switch (err.kind) {
      case 'poll_replaced':
        return Math.min(HARD_BACKOFF_CAP_MS, Math.max(cfg.min, cfg.replaced));
      case 'auth':
      case 'forbidden':
        // A bad token will not fix itself in seconds; a redeploy will. The
        // operator's max backoff is still the ceiling.
        return clamp(300_000);
      case 'rate_limited':
        return clamp(err.retryAfterMs ?? 5_000);
      case 'invalid':
      case 'not_found':
        return clamp(60_000);
      default:
        break;
    }
  }
  return clamp(cfg.min * 2 ** Math.min(Math.max(attempt, 0), 10));
}

/** Shape-check an inbound/stored message; null means poison, skip it. */
function validateMessage(raw: unknown, fallbackId?: string): InboundMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === 'string' && m.id ? m.id : fallbackId;
  const from = typeof m.from === 'string' && m.from ? m.from : null;
  const type = typeof m.type === 'string' && m.type ? m.type : null;
  if (!id || !from || !type) return null;
  if (type === 'text' && typeof m.text !== 'string') return null;
  return {
    id,
    from,
    timestamp: typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? m.timestamp : null,
    type,
    text: typeof m.text === 'string' ? m.text : '',
    contextId: typeof m.contextId === 'string' ? m.contextId : null,
    profileName: typeof m.profileName === 'string' ? m.profileName : null,
  };
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export class WhatsAppPoller {
  private desiredRunning = false;
  private running = false;
  private stopping = false;
  private state: PollerState = 'disabled';
  private cursor: { agentId: string; offset: string } | null = null;
  /**
   * The stored cursor proved foreign to the sequence now answering (the
   * platform's next_offset regressed below it — a replaced token's new
   * agent, or a reset sequence). While set, polls go to the head instead of
   * reloading the stored cursor, and the next cursor save force-resets the
   * row (`resetCursor`) instead of taking the monotonic maximum, which
   * would resurrect the foreign offset. Cleared once that save lands.
   */
  private cursorRebaseline = false;
  private agentId: string | null = null;
  private lastPollAt: number | null = null;
  private lastError: string | null = null;
  private failures = 0;
  private handled = 0;
  private duplicates = 0;
  private receipts = 0;
  private abort = new AbortController();
  private generation = 0;
  private currentLoop: { generation: number; done: Promise<void> } | null = null;
  private readonly wakers = new Set<() => void>();
  /** wamids currently inside handleInternal — one handler per message. */
  private readonly handling = new Set<string>();
  /** wamids whose run a relay is currently watching. */
  private readonly watched = new Set<string>();
  /** Detached/failed relays waiting for their re-check timer. */
  private readonly detachedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** wamids already told "your task is queued" — don't repeat it per sweep. */
  private readonly busyNotified = new Set<string>();
  /** Per-message failure count + earliest retry time (poison isolation). */
  private readonly attempts = new Map<string, { count: number; nextAt: number }>();
  /** Consecutive record failures per wamid (cursor poison isolation). */
  private readonly recordFailures = new Map<string, number>();
  private boundSender: string | null = null;
  private drainActive = false;
  private drainChain: Promise<unknown> = Promise.resolve();
  private readonly log: (message: string, level?: 'info' | 'warn' | 'error') => void;
  private readonly now: () => number;
  private readonly backoff: BackoffConfig;
  private readonly minPollIntervalMs: number;
  private readonly pollTimeoutSeconds: number;
  private readonly maxPromptChars: number;
  private readonly detachedRecheckMs: number;

  constructor(private readonly deps: PollerDeps) {
    this.log = deps.log ?? ((message, level = 'info') => console.log(message));
    this.now = deps.now ?? Date.now;
    const min = saneMs(deps.minBackoffMs, 2_000, 0, HARD_BACKOFF_CAP_MS);
    const max = Math.max(min, saneMs(deps.maxBackoffMs, 60_000, 0, HARD_BACKOFF_CAP_MS));
    this.backoff = {
      min,
      max,
      replaced: saneMs(deps.replacedBackoffMs, 60_000, 0, HARD_BACKOFF_CAP_MS),
    };
    this.minPollIntervalMs = saneMs(deps.minPollIntervalMs, 4_000, 0, HARD_BACKOFF_CAP_MS);
    this.pollTimeoutSeconds = saneMs(deps.pollTimeoutSeconds, 25, 0, 25);
    this.maxPromptChars = Math.floor(saneMs(deps.maxPromptChars, 8_000, 1, 1_000_000));
    this.detachedRecheckMs = saneMs(deps.detachedRecheckMs, 60_000, 1_000, HARD_BACKOFF_CAP_MS);
  }

  get isRunning(): boolean {
    return this.running;
  }

  health(): PollerHealth {
    return {
      state: this.state,
      detail: null,
      agentId: this.agentId ?? (this.cursor?.agentId !== UNKNOWN_AGENT ? this.cursor?.agentId : null) ?? null,
      offset: this.cursor ? Number(this.cursor.offset) : null,
      lastPollAt: this.lastPollAt ? new Date(this.lastPollAt).toISOString() : null,
      lastError: this.lastError,
      handled: this.handled,
      duplicates: this.duplicates,
      receipts: this.receipts,
      watching: this.watched.size,
    };
  }

  start(): void {
    this.desiredRunning = true;
    // A loop is alive (possibly mid-stop): it relaunches itself on exit if
    // running is still desired, so two loops can never overlap.
    if (this.currentLoop) return;
    this.launch();
  }

  private launch(): void {
    const generation = ++this.generation;
    // Fresh controller per start: reusing an aborted one would make every
    // poll of the restarted loop fail instantly while reporting "running".
    this.abort = new AbortController();
    this.stopping = false;
    this.running = true;
    this.state = 'running';
    const done = this.loop(generation, this.abort).catch((err: unknown) => {
      this.log(`[wa] poll loop died: ${safeError(err)}`, 'error');
    });
    this.currentLoop = { generation, done };
    void done.finally(() => {
      if (this.currentLoop?.generation === generation) this.currentLoop = null;
      if (this.desiredRunning) {
        this.launch();
      } else if (generation === this.generation) {
        this.running = false;
        this.state = 'disabled';
      }
    });
    this.log('[wa] poller started');
  }

  /**
   * Stop polling, aborting a long poll in flight rather than waiting it out.
   *
   * Awaits the loop's actual exit — `timeoutMs` only controls when a warning
   * is logged. Returning while the loop is still alive is how two pollers
   * end up fighting over one agent (409s) and double-starting tasks.
   */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.desiredRunning = false;
    for (const timer of this.detachedTimers.values()) clearTimeout(timer);
    this.detachedTimers.clear();

    const loop = this.currentLoop;
    if (!loop) {
      this.running = false;
      this.state = 'disabled';
      return;
    }
    this.stopping = true;
    this.abort.abort();
    for (const wake of [...this.wakers]) wake();

    const warn = setTimeout(() => {
      this.log('[wa] poller stop is taking longer than expected; still waiting for the loop to exit', 'warn');
    }, Math.max(0, timeoutMs));
    warn.unref?.();
    try {
      await loop.done;
    } finally {
      clearTimeout(warn);
    }
    // A start() that raced this stop relaunches in the loop's finally; only
    // report stopped when nothing took over.
    if (!this.currentLoop) {
      this.running = false;
      this.state = 'disabled';
      this.log('[wa] poller stopped');
    }
  }

  /**
   * Finish whatever the last process was doing when it died.
   *
   * Runs at boot, after orphans have been closed. A row whose `processed_at`
   * is still NULL is a message the user has not been told about yet: either
   * its run never started (handle it now, from the stored payload — the
   * platform's buffer may already have forgotten it), or it started and died
   * with the process (send the outcome). Drains in batches up to a cap;
   * each row is isolated so one poisoned payload cannot starve the rest.
   * Returns how many rows were attempted.
   */
  async reconcile(): Promise<number> {
    const run = this.drainChain.then(async () => {
      while (this.drainActive) await delay(25);
      this.drainActive = true;
      try {
        return await this.drain(RECONCILE_MAX_ROWS, false);
      } finally {
        this.drainActive = false;
      }
    });
    this.drainChain = run.catch(() => undefined);
    return run;
  }

  /**
   * In-loop retry of unprocessed rows: queued tasks whose slot may have
   * freed, and failed handling whose backoff has elapsed. Skips rows a
   * relay is watching or whose detached re-check timer is pending.
   */
  private async sweep(): Promise<number> {
    if (this.drainActive) return 0;
    this.drainActive = true;
    try {
      return await this.drain(SWEEP_MAX_ROWS, true);
    } catch (err) {
      this.log(`[wa] retry sweep failed: ${safeError(err)}`, 'error');
      return 0;
    } finally {
      this.drainActive = false;
    }
  }

  private async drain(maxRows: number, respectBackoff: boolean): Promise<number> {
    const attempted = new Set<string>();
    let total = 0;

    while (total < maxRows) {
      const exclusions = [
        ...attempted,
        ...this.watched,
        ...this.handling,
        ...(respectBackoff ? [...this.detachedTimers.keys()] : []),
      ].slice(0, 500);
      const fetchLimit = respectBackoff ? 100 : DRAIN_BATCH;
      const where =
        exclusions.length > 0
          ? `AND wamid NOT IN (${exclusions.map((_, i) => `$${i + 2}`).join(', ')})`
          : '';
      const rows = await this.deps.db.query<{
        wamid: string;
        payload: unknown;
        run_id: string | null;
        error: string | null;
      }>(
        `SELECT wamid, payload, run_id, error
           FROM wa_updates
          WHERE processed_at IS NULL ${where}
          ORDER BY received_at ASC, wamid ASC
          LIMIT $1`,
        [fetchLimit, ...exclusions],
      );

      const now = this.now();
      const batch = rows
        .filter((row) => {
          if (!respectBackoff) return true;
          const attempt = this.attempts.get(row.wamid);
          return !attempt || attempt.nextAt <= now;
        })
        .slice(0, maxRows - total);
      if (batch.length === 0) break;

      for (const row of batch) {
        attempted.add(row.wamid);
        total += 1;
        try {
          await this.processStoredRow(row);
        } catch (err) {
          // One poisoned row must not crash reconcile or starve the rest.
          this.log(`[wa] could not reconcile ${shortId(row.wamid)}: ${safeError(err)}`, 'error');
          await noteError(this.deps.db, row.wamid, safeError(err)).catch(() => undefined);
          await this.noteAttemptFailure(row.wamid);
        }
      }
    }

    if (total >= maxRows) {
      this.log(`[wa] reconcile cap of ${maxRows} rows reached; the rest stay queued`, 'warn');
    }
    return total;
  }

  private async processStoredRow(row: {
    wamid: string;
    payload: unknown;
    run_id: string | null;
    error: string | null;
  }): Promise<void> {
    const message = validateMessage(row.payload, row.wamid);
    if (!message) {
      this.log(`[wa] stored payload for ${shortId(row.wamid)} is malformed; dropping it`, 'error');
      await markProcessed(this.deps.db, row.wamid, 'malformed stored payload');
      this.attempts.delete(row.wamid);
      return;
    }

    if (row.run_id) {
      const run = await getRun(this.deps.db, row.run_id);
      if (!run) {
        await markProcessed(this.deps.db, row.wamid, 'run vanished');
        return;
      }
      this.watch(run, row.wamid);
      return;
    }

    // attachRun failed after the run was created: startTask left the run id
    // in the error column precisely so this path can resume, not restart.
    const orphanRunId = row.error?.match(/\brun=([A-Za-z0-9_-]+)/)?.[1];
    if (orphanRunId) {
      const run = await getRun(this.deps.db, orphanRunId);
      if (run) {
        await this.attachWithRetry(row.wamid, run.id);
        this.watch(run, row.wamid);
        return;
      }
    }

    const outcome = await this.handleInternal(message, { replay: true });
    if (outcome === 'failed') {
      await this.noteAttemptFailure(row.wamid);
    } else {
      this.attempts.delete(row.wamid);
    }
  }

  /**
   * One poll. Throws on failure; the loop decides how long to wait. A batch
   * that only partly finished throws PartialPollError after handling what
   * it could, so failure backoff is not reset by a half-broken batch; the
   * unfinished rows stay unprocessed for the sweep.
   */
  async pollOnce(): Promise<'updates' | 'empty'> {
    if (this.abort.signal.aborted && !this.currentLoop) {
      // Manual poll after a stop: don't inherit the aborted controller.
      this.abort = new AbortController();
      this.stopping = false;
    }
    return this.pollOnceInternal(this.abort.signal);
  }

  private async pollOnceInternal(signal: AbortSignal): Promise<'updates' | 'empty'> {
    if (!this.cursor && !this.cursorRebaseline) {
      const stored = await loadCursor(this.deps.db);
      if (stored && /^\d+$/.test(stored.offset)) this.cursor = stored;
    }

    // A deployment with no stored cursor deliberately starts at the head: the
    // platform can replay 30 days of backlog, and answering all of it would
    // burn the day's quota on tasks the operator has long forgotten.
    const offset = this.cursor?.offset ?? null;

    let updates;
    try {
      updates = await this.deps.client.getUpdates({
        offset,
        timeoutSeconds: this.pollTimeoutSeconds,
        signal,
      });
    } catch (err) {
      // The stored offset belongs to a different sequence than the one now
      // answering: a replaced token's new agent (the lifecycle rebuilds this
      // poller, but the sole stored cursor is still the old agent's), or the
      // platform reset its sequence. The client refuses the regressed batch;
      // retrying the same offset would fail identically forever and report
      // `error` while a healthy connection sits unused. Re-baseline instead:
      // drop the foreign cursor and poll the head once, in this same cycle.
      // Messages in the refused batch are the new sequence's backlog below
      // its head — the same trade a first-ever run makes starting at head.
      if (
        offset === null ||
        !(err instanceof WhatsAppError) ||
        err.reason !== 'offset_regressed'
      ) {
        throw err;
      }
      this.log(
        '[wa] stored poll offset is foreign to the current agent; re-baselining at the head',
        'warn',
      );
      this.cursor = null;
      this.agentId = null;
      this.cursorRebaseline = true;
      updates = await this.deps.client.getUpdates({
        offset: null,
        timeoutSeconds: this.pollTimeoutSeconds,
        signal,
      });
    }
    this.lastPollAt = this.now();

    if (!updates) return 'empty'; // 204: no next_offset, so the same offset again

    for (const status of updates.statuses) {
      this.receipts += 1;
      this.log(`[wa] receipt ${truncate(String(status.status), 32)}`);
    }

    let partialFailures = 0;
    if (updates.dropped > 0) {
      this.log(`[wa] platform batch contained ${updates.dropped} malformed entr${updates.dropped === 1 ? 'y' : 'ies'}; skipped`, 'warn');
    }

    // Which agent's sequence this offset belongs to. Updates that carry no
    // agent id still advance a cursor (under the sentinel, or the known
    // agent) — otherwise the next poll re-reads the head and messages in
    // between are skipped.
    const effectiveAgent = updates.agentId ?? this.cursor?.agentId ?? this.agentId ?? UNKNOWN_AGENT;
    const agentChanged =
      updates.agentId !== null &&
      this.cursor !== null &&
      this.cursor.agentId !== UNKNOWN_AGENT &&
      this.cursor.agentId !== updates.agentId;
    if (agentChanged) {
      // A different agent behind the same token: its offsets are its own, so
      // this batch (already fetched) is handled and the cursor lands on the
      // new agent's next offset rather than resuming a foreign sequence.
      this.log('[wa] agent changed; starting the new agent at its head', 'warn');
    }

    const nextOffsetValid = /^\d+$/.test(updates.nextOffset);
    let targetOffset = updates.nextOffset;
    if (
      nextOffsetValid &&
      !agentChanged &&
      this.cursor &&
      effectiveAgent === this.cursor.agentId &&
      BigInt(targetOffset) < BigInt(this.cursor.offset)
    ) {
      // Offsets never regress for one agent; a smaller value is a platform
      // or proxy glitch, and saving it would replay or skip unpredictably.
      // The real client refuses such a batch before it reaches here (and
      // pollOnceInternal re-baselines on that refusal); this guards any
      // other client implementation feeding the poller.
      this.log('[wa] platform offset regressed; keeping the stored cursor', 'warn');
      targetOffset = this.cursor.offset;
    }
    if (!nextOffsetValid) {
      partialFailures += 1;
      this.log('[wa] platform sent an invalid next_offset; cursor not advanced', 'error');
    }

    // Record the whole batch before the cursor moves or anything is handled:
    // after this point a crash is recovered from wa_updates, so advancing
    // the cursor can no longer lose an unrecorded message.
    const entries: Array<{ message: InboundMessage; recorded: RecordedMessage }> = [];
    const seenInBatch = new Set<string>();
    let cursorBlocked = !nextOffsetValid;
    for (const raw of updates.messages) {
      const message = validateMessage(raw);
      if (!message) {
        // Poison entry: isolate it, but let the cursor move past it.
        partialFailures += 1;
        this.log('[wa] skipping a malformed inbound message', 'error');
        continue;
      }
      if (seenInBatch.has(message.id)) {
        this.duplicates += 1;
        continue;
      }
      seenInBatch.add(message.id);
      try {
        const recorded = await recordMessage(this.deps.db, message);
        this.recordFailures.delete(message.id);
        entries.push({ message, recorded });
      } catch (err) {
        partialFailures += 1;
        const failures = (this.recordFailures.get(message.id) ?? 0) + 1;
        this.recordFailures.set(message.id, failures);
        this.log(`[wa] could not record ${shortId(message.id)}: ${safeError(err)}`, 'error');
        if (failures < 3) {
          // Hold the cursor so the platform replays this message; recorded
          // siblings are absorbed by the wamid key on replay.
          cursorBlocked = true;
        } else {
          this.log(`[wa] giving up recording ${shortId(message.id)} after ${failures} attempts`, 'error');
          this.recordFailures.delete(message.id);
        }
      }
    }

    if (!cursorBlocked) {
      try {
        // A re-baseline (foreign stored offset) or an agent change adopts
        // the answering sequence's own next_offset even when it is below
        // the stored row: the monotonic save would return the foreign
        // offset and resurrect the regression on the next poll.
        const storedOffset =
          this.cursorRebaseline || agentChanged
            ? await resetCursor(this.deps.db, effectiveAgent, targetOffset)
            : await saveCursor(this.deps.db, effectiveAgent, targetOffset);
        this.cursor = { agentId: effectiveAgent, offset: storedOffset };
        this.cursorRebaseline = false;
        if (updates.agentId) this.agentId = updates.agentId;
      } catch (err) {
        // Messages are durable; the next poll replays them as duplicates and
        // retries the cursor save. Do not pretend the cursor moved.
        partialFailures += 1;
        this.log(`[wa] could not save the poll cursor: ${safeError(err)}`, 'error');
      }
    }

    for (const { message, recorded } of entries) {
      try {
        const outcome = await this.handleInternal(message, { preRecorded: recorded });
        if (outcome === 'failed') {
          partialFailures += 1;
          await this.noteAttemptFailure(message.id);
        } else {
          this.attempts.delete(message.id);
        }
      } catch (err) {
        // One bad message must not stall the rest of the batch. It stays
        // unprocessed and the sweep retries it with backoff.
        partialFailures += 1;
        this.log(`[wa] failed to handle ${shortId(message.id)}: ${safeError(err)}`, 'error');
        await noteError(this.deps.db, message.id, safeError(err)).catch(() => undefined);
        await this.noteAttemptFailure(message.id);
      }
    }

    if (partialFailures > 0) throw new PartialPollError(partialFailures);
    return 'updates';
  }

  private async loop(generation: number, controller: AbortController): Promise<void> {
    const alive = (): boolean =>
      !this.stopping && generation === this.generation && this.desiredRunning;

    while (alive()) {
      const startedAt = this.now();
      let wait = 0;
      let reachedPlatform = false;
      try {
        await this.pollOnceInternal(controller.signal);
        reachedPlatform = true;
        // Only a fully clean poll resets failure backoff.
        this.failures = 0;
        this.lastError = null;
        this.state = 'running';
        wait = Math.max(0, this.minPollIntervalMs - (this.now() - startedAt));
      } catch (err) {
        if (!alive() || (err instanceof WhatsAppError && err.kind === 'aborted')) break;
        // A partial batch still proves we hold the poll; its unfinished
        // rows are sweep work, not a reason to skip the sweep.
        reachedPlatform = err instanceof PartialPollError;
        this.failures += 1;
        this.state = 'error';
        this.lastError = safeError(err);
        wait = planBackoff(err, this.failures - 1, this.backoff);
        const kind = err instanceof WhatsAppError ? err.kind : 'unknown';
        const hint =
          kind === 'poll_replaced'
            ? ' — another poller is using this agent; is a second instance or a local run still up?'
            : '';
        this.log(`[wa] poll failed (${kind}): ${safeError(err)}${hint}`, 'error');
      }

      if (!alive()) break;
      if (reachedPlatform) await this.sweep();
      if (wait > 0 && alive()) await this.sleep(wait, generation);
    }
  }

  private sleep(ms: number, generation: number): Promise<void> {
    if (ms <= 0 || this.stopping || generation !== this.generation) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref?.();
      this.wakers.add(wake);
    });
  }

  // ---- handling -----------------------------------------------------------

  async handleMessage(message: InboundMessage, options: { replay?: boolean } = {}): Promise<void> {
    await this.handleInternal(message, options);
  }

  private async handleInternal(
    message: InboundMessage,
    options: { replay?: boolean; preRecorded?: RecordedMessage } = {},
  ): Promise<HandleOutcome> {
    if (this.handling.has(message.id)) return 'duplicate';
    this.handling.add(message.id);
    try {
      let recorded = options.preRecorded ?? (await recordMessage(this.deps.db, message));

      if (!recorded.fresh) {
        this.duplicates += 1;
        // Re-read: the snapshot may predate a sibling handler in this batch.
        const rows = await this.deps.db.query<{
          run_id: string | null;
          processed_at: Date | string | null;
        }>('SELECT run_id, processed_at FROM wa_updates WHERE wamid = $1', [message.id]);
        if (rows[0]) {
          recorded = {
            fresh: false,
            runId: rows[0].run_id,
            processedAt: rows[0].processed_at
              ? new Date(rows[0].processed_at).toISOString()
              : null,
          };
        }
        if (recorded.processedAt) return 'duplicate';
        if (recorded.runId) {
          // A run exists but the user was never told the outcome: watch it
          // (deduplicated) instead of starting another task.
          const run = await getRun(this.deps.db, recorded.runId);
          if (!run) {
            await markProcessed(this.deps.db, message.id, 'run vanished');
            return 'done';
          }
          this.watch(run, message.id);
          return 'done';
        }
        if (!options.replay) {
          this.log(`[wa] recovering ${shortId(message.id)} from an interrupted start`);
        }
      }

      if (!(await this.isAuthorized(message))) {
        this.log(`[wa] refusing a message from an unauthorized sender (${senderTag(message.from)})`, 'warn');
        await markProcessed(this.deps.db, message.id, 'unauthorized sender').catch(() => undefined);
        return 'done';
      }

      const text = (message.text ?? '').trim();
      if (!text) {
        const kind = truncate(message.type.replace(/[^a-z0-9_-]/gi, ''), 32) || 'unknown';
        this.log(`[wa] inbound ${kind} is not text — asking for text`);
        const delivered = await this.reply(
          message,
          `I can only take tasks as text right now — this one arrived as ${kind}.`,
        );
        return delivered ? 'done' : 'failed';
      }

      // Type and length only: message text and profile names stay out of logs.
      this.log(`[wa] inbound text (${text.length} chars)`);

      const commandMatch = text.match(/^\/([a-z]+)(?=$|[\s])/i);
      const command = commandMatch?.[1]?.toLowerCase();
      if (command && COMMANDS.has(command)) {
        return await this.command(message, command, text, recorded.fresh);
      }
      // Any other leading slash (/etc/passwd is broken…) is a task prompt,
      // with its internal newlines preserved.
      return await this.startTask(message, text, false, recorded.fresh);
    } finally {
      this.handling.delete(message.id);
    }
  }

  /**
   * Sender authorization. An explicit allowlist wins; otherwise the first
   * sender ever recorded is bound (the platform agent's creator is its only
   * legitimate sender) and persisted implicitly via that first row.
   */
  private async isAuthorized(message: InboundMessage): Promise<boolean> {
    const allowed = (this.deps.allowedSenders ?? []).map((s) => s.trim()).filter(Boolean);
    if (allowed.length > 0) return allowed.includes(message.from);
    if (this.boundSender) return message.from === this.boundSender;

    try {
      const [earliest, current] = await Promise.all([
        this.deps.db.query<{ wamid: string; sender: string | null; received_at: Date | string }>(
          `SELECT wamid, payload->>'from' AS sender, received_at
             FROM wa_updates
            WHERE payload->>'from' IS NOT NULL AND payload->>'from' <> ''
            ORDER BY received_at ASC, wamid ASC
            LIMIT 1`,
        ),
        this.deps.db.query<{ received_at: Date | string }>(
          'SELECT received_at FROM wa_updates WHERE wamid = $1',
          [message.id],
        ),
      ]);
      const first = earliest[0];
      if (!first?.sender || first.wamid === message.id) {
        this.boundSender = message.from;
      } else if (
        current[0] &&
        new Date(first.received_at).getTime() < new Date(current[0].received_at).getTime()
      ) {
        this.boundSender = first.sender;
      } else {
        // Same-batch tie on received_at: the first message handled binds.
        this.boundSender = message.from;
      }
    } catch (err) {
      // The database is needed for everything else anyway; a lookup failure
      // here must not lock the owner out of their own agent.
      this.log(`[wa] sender binding lookup failed: ${safeError(err)}`, 'warn');
      this.boundSender = message.from;
    }
    return message.from === this.boundSender;
  }

  private async command(
    message: InboundMessage,
    command: string,
    text: string,
    isFreshMessage: boolean,
  ): Promise<HandleOutcome> {
    switch (command) {
      case 'help':
      case 'start': {
        const delivered = await this.reply(message, HELP);
        return delivered ? 'done' : 'failed';
      }
      case 'new': {
        // Strip only the command token and its separator; the task keeps
        // its internal newlines and indentation.
        const argument = text.replace(/^\/new(?=$|[\s])/i, '').trim();
        if (!argument) {
          const delivered = await this.reply(
            message,
            'Give me the task after /new, like:\n/new build me a landing page',
          );
          return delivered ? 'done' : 'failed';
        }
        return this.startTask(message, argument, true, isFreshMessage);
      }
      case 'status':
        return this.status(message);
      case 'cancel':
        return this.cancel(message);
      default:
        return 'done';
    }
  }

  private async status(message: InboundMessage): Promise<HandleOutcome> {
    const active = await getActiveRun(this.deps.db);
    const left = await remainingRuns({ db: this.deps.db, executor: this.deps.executor, config: this.deps.config }, 'whatsapp');

    if (!active) {
      const delivered = await this.reply(message, `Nothing is running.\n\nTasks left today: ${left}/${this.deps.config.dailyRunBudget}`);
      return delivered ? 'done' : 'failed';
    }

    const delivered = await this.reply(
      message,
      [
        `"${truncate(active.prompt, 160)}"`,
        `Status: ${active.status} (${formatElapsed(active.startedAt, this.now())})`,
        `Tasks left today: ${left}/${this.deps.config.dailyRunBudget}`,
        '',
        'Send /cancel to stop it.',
      ].join('\n'),
    );
    return delivered ? 'done' : 'failed';
  }

  private async cancel(message: InboundMessage): Promise<HandleOutcome> {
    const active = await getActiveRun(this.deps.db);
    if (!active) {
      const delivered = await this.reply(message, 'Nothing to cancel — no task is running.');
      return delivered ? 'done' : 'failed';
    }

    const signalled = this.deps.executor.cancel(active.id);
    if (signalled) {
      const delivered = await this.reply(message, `Stopping "${truncate(active.prompt, 100)}"…`);
      return delivered ? 'done' : 'failed';
    }

    // No executor attached: the process that owned it is gone. Close it
    // conditionally — it may have completed a millisecond ago, and a
    // completed run must never be flipped to cancelled — and publish the
    // terminal event so SSE/relay watchers do not hang.
    const errorMessage = 'Cancelled from WhatsApp while no executor was attached';
    let seq: number | null = null;
    await this.deps.db.transaction(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `UPDATE runs
            SET status = 'cancelled',
                error_type = 'orphaned',
                error_message = $2,
                finished_at = now()
          WHERE id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')
          RETURNING id`,
        [active.id, errorMessage],
      );
      if (rows[0]) {
        seq = await appendEvent(tx, active.id, 'run.cancelled', {
          status: 'cancelled',
          errorType: 'orphaned',
          errorMessage,
        });
      }
    });

    if (seq === null) {
      const fresh = await getRun(this.deps.db, active.id);
      const delivered = await this.reply(
        message,
        fresh
          ? `That task already finished (${fresh.status}) — nothing to cancel.`
          : 'Nothing to cancel — no task is running.',
      );
      return delivered ? 'done' : 'failed';
    }

    this.deps.bus.publish(active.id, {
      seq,
      type: 'run.cancelled',
      payload: { status: 'cancelled', errorType: 'orphaned', errorMessage },
    });
    const delivered = await this.reply(
      message,
      `Stopped "${truncate(active.prompt, 100)}" — it was already orphaned.`,
    );
    return delivered ? 'done' : 'failed';
  }

  private async startTask(
    message: InboundMessage,
    prompt: string,
    fresh: boolean,
    isFreshMessage: boolean,
  ): Promise<HandleOutcome> {
    if (prompt.length > this.maxPromptChars) {
      const delivered = await this.reply(
        message,
        `🚫 That task is ${prompt.length} characters; the limit is ${this.maxPromptChars}. Please shorten it and send it again.`,
      );
      return delivered ? 'done' : 'failed';
    }

    if (!isFreshMessage) {
      // Replay of a message whose first attempt may have created a run and
      // then died before attaching it. Resume that run instead of paying
      // for a second task.
      const recovered = await this.recoverUnattachedRun(message, prompt);
      if (recovered) {
        await this.attachWithRetry(message.id, recovered.id);
        await this.deps.sender.markRead(message.id, { typing: true }).catch(() => false);
        this.watch(recovered, message.id);
        return 'done';
      }
    }

    // One rolling thread per phone: a follow-up continues the previous sandbox,
    // so the agent still has the project open. `/new` opts out.
    const conversationId = fresh ? null : await latestWhatsappConversation(this.deps.db);
    const result = await this.deps.accept({ prompt, kind: 'whatsapp', fresh, conversationId });

    if (!result.ok && result.reason === 'in_progress') {
      // Queue, don't drop: the row stays unprocessed and the sweep starts
      // it when the active run finishes. Tell the user once, not per retry.
      await noteError(this.deps.db, message.id, 'queued: waiting for the active task').catch(
        () => undefined,
      );
      if (!this.busyNotified.has(message.id)) {
        const delivered = await this.reply(
          message,
          `⏳ I am still on this one:\n"${truncate(result.active.prompt, 140)}"\n\nYours is queued — I will start it as soon as this finishes. Send /status to check, or /cancel to stop the current one.`,
          { markProcessed: false },
        );
        if (delivered) this.busyNotified.add(message.id);
      }
      return 'queued';
    }

    if (!result.ok) {
      const delivered = await this.reply(
        message,
        `🚫 ${result.message}\n\nTasks left today: ${Math.max(0, result.limit - result.used)}/${result.limit}\nResets at ${result.resetsAt}.`,
      );
      if (!delivered) {
        // Terminal refusal: retrying would re-run accept() and mint another
        // closed budget run per attempt. Record the undelivered refusal and
        // stop here instead.
        await markProcessed(
          this.deps.db,
          message.id,
          'budget refusal could not be delivered',
        ).catch(() => undefined);
      }
      return 'done';
    }

    this.busyNotified.delete(message.id);

    // Bind the run to the message *before* the reply: if the process dies
    // between here and the acknowledgement, the retry finds the run and
    // resumes rather than starting a second task. If binding keeps failing,
    // leave the run id in the error column for reconcile and watch anyway —
    // the user still gets their answer from this process.
    const attached = await this.attachWithRetry(message.id, result.run.id);
    if (!attached) {
      this.log(`[wa] could not attach run ${result.run.id} to ${shortId(message.id)}`, 'error');
      await noteError(this.deps.db, message.id, `attach failed; run=${result.run.id}`).catch(
        () => undefined,
      );
    }

    // Only now is it safe to mark read — the message is durable, a run exists
    // for it, and nothing depends on the platform's buffer any more.
    await this.deps.sender.markRead(message.id, { typing: true }).catch(() => false);

    const ack = fresh
      ? `🆕 On it — "${truncate(result.run.prompt, 140)}"\n\nFresh sandbox: this task starts with no memory of earlier ones. I will reply here when it is done.`
      : `On it — "${truncate(result.run.prompt, 140)}"\n\nI will reply here when it is done. (${result.remaining} tasks left today)`;
    // Deliberately not marked processed here: "done" means the user has been
    // told the *outcome*, and that only happens when the relay sends the
    // closing message. Marking it on the acknowledgement would quietly lose
    // every answer if the process died while the task was still running.
    await this.reply(message, ack, { markProcessed: false });

    // Detached on purpose: watching a long task must not block the next poll,
    // and the relay writes the closing message itself.
    this.watch(result.run, message.id);
    return 'done';
  }

  /**
   * The run a previous attempt at this message already created, if any:
   * an unattached WhatsApp run with this exact prompt, started no earlier
   * than the message was recorded. The timestamp bound is what stops an
   * identical earlier task from being mistaken for this one.
   */
  private async recoverUnattachedRun(
    message: InboundMessage,
    prompt: string,
  ): Promise<Run | null> {
    try {
      const rows = await this.deps.db.query<{ id: string }>(
        `SELECT r.id
           FROM runs r
          WHERE r.kind = 'whatsapp'
            AND r.prompt = $1
            AND r.started_at >= (SELECT received_at FROM wa_updates WHERE wamid = $2)
            AND NOT EXISTS (SELECT 1 FROM wa_updates w WHERE w.run_id = r.id)
          ORDER BY r.started_at DESC
          LIMIT 1`,
        [prompt.trim(), message.id],
      );
      if (!rows[0]) return null;
      return await getRun(this.deps.db, rows[0].id);
    } catch (err) {
      this.log(`[wa] run recovery lookup failed: ${safeError(err)}`, 'warn');
      return null;
    }
  }

  private async attachWithRetry(wamid: string, runId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await attachRun(this.deps.db, wamid, runId);
      } catch (err) {
        if (attempt === 2) {
          this.log(`[wa] attachRun failed for ${shortId(wamid)}: ${safeError(err)}`, 'error');
          return false;
        }
        await delay(50 * (attempt + 1));
      }
    }
    return false;
  }

  /** Follow a run to its end and deliver the result, without blocking the loop. */
  private watch(run: Run, wamid: string): void {
    if (this.watched.has(wamid)) return;
    const timer = this.detachedTimers.get(wamid);
    if (timer) {
      clearTimeout(timer);
      this.detachedTimers.delete(wamid);
    }
    this.watched.add(wamid);
    void relayRun({ db: this.deps.db, bus: this.deps.bus, send: this.deps.sender }, run)
      .then(async (result) => {
        if (result.outcome === 'detached') {
          // Still running past the relay's watch window: re-check on a
          // timer so the answer is delivered in-process when it lands,
          // not only after the next restart.
          this.scheduleRecheck(wamid, run.id, 0);
          return;
        }
        let marked = false;
        for (let attempt = 0; attempt < 3 && !marked; attempt += 1) {
          try {
            await markProcessed(
              this.deps.db,
              wamid,
              result.outcome === 'failed' ? result.outcome : null,
            );
            marked = true;
          } catch (err) {
            if (attempt === 2) {
              this.log(`[wa] could not mark ${shortId(wamid)} processed: ${safeError(err)}`, 'error');
            } else {
              await delay(100 * (attempt + 1));
            }
          }
        }
        if (marked) {
          this.handled += 1;
          this.attempts.delete(wamid);
          this.busyNotified.delete(wamid);
        }
      })
      .catch((err: unknown) => {
        // The relay is supposed to never throw; if it does, re-check the run
        // rather than stranding the message until the next boot.
        this.log(`[wa] relay for ${run.id} failed: ${safeError(err)}`, 'error');
        this.scheduleRecheck(wamid, run.id, 1);
      })
      .finally(() => {
        this.watched.delete(wamid);
        // A finished run frees the single-task slot: start anything queued.
        if (this.desiredRunning && this.currentLoop) void this.sweep();
      });
  }

  private scheduleRecheck(wamid: string, runId: string, failures: number): void {
    if (this.detachedTimers.has(wamid) || !this.desiredRunning) return;
    const timer = setTimeout(() => {
      this.detachedTimers.delete(wamid);
      void (async () => {
        try {
          const rows = await this.deps.db.query<{ processed_at: Date | string | null }>(
            'SELECT processed_at FROM wa_updates WHERE wamid = $1',
            [wamid],
          );
          if (!rows[0] || rows[0].processed_at) return;
          const run = await getRun(this.deps.db, runId);
          if (!run) {
            await markProcessed(this.deps.db, wamid, 'run vanished').catch(() => undefined);
            return;
          }
          if (TERMINAL_STATUSES.includes(run.status)) {
            this.watch(run, wamid);
            return;
          }
          this.scheduleRecheck(wamid, runId, 0);
        } catch (err) {
          this.log(`[wa] detached re-check for ${shortId(wamid)} failed: ${safeError(err)}`, 'error');
          if (failures < 10) this.scheduleRecheck(wamid, runId, failures + 1);
        }
      })();
    }, this.detachedRecheckMs);
    timer.unref?.();
    this.detachedTimers.set(wamid, timer);
  }

  private async reply(
    message: InboundMessage,
    text: string,
    options: { replyTo?: string | null; markProcessed?: boolean } = {},
  ): Promise<boolean> {
    const delivered = await this.deps.sender.send(text, {
      replyTo: options.replyTo === null ? null : message.id,
    });
    if (delivered && options.markProcessed !== false) {
      try {
        await markProcessed(this.deps.db, message.id, null);
      } catch (err) {
        // Delivered but not recorded: report failure so the sweep retries
        // (a duplicate reply beats a silently stranded row).
        this.log(`[wa] could not mark ${shortId(message.id)} processed: ${safeError(err)}`, 'error');
        return false;
      }
    } else if (!delivered && options.markProcessed !== false) {
      // Left unprocessed so the sweep tries again rather than going quiet.
      await noteError(this.deps.db, message.id, 'reply could not be delivered').catch(
        () => undefined,
      );
    }
    return delivered;
  }

  /**
   * Count a handling failure, schedule its retry with capped backoff, and
   * give up (marking the row processed with the reason) after a bounded
   * number of attempts so a poison row cannot retry forever.
   */
  private async noteAttemptFailure(wamid: string): Promise<void> {
    const count = (this.attempts.get(wamid)?.count ?? 0) + 1;
    if (count >= MAX_HANDLE_ATTEMPTS) {
      this.attempts.delete(wamid);
      this.log(`[wa] giving up on ${shortId(wamid)} after ${count} failed attempts`, 'error');
      await markProcessed(
        this.deps.db,
        wamid,
        `giving up after ${count} failed attempts`,
      ).catch(() => undefined);
      return;
    }
    const wait = Math.min(
      this.backoff.max,
      Math.max(this.backoff.min, this.backoff.min * 2 ** Math.min(count, 10)),
    );
    this.attempts.set(wamid, { count, nextAt: this.now() + wait });
  }

  /** Diagnostics for the boot log. */
  async pending(): Promise<number> {
    return countUnprocessed(this.deps.db);
  }
}
