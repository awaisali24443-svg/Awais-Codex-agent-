/**
 * Run routes, including the live stream.
 *
 * ## How the stream stays correct
 *
 * The hard case is a client that connects *while* a run is producing events.
 * A naive "read history, then subscribe" loses whatever lands in between. The
 * fix is to subscribe first and read second:
 *
 *   1. subscribe, buffering everything the bus publishes
 *   2. read the durable history from (Last-Event-ID, +∞), paging until a
 *      short page proves we are caught up — there is no replay cap that
 *      silently skips the tail of a long run
 *   3. flush the buffer, then go live; the final empty-check and the switch
 *      to live happen in the same tick, so the bus cannot slip past both
 *      paths
 *
 * Buffered *transient* events are dropped, not flushed. They carry no sequence
 * number and no identity, so replaying them after a snapshot would double the
 * text on screen; the next snapshot carries the complete value anyway. Deltas
 * are decoration — losing a fraction of a second of animation costs nothing,
 * losing text would not be acceptable.
 *
 * ## Backpressure
 *
 * Durable frames go through a bounded outbound queue. Replay waits for the
 * socket to drain instead of piling frames into memory; a client that stalls
 * past the deadline, or a live client whose queue exceeds the byte cap, is
 * disconnected. That is safe rather than lossy: durable events are in the
 * database, and EventSource reconnects with Last-Event-ID pointing at the
 * last frame it actually received, so replay resumes exactly there.
 *
 * ## Why the stream can end by itself
 *
 * The executor appends the terminal event *before* flipping the run's status,
 * so observing a terminal status proves the whole log is readable. That is what
 * makes it safe to drain, send `end`, and close without racing the last event.
 * Ordered, gap-free sequences make the replay idempotent: any event the client
 * already has is skipped by `seq <= maxSeq`.
 *
 * ## Errors
 *
 * Express 4 does not catch async handler rejections, so every handler here is
 * wrapped: a throw becomes a 500 JSON response (or, once SSE headers are out,
 * an `event: error` frame plus a clean close with heartbeat and subscription
 * torn down) instead of a hung socket.
 */
import { Router, type Request, type Response } from 'express';

import type { AppConfig } from '../config.js';
import { appendEvent, type Db } from '../db.js';
import type { EventBus, StreamEvent } from '../events.js';
import type { RunExecutor } from '../executor.js';
import { budgetSnapshot } from '../budget.js';
import { listArtifacts } from '../artifacts.js';
import { acceptRun } from '../accept.js';
import {
  TERMINAL_STATUSES,
  getActiveRun,
  getRun,
  listConversations,
  listMessages,
  listRuns,
  readEvents,
  type RunStatus,
} from '../runs.js';

export interface RunRouteDeps {
  db: Db;
  bus: EventBus;
  executor: RunExecutor;
  config: AppConfig;
}

const MAX_PROMPT_CHARS = 8_000;
/** Durable history is read in pages of this size until a short page. */
const REPLAY_PAGE_EVENTS = 500;
/**
 * Safety bound for the JSON event list on GET /runs/:id. Past this the
 * response says so (`truncated`/`nextAfter`) instead of silently dropping
 * the tail; the SSE stream has no such bound because it pages with
 * backpressure.
 */
const MAX_EVENTS_RESPONSE = 100_000;
/** Above this many unflushed bytes a client is too slow to receive decoration. */
const TRANSIENT_BACKPRESSURE_BYTES = 512 * 1024;
/** Replay pauses while more than this is queued/in the socket buffer. */
const REPLAY_HIGH_WATER_BYTES = 512 * 1024;
/** Hard cap on queued outbound bytes for a live client; past it, reconnect. */
const MAX_OUTBOUND_BYTES = 4 * 1024 * 1024;
/** Cap on durable events buffered while replaying (they are also in the DB). */
const MAX_BUFFERED_EVENTS = 10_000;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** A replay client that makes no drain progress for this long is dropped. */
const DRAIN_STALL_MS = 30_000;
const HEARTBEAT_MS = 15_000;
/** run_events.seq is a Postgres integer; never hand the DB a bigger cursor. */
const MAX_SEQ = 2_147_483_647;

const TERMINAL_EVENT_TYPES = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/**
 * Wrap an async handler so a rejection becomes a response instead of a hung
 * socket (Express 4 predates promise-aware routing). The error body matches
 * the app-level handler's shape and never leaks the internal message.
 */
function handle(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => void {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => {
      console.error(
        `[runs] ${req.method} ${req.path} failed:`,
        err instanceof Error ? err.message : String(err),
      );
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error' });
      } else if (!res.writableEnded) {
        // Headers are out (SSE): the stream handler normally cleans up after
        // itself, but never leave a socket hanging on an unexpected throw.
        try {
          res.end();
        } catch {
          /* socket already gone */
        }
      }
    });
  };
}

function sseFrame(event: StreamEvent): string {
  // `id` is omitted for transient events on purpose: Last-Event-ID must only
  // ever point at a durable position, or a reconnect would replay from a
  // sequence number that does not exist in the database.
  const lines: string[] = [];
  if (event.seq !== undefined) lines.push(`id: ${event.seq}`);
  lines.push(`event: ${event.type}`);
  lines.push(`data: ${JSON.stringify(event.payload)}`);
  return `${lines.join('\n')}\n\n`;
}

/** Parse one cursor value; anything unusable means "from the beginning". */
function parseSeq(raw: unknown): number {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string' && typeof candidate !== 'number') return 0;
  if (typeof candidate === 'string' && candidate.trim() === '') return 0;
  const parsed = Number(candidate);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Math.floor(parsed), MAX_SEQ);
}

/**
 * Stream resume cursor. A fresh connect uses ?after=; EventSource's own
 * reconnect re-sends the original URL (with its now-stale ?after=) plus a
 * Last-Event-ID header. Taking the max of the two is the monotonic reading:
 * never resend an event either cursor says the client already has.
 */
function resumeFrom(req: Request): number {
  return Math.max(parseSeq(req.headers['last-event-id']), parseSeq(req.query.after));
}

/**
 * Cursor for the JSON event list. Last-Event-ID is an SSE mechanism; a plain
 * GET must not have its history silently filtered by a stray header, so only
 * the explicit ?after= counts here.
 */
function afterFrom(req: Request): number {
  return parseSeq(req.query.after);
}

/**
 * Parse a ?limit= into a safe integer in [1, max]. NaN, Infinity, fractions
 * and negatives must never reach Postgres (a float/NaN LIMIT errors or
 * misbehaves depending on driver); garbage falls back to the default.
 */
function parseLimit(raw: unknown, fallback: number, max: number): number {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (candidate === undefined) return fallback;
  const parsed = Number(candidate);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.floor(parsed), 1), max);
}

/** Slice by code point so a surrogate pair is never split in half. */
function sliceSafe(text: string, maxCodePoints: number): string {
  const points = Array.from(text);
  return points.length <= maxCodePoints ? text : points.slice(0, maxCodePoints).join('');
}

function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createRunRoutes(deps: RunRouteDeps): Router {
  const { db, bus, executor, config } = deps;
  const router = Router();

  // ---- create a run -------------------------------------------------------

  router.post(
    '/runs',
    handle(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as {
        prompt?: unknown;
        kind?: unknown;
        conversationId?: unknown;
        fresh?: unknown;
      };
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';

      if (!prompt) {
        res.status(400).json({ error: 'prompt_required', message: 'prompt must be a non-empty string' });
        return;
      }
      if (prompt.length > MAX_PROMPT_CHARS) {
        res.status(413).json({
          error: 'prompt_too_long',
          message: `prompt is ${prompt.length} characters; the limit is ${MAX_PROMPT_CHARS}`,
        });
        return;
      }
      if (body.fresh !== undefined && typeof body.fresh !== 'boolean') {
        res.status(400).json({ error: 'invalid_fresh', message: 'fresh must be a boolean' });
        return;
      }

      let conversationId: string | null = null;
      if (body.conversationId !== undefined && body.conversationId !== null) {
        if (
          typeof body.conversationId !== 'string' ||
          body.conversationId.trim() === '' ||
          body.conversationId.length > 200
        ) {
          res.status(400).json({
            error: 'invalid_conversation_id',
            message: 'conversationId must be a non-empty string',
          });
          return;
        }
        conversationId = body.conversationId;
        // An unknown conversation is a client error (404), not an FK 500
        // from deep inside run creation.
        const found = await db.query('SELECT id FROM conversations WHERE id = $1', [conversationId]);
        if (found.length === 0) {
          res.status(404).json({ error: 'conversation_not_found' });
          return;
        }
      }

      // This is the web route, so the kind — and therefore the budget bucket
      // it spends from — is derived from the channel, never from the body.
      // Accepting a caller-supplied kind:'whatsapp'|'api' let a web caller
      // spend (and starve) another channel's daily budget.
      let result;
      try {
        result = await acceptRun(
          { db, executor, config },
          { prompt, kind: 'chat', conversationId, fresh: body.fresh === true },
        );
      } catch (err) {
        // Conversation deleted between the check above and the insert.
        if ((err as { code?: string })?.code === '23503') {
          res.status(404).json({ error: 'conversation_not_found' });
          return;
        }
        throw err;
      }

      if (!result.ok && result.reason === 'in_progress') {
        res.status(409).json({
          error: 'run_in_progress',
          message: `"${sliceSafe(result.active.prompt, 80)}" is already running`,
          activeRunId: result.active.id,
        });
        return;
      }

      if (!result.ok) {
        res.status(429).json({
          error: 'daily_budget_exceeded',
          message: result.message,
          used: result.used,
          limit: result.limit,
          resetsAt: result.resetsAt,
        });
        return;
      }

      res.status(201).json({
        run: result.run,
        budget: { bucket: result.bucket, remaining: result.remaining, limit: config.dailyRunBudget },
      });
    }),
  );

  // ---- read ---------------------------------------------------------------

  router.get(
    '/runs',
    handle(async (req: Request, res: Response) => {
      res.json({ runs: await listRuns(db, parseLimit(req.query.limit, 25, 200)) });
    }),
  );

  // Declared before /runs/:id so "active" is not swallowed as an id.
  router.get(
    '/runs/active',
    handle(async (_req: Request, res: Response) => {
      const run = await getActiveRun(db);
      res.json({ run, streaming: run ? executor.isRunning(run.id) : false });
    }),
  );

  router.get(
    '/runs/:id',
    handle(async (req: Request, res: Response) => {
      const run = await getRun(db, req.params.id);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }

      // Page the whole log past any single-page cap; if the safety bound is
      // ever hit, say so with a cursor instead of silently truncating.
      const events: Awaited<ReturnType<typeof readEvents>> = [];
      let cursor = afterFrom(req);
      let truncated = false;
      for (;;) {
        const page = await readEvents(db, run.id, cursor, REPLAY_PAGE_EVENTS);
        events.push(...page);
        if (page.length > 0) cursor = page[page.length - 1].seq;
        if (page.length < REPLAY_PAGE_EVENTS) break;
        if (events.length >= MAX_EVENTS_RESPONSE) {
          truncated = true;
          break;
        }
      }

      const artifacts = await listArtifacts(db, run.id);
      res.json({
        run,
        events,
        truncated,
        nextAfter: cursor,
        streaming: executor.isRunning(run.id),
        artifacts: artifacts.map((artifact) => ({
          id: artifact.id,
          name: artifact.name,
          path: artifact.path,
          mime: artifact.mime,
          size: artifact.size,
          downloadUrl: `/api/artifacts/${artifact.id}/download`,
        })),
      });
    }),
  );

  router.post(
    '/runs/:id/cancel',
    handle(async (req: Request, res: Response) => {
      const run = await getRun(db, req.params.id);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      if (isTerminal(run.status)) {
        res.json({ ok: true, alreadyFinished: true, status: run.status });
        return;
      }

      const signalled = executor.cancel(run.id);
      if (signalled || executor.isRunning(run.id)) {
        // The executor owns this run and will settle it (terminal event +
        // status + publish). isRunning with signalled=false means an abort
        // is already in flight — settling here too would double-close it.
        res.json({ ok: true, signalled });
        return;
      }

      // No executor is attached (the process that owned this run is gone).
      // Close it here so it stops blocking new missions — but conditionally:
      // the run may have completed since the check above, and overwriting a
      // terminal status (with no terminal event) corrupts the record and
      // hangs live watchers. The advisory lock is the same one appendEvent
      // takes, so this serialises against the executor's finishRun: whoever
      // commits first wins, and the loser observes the terminal status.
      const payload = {
        status: 'cancelled',
        errorType: 'orphaned',
        errorMessage: 'Cancelled while no executor was attached',
      };
      const seq = await db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [run.id]);
        const rows = await tx.query<{ status: RunStatus }>(
          'SELECT status FROM runs WHERE id = $1 FOR UPDATE',
          [run.id],
        );
        if (rows.length === 0 || isTerminal(rows[0].status)) return null;
        const allocated = await appendEvent(tx, run.id, 'run.cancelled', payload);
        const updated = await tx.query(
          `UPDATE runs
              SET status = 'cancelled',
                  error_type = $2,
                  error_message = $3,
                  finished_at = now()
            WHERE id = $1 AND status IN ('queued', 'running', 'paused')
            RETURNING id`,
          [run.id, payload.errorType, payload.errorMessage],
        );
        // The row lock makes this unreachable, but if it ever happened the
        // throw rolls back the event too — never publish a phantom terminal.
        if (updated.length === 0) throw new Error(`cancel: run ${run.id} changed under lock`);
        return allocated;
      });

      if (seq === null) {
        // Lost the race: report the terminal state that actually won.
        const current = await getRun(db, run.id);
        if (!current) {
          res.status(404).json({ error: 'run_not_found' });
          return;
        }
        res.json({ ok: true, alreadyFinished: true, status: current.status });
        return;
      }

      // Publish after commit so SSE/relay watchers end now, not on timeout.
      bus.publish(run.id, { seq, type: 'run.cancelled', payload });
      res.json({ ok: true, signalled: false, status: 'cancelled' });
    }),
  );

  // ---- the live stream ----------------------------------------------------

  router.get(
    '/runs/:id/stream',
    handle(async (req: Request, res: Response) => {
      const run = await getRun(db, req.params.id);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }

      const from = resumeFrom(req);

      // Stream state. `stopped` = no new events accepted, heartbeat and
      // subscription torn down (the queued tail may still be flushing).
      // `destroyed` = socket is gone or being dropped; queue discarded.
      let stopped = false;
      let destroyed = false;
      let live = false;
      let maxSeq = from;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: () => void = () => {};

      interface QueuedFrame {
        frame: string;
        bytes: number;
        endAfter: boolean;
      }
      const queue: QueuedFrame[] = [];
      let queueBytes = 0;
      let waitingDrain = false;

      const buffered: StreamEvent[] = [];
      let bufferedBytes = 0;
      let bufferedOverflow = false;

      const teardown = (): void => {
        if (heartbeat !== null) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        unsubscribe();
      };

      /** Client vanished or socket errored: drop everything, quietly. */
      const cleanup = (): void => {
        if (destroyed) return;
        stopped = true;
        destroyed = true;
        teardown();
        queue.length = 0;
        queueBytes = 0;
        buffered.length = 0;
        bufferedBytes = 0;
      };

      /**
       * Client is too slow to keep up. Destroying the socket forces an
       * EventSource reconnect, which resumes from Last-Event-ID — durable
       * events are replayed from the DB, so nothing is silently lost, and
       * memory stays bounded on a small instance.
       */
      const overflow = (): void => {
        if (destroyed) return;
        cleanup();
        try {
          res.destroy();
        } catch {
          /* already gone */
        }
      };

      const pump = (): void => {
        if (destroyed || waitingDrain) return;
        while (queue.length > 0) {
          const item = queue.shift() as QueuedFrame;
          queueBytes -= item.bytes;
          let flushed: boolean;
          try {
            flushed = res.write(item.frame);
          } catch {
            cleanup();
            return;
          }
          if (item.endAfter) {
            stopped = true;
            destroyed = true;
            teardown();
            queue.length = 0;
            queueBytes = 0;
            try {
              res.end();
            } catch {
              /* already gone */
            }
            return;
          }
          if (!flushed) {
            waitingDrain = true;
            res.once('drain', () => {
              waitingDrain = false;
              pump();
            });
            return;
          }
        }
      };

      const enqueue = (frame: string, opts: { force?: boolean; endAfter?: boolean } = {}): boolean => {
        if (destroyed) return false;
        if (stopped && !opts.force) return false;
        const bytes = Buffer.byteLength(frame);
        if (!opts.force && queue.length > 0 && queueBytes + bytes > MAX_OUTBOUND_BYTES) {
          overflow();
          return false;
        }
        queue.push({ frame, bytes, endAfter: opts.endAfter === true });
        queueBytes += bytes;
        pump();
        return true;
      };

      /** Terminal: flush what is queued, send `end`, close. Idempotent. */
      const finish = (): void => {
        if (stopped || destroyed) return;
        stopped = true;
        teardown();
        enqueue('event: end\ndata: {}\n\n', { force: true, endAfter: true });
      };

      /** Failure after headers: tell the client, then close so it reconnects. */
      const failStream = (err: unknown): void => {
        console.error(
          `[runs] stream for ${run.id} failed:`,
          err instanceof Error ? err.message : String(err),
        );
        if (destroyed) return;
        stopped = true;
        destroyed = true;
        teardown();
        queue.length = 0;
        queueBytes = 0;
        try {
          if (!res.writableEnded) {
            res.write('event: error\ndata: {"error":"stream_failed"}\n\n');
            res.end();
          }
        } catch {
          /* socket already gone */
        }
      };

      const send = (event: StreamEvent): boolean => {
        if (stopped || destroyed) return false;
        if (event.seq !== undefined) {
          if (event.seq <= maxSeq) return true; // already replayed
          maxSeq = event.seq;
        } else if (
          queueBytes > TRANSIENT_BACKPRESSURE_BYTES ||
          res.writableLength > TRANSIENT_BACKPRESSURE_BYTES
        ) {
          // The client is behind. Dropping decoration keeps memory bounded;
          // the next durable snapshot repairs the display.
          return true;
        }
        const sent = enqueue(sseFrame(event));
        if (sent && event.seq !== undefined && TERMINAL_EVENT_TYPES.has(event.type)) finish();
        return sent;
      };

      /**
       * Replay must not outrun the socket: wait until the queue and the
       * socket buffer drain below the high-water mark. A client that makes
       * no progress for DRAIN_STALL_MS is dropped to reconnect/resume.
       */
      const waitForSpace = async (): Promise<boolean> => {
        const deadline = Date.now() + DRAIN_STALL_MS;
        while (!stopped && !destroyed) {
          if (queueBytes <= REPLAY_HIGH_WATER_BYTES && res.writableLength <= REPLAY_HIGH_WATER_BYTES) {
            return true;
          }
          if (Date.now() >= deadline) {
            overflow();
            return false;
          }
          await sleep(25);
        }
        return false;
      };

      // Client disconnect can race setup: register teardown before
      // subscribing so a close during setup still unsubscribes.
      res.on('close', cleanup);
      res.on('error', cleanup);

      // 1. Subscribe before reading history and before sending headers,
      //    buffering durable
      //    events. Transient events during replay are decoration: drop them
      //    rather than buffer, the next snapshot covers the display.
      try {
        unsubscribe = bus.subscribe(run.id, (event) => {
          if (stopped || destroyed) return;
          if (live) {
            send(event);
            return;
          }
          if (event.seq === undefined || event.seq <= maxSeq) return;
          const approxBytes =
            Buffer.byteLength(JSON.stringify(event.payload)) + event.type.length + 32;
          if (
            buffered.length >= MAX_BUFFERED_EVENTS ||
            bufferedBytes + approxBytes > MAX_BUFFERED_BYTES
          ) {
            // Durable events live in the DB: drop the buffer and re-page from
            // maxSeq after the current pass instead of growing without bound
            // or silently skipping anything.
            buffered.length = 0;
            bufferedBytes = 0;
            bufferedOverflow = true;
            return;
          }
          buffered.push(event);
          bufferedBytes += approxBytes;
        });
      } catch (err) {
        // Listener cap (events.ts RangeError): headers are not out yet, so
        // this is a clean retryable 503, not a half-open SSE stream or 500.
        // Durable events are in the DB; a later reconnect replays them.
        cleanup();
        if (err instanceof RangeError) {
          res.setHeader('Retry-After', '5');
          res.status(503).json({ error: 'too_many_stream_listeners' });
          return;
        }
        throw err;
      }

      try {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          // no-transform stops proxies re-chunking the body; X-Accel-Buffering
          // covers nginx-style buffering in front of the app on Render.
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        });
        res.write(': stream open\n\n');
        res.flushHeaders();

        heartbeat = setInterval(() => {
          if (stopped || destroyed) return;
          // Skip when backpressured: a ping must never add to a full buffer.
          if (queueBytes > 0 || res.writableLength > TRANSIENT_BACKPRESSURE_BYTES) return;
          try {
            // A comment frame keeps intermediaries from treating the stream
            // as idle.
            res.write(': ping\n\n');
          } catch {
            cleanup();
          }
        }, HEARTBEAT_MS);
        heartbeat.unref?.();

        // 2. Replay the durable history, paging until caught up. Then flush
        //    what the bus delivered meanwhile (arrivals during the flush
        //    append to the same buffer and are consumed in order). If the
        //    buffer overflowed, loop back and re-page from maxSeq — the DB
        //    is the source of truth, so nothing is skipped.
        for (;;) {
          let cursor = maxSeq;
          for (;;) {
            if (stopped || destroyed) break;
            const page = await readEvents(db, run.id, cursor, REPLAY_PAGE_EVENTS);
            for (const event of page) {
              if (!(await waitForSpace())) break;
              send({ seq: event.seq, type: event.type, payload: event.payload });
              if (stopped || destroyed) break;
            }
            if (page.length > 0) cursor = page[page.length - 1].seq;
            if (page.length < REPLAY_PAGE_EVENTS || stopped || destroyed) break;
          }

          let index = 0;
          while (index < buffered.length && !stopped && !destroyed) {
            const event = buffered[index];
            index += 1;
            if (!(await waitForSpace())) break;
            send(event);
          }
          // Consume only what was flushed; arrivals during the flush that
          // were not reached stay for the next pass.
          if (index > 0) {
            buffered.splice(0, index);
            bufferedBytes = buffered.reduce(
              (sum, event) =>
                sum + Buffer.byteLength(JSON.stringify(event.payload)) + event.type.length + 32,
              0,
            );
          }

          if (stopped || destroyed) break;
          if (!bufferedOverflow && buffered.length === 0) {
            // 3. Go live. No await between the empty-check and this switch,
            //    so the bus cannot deliver into a gap.
            live = true;
            break;
          }
          bufferedOverflow = false;
        }

        // 4. If the run is already over, say so rather than holding a dead
        //    stream open until the browser times it out. (A terminal event
        //    published after this check still arrives via the subscription.)
        if (!stopped && !destroyed) {
          const current = await getRun(db, run.id);
          if (current && isTerminal(current.status)) finish();
          else if (!current) failStream(new Error(`run ${run.id} vanished mid-stream`));
        }
      } catch (err) {
        // Any failure after subscribe — DB error mid-replay included — must
        // tear down heartbeat + subscription and close, never hang.
        if (res.headersSent) failStream(err);
        else {
          cleanup();
          throw err;
        }
      }
    }),
  );

  // ---- budget & history ---------------------------------------------------

  router.get(
    '/budget',
    handle(async (_req: Request, res: Response) => {
      const snapshot = await budgetSnapshot(db, ['web', 'whatsapp', 'api'], config.dailyRunBudget);
      res.json({ buckets: snapshot, limit: config.dailyRunBudget });
    }),
  );

  router.get(
    '/conversations',
    handle(async (req: Request, res: Response) => {
      res.json({
        conversations: await listConversations(db, parseLimit(req.query.limit, 50, 200)),
      });
    }),
  );

  router.get(
    '/conversations/:id/messages',
    handle(async (req: Request, res: Response) => {
      const found = await db.query('SELECT id FROM conversations WHERE id = $1', [req.params.id]);
      if (found.length === 0) {
        res.status(404).json({ error: 'conversation_not_found' });
        return;
      }
      res.json({
        messages: await listMessages(db, req.params.id, parseLimit(req.query.limit, 200, 500)),
      });
    }),
  );

  return router;
}
