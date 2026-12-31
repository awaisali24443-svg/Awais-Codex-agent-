/**
 * Run → phone.
 *
 * A task sent from WhatsApp is answered in the same chat: one "on it"
 * acknowledgement, optionally one progress line if the work is slow, then the
 * answer. The answer is read from Postgres rather than from memory, because the
 * terminal event is written before the status flips — so observing a terminal
 * status proves the whole output is already readable. That is also what makes
 * this safe across the case that matters on a free tier: the agent working for
 * ten minutes while nothing is watching.
 *
 * The relay never throws and its promise always resolves. A WhatsApp failure
 * must not affect the run, and the run is the thing that cannot be recreated.
 *
 * Delivery is part of the outcome: the caller marks the inbound message
 * processed on any terminal outcome, so a closing message the platform did
 * not accept must *not* resolve as completed/failed/cancelled. It resolves
 * `detached` with `delivered: false` instead, which leaves the message
 * unprocessed for the next boot's reconcile to deliver. Likewise a run that
 * outlives one watch segment is re-watched in-process — segment after
 * segment, re-checking the durable status each time — rather than being
 * abandoned until a reboot that may never come.
 */
import type { Db } from '../db.js';
import type { EventBus, StreamEvent } from '../events.js';
import { TERMINAL_STATUSES, getRun, readEvents } from '../runs.js';
import type { Run } from '../runs.js';
import type { WhatsAppSender } from './sender.js';
import { toWhatsAppText } from './format.js';

export interface RelayDeps {
  db: Db;
  bus: EventBus;
  send: WhatsAppSender;
  /** Send one "still working" line if the run is slower than this. */
  progressAfterMs?: number;
  /**
   * Length of one watch segment. When a segment expires the run is
   * re-checked and re-watched, not abandoned; this bounds how long a missed
   * terminal event can go unnoticed, not how long we watch in total.
   */
  maxWaitMs?: number;
  /** How often to re-check the durable status while watching. */
  statusPollMs?: number;
  /** Attempts to deliver the closing message before giving up to reconcile. */
  deliveryAttempts?: number;
  /** Base delay between delivery attempts (doubles each time, capped). */
  deliveryRetryMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type RelayOutcome = 'completed' | 'failed' | 'cancelled' | 'detached';

export interface RelayResult {
  /**
   * Terminal outcome only when the closing message was delivered. An
   * undelivered closing message resolves `detached` so the caller leaves
   * the inbound message unprocessed for redelivery.
   */
  outcome: RelayOutcome;
  text: string;
  /** True only when the platform accepted the closing message. */
  delivered: boolean;
}

const DEFAULT_PROGRESS_AFTER_MS = 90_000;
const DEFAULT_MAX_WAIT_MS = 45 * 60_000;
const DEFAULT_STATUS_POLL_MS = 30_000;
const DEFAULT_DELIVERY_ATTEMPTS = 4;
const DEFAULT_DELIVERY_RETRY_MS = 3_000;
const MAX_DELIVERY_RETRY_MS = 30_000;

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The last persisted full-text snapshot; the durable answer for a run. */
export async function finalTextOf(db: Db, runId: string): Promise<string> {
  const rows = await db.query<{ text: string | null }>(
    `SELECT payload->>'text' AS text
       FROM run_events
      WHERE run_id = $1 AND type = 'text.snapshot'
      ORDER BY seq DESC
      LIMIT 1`,
    [runId],
  );
  return rows[0]?.text ?? '';
}

/** Human-readable progress from the durable log, for the "still working" line. */
function milestoneFrom(event: StreamEvent): string | null {
  if (event.type === 'tool.call') {
    const name = String(event.payload.name ?? '').trim();
    return name ? `running \`${name}\`` : null;
  }
  if (event.type === 'log') {
    const message = String(event.payload.message ?? '').trim();
    return message ? message.slice(0, 160) : null;
  }
  return null;
}

function elapsed(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

/**
 * Compose the closing message for a terminal run.
 *
 * The agent answers in Markdown and WhatsApp does not speak it, so the answer
 * is converted on the way out (`format.ts`). Our own prefixes are plain text
 * and deliberately pass through untouched — converting them would be a no-op at
 * best and a mangled emoji-laden line at worst.
 */
export function closingMessage(
  outcome: RelayOutcome,
  text: string,
  errorMessage: string | null,
): string {
  const body = toWhatsAppText(text);
  switch (outcome) {
    case 'completed':
      // A mission can legitimately produce no prose (it built something and
      // said nothing), and an empty bubble is worse than saying so.
      return body || '✅ Done — the agent finished without a written answer.';
    case 'cancelled':
      return body ? `🛑 Cancelled. Partial answer:\n\n${body}` : '🛑 Cancelled.';
    case 'failed':
      return body
        ? `❌ Failed${errorMessage ? `: ${errorMessage}` : ''}\n\nPartial answer:\n\n${body}`
        : `❌ Failed${errorMessage ? `: ${errorMessage}` : ''}`;
    default:
      return body;
  }
}

/** Send without ever throwing: a sender that rejects is just a failed send. */
async function safeSend(
  deps: RelayDeps,
  text: string,
  options?: { previewUrl?: boolean },
): Promise<boolean> {
  try {
    return (await deps.send.send(text, options)) === true;
  } catch {
    return false;
  }
}

/**
 * Deliver the closing message, retrying transient platform failures with
 * backoff. The sender resumes a partially delivered multi-chunk message, so
 * a retry never duplicates chunks the platform already accepted.
 */
async function deliverClosing(deps: RelayDeps, message: string): Promise<boolean> {
  const attemptsRaw = deps.deliveryAttempts ?? DEFAULT_DELIVERY_ATTEMPTS;
  const attempts = Number.isFinite(attemptsRaw)
    ? Math.min(10, Math.max(1, Math.floor(attemptsRaw)))
    : DEFAULT_DELIVERY_ATTEMPTS;
  const baseMs = positiveMs(deps.deliveryRetryMs, DEFAULT_DELIVERY_RETRY_MS);
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await safeSend(deps, message)) return true;
    if (attempt < attempts) {
      try {
        await sleep(Math.min(MAX_DELIVERY_RETRY_MS, baseMs * 2 ** (attempt - 1)));
      } catch {
        // A broken sleep must not strand the delivery; retry immediately.
      }
    }
  }
  return false;
}

/**
 * Follow a run to its end and send the result.
 *
 * Called after the run exists, so the common case — a run that finishes in
 * milliseconds — is handled by the same code path as a slow one. Never
 * throws; every failure path resolves `detached`/`delivered: false` so the
 * inbound message stays unprocessed and reconcile can redeliver.
 */
export async function relayRun(deps: RelayDeps, run: Run): Promise<RelayResult> {
  const progressAfterMs =
    typeof deps.progressAfterMs === 'number' &&
    Number.isFinite(deps.progressAfterMs) &&
    deps.progressAfterMs >= 0
      ? deps.progressAfterMs
      : DEFAULT_PROGRESS_AFTER_MS;
  const maxWaitMs = positiveMs(deps.maxWaitMs, DEFAULT_MAX_WAIT_MS);
  const statusPollMs = Math.min(positiveMs(deps.statusPollMs, DEFAULT_STATUS_POLL_MS), maxWaitMs);

  let latest = '';
  try {
    const current = (await getRun(deps.db, run.id).catch(() => null)) ?? run;

    if (TERMINAL_STATUSES.includes(current.status)) {
      const text = await finalTextOf(deps.db, run.id).catch(() => '');
      const outcome = current.status as RelayOutcome;
      const delivered = await deliverClosing(
        deps,
        closingMessage(outcome, text, current.errorMessage),
      );
      if (delivered) await reportError(deps, current);
      return delivered
        ? { outcome, text, delivered: true }
        : { outcome: 'detached', text, delivered: false };
    }

    latest = (await finalTextOf(deps.db, run.id).catch(() => '')) || '';

    return await new Promise<RelayResult>((resolve) => {
      let settled = false;
      let finishing = false;
      let progressSent = false;
      let milestone: string | null = null;
      const startedAt = (deps.now ?? Date.now)();

      const settle = (result: RelayResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(progressTimer);
        clearInterval(pollTimer);
        try {
          unsubscribe();
        } catch {
          // Unsubscribe is best-effort; settling is not.
        }
        resolve(result);
      };

      const finish = async (outcome: RelayOutcome): Promise<void> => {
        if (settled || finishing) return;
        finishing = true;
        // Stop the timers/subscription up front so nothing re-enters while
        // delivery is in flight — but every step below is guarded, so this
        // promise resolves even if the DB read or the send rejects. (The
        // old code let a rejection here strand the relay forever.)
        clearTimeout(progressTimer);
        clearInterval(pollTimer);
        try {
          unsubscribe();
        } catch {
          // See settle().
        }
        try {
          const text = (await finalTextOf(deps.db, run.id).catch(() => '')) || latest;
          const finished = await getRun(deps.db, run.id).catch(() => null);
          // Trust the durable status over the event that woke us if they
          // disagree (e.g. cancel raced completion).
          const finalOutcome =
            finished && TERMINAL_STATUSES.includes(finished.status)
              ? (finished.status as RelayOutcome)
              : outcome;
          const delivered = await deliverClosing(
            deps,
            closingMessage(finalOutcome, text, finished?.errorMessage ?? run.errorMessage),
          );
          if (delivered) await reportError(deps, finished);
          settle(
            delivered
              ? { outcome: finalOutcome, text, delivered: true }
              : { outcome: 'detached', text, delivered: false },
          );
        } catch {
          settle({ outcome: 'detached', text: latest, delivered: false });
        }
      };

      let unsubscribe: () => void = () => {};
      try {
        unsubscribe = deps.bus.subscribe(run.id, (event) => {
          if (settled || finishing) return;
          try {
            if (event.type === 'text.snapshot' && typeof event.payload.text === 'string') {
              latest = event.payload.text;
              return;
            }
            const next = milestoneFrom(event);
            if (next) milestone = next;

            if (event.type === 'run.completed') void finish('completed');
            else if (event.type === 'run.cancelled') void finish('cancelled');
            else if (event.type === 'run.failed') void finish('failed');
          } catch {
            // A malformed event must not kill the watcher; the status poll
            // below still observes the durable terminal state.
          }
        });
      } catch {
        // No subscription (e.g. listener cap): fall back to polling the
        // durable status, which is the source of truth anyway.
        unsubscribe = () => {};
      }

      const progressTimer = setTimeout(() => {
        if (settled || finishing || progressSent) return;
        progressSent = true;
        const waited = elapsed((deps.now ?? Date.now)() - startedAt);
        const detail = milestone ? ` — ${milestone}` : '';
        void safeSend(deps, `⏳ Still working (${waited})${detail}.`, { previewUrl: false });
      }, progressAfterMs);
      progressTimer.unref?.();

      // Re-watch loop: every segment, re-check the durable status. This is
      // what delivers completion for runs that outlive a segment (the old
      // code resolved `detached` and nothing ever watched again in-process)
      // and also covers terminal transitions that published no event.
      const pollTimer = setInterval(() => {
        if (settled || finishing) return;
        void getRun(deps.db, run.id)
          .then((fresh) => {
            if (fresh && TERMINAL_STATUSES.includes(fresh.status)) {
              void finish(fresh.status as RelayOutcome);
            }
          })
          .catch(() => {
            // Transient DB failure: keep watching, next segment retries.
          });
      }, statusPollMs);
      pollTimer.unref?.();

      // A run cancelled between the status check and the subscribe would
      // never publish again, so re-check once the listener is attached.
      void getRun(deps.db, run.id)
        .then((fresh) => {
          if (fresh && TERMINAL_STATUSES.includes(fresh.status)) {
            void finish(fresh.status as RelayOutcome);
          }
        })
        .catch(() => {
          // The poll loop above covers a transient failure here.
        });
    });
  } catch {
    return { outcome: 'detached', text: latest, delivered: false };
  }
}

/**
 * Tell the phone when a run ended because of something worth fixing.
 * Best-effort only: the closing message already carried the failure, so a
 * lost hint must not hold the inbound message unprocessed.
 */
async function reportError(deps: RelayDeps, run: Run | null): Promise<void> {
  try {
    if (!run || run.status !== 'failed') return;
    const type = run.errorType ?? '';
    const notes: Record<string, string> = {
      quota_exceeded: 'The engine reports the daily quota is spent. Try again after the reset.',
      auth_failed: 'The engine key was rejected — check GEMINI_API_KEY on the server.',
      agent_unavailable: 'The configured agent id is not available to this key.',
      budget_exceeded: 'The daily task budget for today is used up.',
    };
    const note = notes[type];
    if (note) await safeSend(deps, `ℹ️ ${note}`);
  } catch {
    // Best-effort, see above.
  }
}

/** Events of a finished run, for the admin/debug path. */
export async function runTranscript(db: Db, runId: string, limit = 500): Promise<string> {
  const events = await readEvents(db, runId, 0, limit);
  return events.map((e) => `#${e.seq} ${e.type}`).join('\n');
}
