/**
 * Run repository.
 *
 * A run is one mission: a prompt, a lifecycle, and an append-only event log.
 * All the invariants live in the database (see migrations/001_init.sql):
 *
 *   - `runs_single_active_idx` makes "one mission at a time" impossible to
 *     violate, even if two requests arrive in the same millisecond
 *   - `run_events` is keyed (run_id, seq) so the log cannot have holes
 *   - events are appended with the sequence allocated inside the same
 *     transaction that holds the advisory lock, so no two writers can pick the
 *     same number
 *   - a run row is locked (`FOR UPDATE`) before any lifecycle transition, so
 *     the first terminal transition wins: a cancel racing a completion (or a
 *     retried finish) can never resurrect a finished run, append a second
 *     terminal event, or store a second assistant message
 */
import crypto from 'crypto';

import { appendEvent, type Db } from './db.js';

export type RunKind = 'chat' | 'whatsapp' | 'api';
export type RunStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type TerminalStatus = 'completed' | 'failed' | 'cancelled';

export const TERMINAL_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'cancelled'];

const ACTIVE_STATUSES: readonly RunStatus[] = ['queued', 'running', 'paused'];
const RUN_KINDS: readonly RunKind[] = ['chat', 'whatsapp', 'api'];

/**
 * Legal non-terminal transitions. Terminal statuses are reachable from any
 * active status; nothing is reachable from a terminal status, and a run never
 * moves backwards to `queued`.
 */
const ALLOWED_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  queued: ['running', 'paused', ...TERMINAL_STATUSES],
  running: ['paused', ...TERMINAL_STATUSES],
  paused: ['running', ...TERMINAL_STATUSES],
  completed: [],
  failed: [],
  cancelled: [],
};

export interface Run {
  id: string;
  conversationId: string | null;
  kind: RunKind;
  prompt: string;
  status: RunStatus;
  engine: string;
  /** Engine-side handles. The whole point of continuation: the agent keeps its
   *  sandbox and its memory of the mission across separate browser sessions. */
  interactionId: string | null;
  environmentId: string | null;
  /** Set when this mission continues the sandbox of an earlier one. */
  previousInteractionId: string | null;
  errorType: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface RunEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  at: string;
}

/** Thrown when the one-active-run rule rejects a new mission. */
export class RunConflictError extends Error {
  constructor(readonly activeRunId: string | null) {
    super(
      activeRunId
        ? `Another mission is already running (${activeRunId}); one at a time protects the daily quota`
        : 'Another mission is already active',
    );
    this.name = 'RunConflictError';
  }
}

/** Thrown when a caller names a conversation that does not exist. */
export class ConversationNotFoundError extends Error {
  constructor(readonly conversationId: string) {
    super(`Conversation not found: ${conversationId}`);
    this.name = 'ConversationNotFoundError';
  }
}

/** Thrown when a lifecycle operation names a run that does not exist. */
export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`Run not found: ${runId}`);
    this.name = 'RunNotFoundError';
  }
}

/**
 * Thrown when a *different* terminal outcome is attempted on a run that has
 * already finished. Retrying the same outcome is idempotent and does not
 * throw; trying to flip completed→cancelled (etc.) is a lost race, and the
 * caller must not report its own outcome as the recorded one.
 */
export class RunAlreadyTerminalError extends Error {
  constructor(
    readonly runId: string,
    readonly status: TerminalStatus,
    readonly attemptedStatus?: RunStatus,
  ) {
    super(
      attemptedStatus
        ? `Run ${runId} already finished as ${status}; cannot become ${attemptedStatus}`
        : `Run ${runId} already finished as ${status}`,
    );
    this.name = 'RunAlreadyTerminalError';
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

interface RunRow {
  id: string;
  conversation_id: string | null;
  kind: RunKind;
  prompt: string;
  status: RunStatus;
  engine: string;
  interaction_id: string | null;
  environment_id: string | null;
  previous_interaction_id: string | null;
  error_type: string | null;
  error_message: string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  // A malformed stored timestamp must not take down every read of the row.
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : null;
  return date.toISOString();
}

function mapRun(row: RunRow): Run {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    kind: row.kind,
    prompt: row.prompt,
    status: row.status,
    engine: row.engine,
    interactionId: row.interaction_id,
    environmentId: row.environment_id,
    previousInteractionId: row.previous_interaction_id,
    errorType: row.error_type,
    errorMessage: row.error_message,
    startedAt: toIso(row.started_at) as string,
    finishedAt: toIso(row.finished_at),
  };
}

const RUN_COLUMNS = `id, conversation_id, kind, prompt, status, engine,
                     interaction_id, environment_id, previous_interaction_id,
                     error_type, error_message, started_at, finished_at`;

/**
 * Normalise a caller-supplied limit. NaN (e.g. `Number(req.query.limit)` on
 * garbage) falls back to the default instead of reaching Postgres, floats are
 * truncated, and the result is clamped to [1, max].
 */
function clampLimit(limit: number, fallback: number, max: number): number {
  if (typeof limit !== 'number' || Number.isNaN(limit)) return fallback;
  if (limit === Number.POSITIVE_INFINITY) return max;
  if (limit === Number.NEGATIVE_INFINITY) return 1;
  return Math.min(Math.max(Math.trunc(limit), 1), max);
}

/** Normalise a sequence cursor the same way: never NaN/float/negative. */
function clampSeq(afterSeq: number): number {
  if (typeof afterSeq !== 'number' || !Number.isFinite(afterSeq)) return 0;
  return Math.max(Math.trunc(afterSeq), 0);
}

/** Token counts are non-negative integers or unknown — never NaN/Infinity. */
function sanitizeTokens(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

/** Blank engine handles are unknown handles, not continuable sandboxes. */
function sanitizeHandle(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function isTerminalStatus(status: RunStatus): status is TerminalStatus {
  return TERMINAL_STATUSES.includes(status);
}

interface PgErrorShape {
  code?: string;
  constraint?: string;
  message?: string;
}

/** A unique violation on `runs_single_active_idx`, as opposed to the primary key. */
function isActiveConflict(err: unknown): boolean {
  const e = err as PgErrorShape;
  if (e?.code !== '23505') return false;
  if (e.constraint) return e.constraint === 'runs_single_active_idx';
  return /runs_single_active_idx/.test(e.message ?? '');
}

/** A generated-id primary-key collision, which a fresh id can simply retry. */
function isIdCollision(err: unknown): boolean {
  const e = err as PgErrorShape;
  if (e?.code !== '23505') return false;
  if (e.constraint) return /_pkey$/.test(e.constraint);
  return /_pkey/.test(e.message ?? '');
}

/** The named conversation vanished between the existence check and the insert. */
function isConversationFkViolation(err: unknown): boolean {
  const e = err as PgErrorShape;
  if (e?.code !== '23503') return false;
  if (e.constraint) return /conversation_id/.test(e.constraint);
  return /conversation_id/.test(e.message ?? '');
}

export async function getActiveRun(db: Db): Promise<Run | null> {
  const rows = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs
      WHERE status IN ('queued', 'running', 'paused')
      ORDER BY started_at DESC, id DESC LIMIT 1`,
  );
  return rows[0] ? mapRun(rows[0]) : null;
}

export async function getRun(db: Db, id: string): Promise<Run | null> {
  const rows = await db.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = $1`, [id]);
  return rows[0] ? mapRun(rows[0]) : null;
}

export async function listRuns(db: Db, limit = 25): Promise<Run[]> {
  const rows = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs ORDER BY started_at DESC, id DESC LIMIT $1`,
    [clampLimit(limit, 25, 200)],
  );
  return rows.map(mapRun);
}

/** Slice by code point so a title can never end in half a surrogate pair. */
function titleFromPrompt(prompt: string): string {
  const collapsed = prompt.trim().replace(/\s+/g, ' ');
  return [...collapsed].slice(0, 72).join('') || 'New mission';
}

function conversationSource(source: RunKind): string {
  if (!RUN_KINDS.includes(source)) throw new Error(`createConversation: unknown source ${String(source)}`);
  return source === 'whatsapp' ? 'whatsapp' : source === 'api' ? 'api' : 'web';
}

/**
 * Create a conversation for the run to belong to.
 *
 * Titles are derived from the prompt so the sidebar has something human to show
 * without waiting for the model to summarise anything.
 */
export async function createConversation(
  db: Db,
  prompt: string,
  source: RunKind = 'chat',
): Promise<string> {
  if (typeof prompt !== 'string') throw new Error('createConversation: prompt must be a string');
  const title = titleFromPrompt(prompt);
  const sourceValue = conversationSource(source);
  for (let attempt = 0; ; attempt += 1) {
    const id = newId('cnv');
    try {
      await db.query('INSERT INTO conversations (id, title, source) VALUES ($1, $2, $3)', [
        id,
        title,
        sourceValue,
      ]);
      return id;
    } catch (err) {
      if (!isIdCollision(err) || attempt >= 2) throw err;
    }
  }
}

export interface Continuation {
  interactionId: string;
  environmentId: string | null;
}

/**
 * Find the sandbox this mission should continue.
 *
 * A follow-up message in the same conversation should reach the same agent with
 * its workspace and its memory intact — otherwise every message starts a fresh
 * sandbox and the agent forgets the project it was mid-way through building.
 *
 * Only a *completed* run qualifies. Continuing from a failed or cancelled one
 * would attach the new mission to a half-finished step.
 */
export async function resolveContinuation(
  db: Db,
  conversationId: string,
): Promise<Continuation | null> {
  const rows = await db.query<{ interaction_id: string; environment_id: string | null }>(
    `SELECT interaction_id, environment_id
       FROM runs
      WHERE conversation_id = $1
        AND status = 'completed'
        AND interaction_id IS NOT NULL
        AND interaction_id <> ''
      ORDER BY finished_at DESC NULLS LAST, started_at DESC, id DESC
      LIMIT 1`,
    [conversationId],
  );
  const row = rows[0];
  return row ? { interactionId: row.interaction_id, environmentId: row.environment_id } : null;
}

export interface CreateRunInput {
  prompt: string;
  kind?: RunKind;
  engine: string;
  conversationId?: string | null;
  /** Skip automatic continuation and start a fresh sandbox. */
  fresh?: boolean;
}

/**
 * Insert a queued run and its opening user message.
 *
 * The conversation (when one must be created), the run, and the user message
 * are written in a single transaction: a mission refused by the
 * one-active-run rule leaves no orphan empty conversation in the sidebar, and
 * a supplied conversation id is validated instead of surfacing as a foreign
 * key 500.
 *
 * @throws RunConflictError when another mission is already in flight.
 * @throws ConversationNotFoundError when `conversationId` names nothing.
 */
export async function createRun(db: Db, input: CreateRunInput): Promise<Run> {
  const kind: RunKind = input.kind ?? 'chat';
  if (!RUN_KINDS.includes(kind)) throw new Error(`createRun: unknown kind ${String(kind)}`);
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) {
    throw new Error('createRun: prompt is empty');
  }
  if (typeof input.engine !== 'string' || !input.engine.trim()) {
    throw new Error('createRun: engine is empty');
  }
  const prompt = input.prompt.trim();
  const suppliedConversationId =
    typeof input.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId
      : null;

  for (let attempt = 0; ; attempt += 1) {
    const id = newId('run');
    try {
      await db.transaction(async (tx) => {
        let conversationId = suppliedConversationId;
        if (conversationId) {
          const existing = await tx.query<{ id: string }>(
            'SELECT id FROM conversations WHERE id = $1',
            [conversationId],
          );
          if (!existing[0]) throw new ConversationNotFoundError(conversationId);
        } else {
          conversationId = newId('cnv');
          await tx.query('INSERT INTO conversations (id, title, source) VALUES ($1, $2, $3)', [
            conversationId,
            titleFromPrompt(prompt),
            conversationSource(kind),
          ]);
        }

        const continuation = input.fresh
          ? null
          : await resolveContinuation(tx, conversationId);

        await tx.query(
          `INSERT INTO runs (id, conversation_id, kind, prompt, status, engine,
                             previous_interaction_id, environment_id)
           VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7)`,
          [
            id,
            conversationId,
            kind,
            prompt,
            input.engine,
            continuation?.interactionId ?? null,
            continuation?.environmentId ?? null,
          ],
        );
        await tx.query(
          `INSERT INTO messages (id, conversation_id, run_id, role, content)
           VALUES ($1, $2, $3, 'user', $4)`,
          [newId('msg'), conversationId, id, prompt],
        );
        // Sidebar order is "most recently active first"; a new mission is
        // activity in its conversation even before the answer lands.
        await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [
          conversationId,
        ]);
      });
    } catch (err) {
      if (isActiveConflict(err)) {
        const active = await getActiveRun(db);
        throw new RunConflictError(active?.id ?? null);
      }
      if (suppliedConversationId && isConversationFkViolation(err)) {
        throw new ConversationNotFoundError(suppliedConversationId);
      }
      if (!isIdCollision(err) || attempt >= 2) throw err;
      continue;
    }

    const run = await getRun(db, id);
    if (!run) throw new Error(`createRun: run ${id} vanished immediately after insert`);
    return run;
  }
}

/**
 * Move a run to a new status, if the transition is still legal.
 *
 * The row is locked first, so this is the cancel/complete race arbiter at
 * this layer: whichever transition commits first wins, and every later
 * attempt — resurrecting a terminal run, flipping completed to cancelled,
 * moving backwards to `queued`, or repeating the current status — changes
 * nothing (no status overwrite, no error-field overwrite, no duplicate
 * terminal event). A terminal transition appends its `run.<status>` event in
 * the same transaction, so stream/relay watchers are never left hanging by
 * a status-only close (budget refusal, orphan cancel).
 *
 * @returns true when the transition was applied, false when it was refused
 *          (unknown run, already terminal, already in `status`, or an
 *          illegal backwards move). Previously returned void; callers that
 *          ignore the result are unaffected.
 */
export async function setRunStatus(
  db: Db,
  id: string,
  status: RunStatus,
  patch: { errorType?: string | null; errorMessage?: string | null } = {},
): Promise<boolean> {
  if (!ACTIVE_STATUSES.includes(status) && !isTerminalStatus(status)) {
    throw new Error(`setRunStatus: unknown status ${String(status)}`);
  }
  return db.transaction(async (tx) => {
    const rows = await tx.query<{ status: RunStatus; conversation_id: string | null }>(
      'SELECT status, conversation_id FROM runs WHERE id = $1 FOR UPDATE',
      [id],
    );
    const current = rows[0];
    if (!current) return false;
    if (current.status === status) return false;
    if (!ALLOWED_TRANSITIONS[current.status].includes(status)) return false;

    const terminal = isTerminalStatus(status);
    if (terminal) {
      await appendEvent(tx, id, `run.${status}`, {
        status,
        errorType: patch.errorType ?? null,
        errorMessage: patch.errorMessage ?? null,
      });
    }
    const updated = await tx.query<{ id: string }>(
      `UPDATE runs
          SET status = $2,
              error_type = COALESCE($3, error_type),
              error_message = COALESCE($4, error_message),
              finished_at = CASE WHEN $5 THEN now() ELSE NULL END
        WHERE id = $1
          AND status NOT IN ('completed', 'failed', 'cancelled')
        RETURNING id`,
      [id, status, patch.errorType ?? null, patch.errorMessage ?? null, terminal],
    );
    if (!updated[0]) return false;

    if (terminal && current.conversation_id) {
      await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [
        current.conversation_id,
      ]);
    }
    return true;
  });
}

function safePayload(payload: unknown): Record<string, unknown> {
  let value: unknown = payload;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  // PGlite and pg both hand back parsed jsonb, but a malformed stored payload
  // (string/number/array) must degrade to {} rather than crash replay or the UI.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export async function readEvents(
  db: Db,
  runId: string,
  afterSeq = 0,
  limit = 1000,
): Promise<RunEvent[]> {
  const rows = await db.query<{ seq: number; type: string; payload: unknown; at: Date | string }>(
    `SELECT seq, type, payload, at FROM run_events
      WHERE run_id = $1 AND seq > $2
      ORDER BY seq ASC LIMIT $3`,
    [runId, clampSeq(afterSeq), clampLimit(limit, 1000, 5000)],
  );
  return rows.map((row) => ({
    seq: Number.isFinite(Number(row.seq)) ? Number(row.seq) : 0,
    type: row.type,
    payload: safePayload(row.payload),
    at: toIso(row.at) as string,
  }));
}

export async function latestEventSeq(db: Db, runId: string): Promise<number> {
  const rows = await db.query<{ seq: number | null }>(
    'SELECT MAX(seq) AS seq FROM run_events WHERE run_id = $1',
    [runId],
  );
  const seq = Number(rows[0]?.seq ?? 0);
  return Number.isFinite(seq) ? seq : 0;
}

/**
 * Append one durable event and hand back its sequence number.
 *
 * Durable events are what a reconnecting client replays, so they are written
 * inside a transaction: the advisory lock in `appendEvent` is transaction
 * scoped, which both serialises concurrent writers and stays compatible with
 * PgBouncer's transaction pooling.
 *
 * The run row is share-locked first (finish/setRunStatus take it exclusively),
 * so an event either lands before the terminal event or is refused after it —
 * never appended behind `run.completed` where a replaying client that already
 * saw the terminal event would miss it.
 *
 * @throws RunNotFoundError for an unknown run.
 * @throws RunAlreadyTerminalError when the run has already finished.
 */
export async function emitEvent(
  db: Db,
  runId: string,
  type: string,
  payload: Record<string, unknown> = {},
): Promise<number> {
  if (typeof type !== 'string' || !type.trim()) throw new Error('emitEvent: type is empty');
  return db.transaction(async (tx) => {
    const rows = await tx.query<{ status: RunStatus }>(
      'SELECT status FROM runs WHERE id = $1 FOR SHARE',
      [runId],
    );
    const current = rows[0];
    if (!current) throw new RunNotFoundError(runId);
    if (isTerminalStatus(current.status)) {
      throw new RunAlreadyTerminalError(runId, current.status);
    }
    return appendEvent(tx, runId, type, payload ?? {});
  });
}

export interface FinishRunInput {
  status: TerminalStatus;
  /** Full assistant output so far. Persisted as the message so nothing is lost. */
  text?: string | null;
  errorType?: string | null;
  errorMessage?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  /** Engine handles, stored so the next follow-up can continue this sandbox. */
  interactionId?: string | null;
  environmentId?: string | null;
}

/**
 * Close a run atomically: final event, status, message and usage in one
 * transaction.
 *
 * Ordering matters for the stream. The terminal event is appended *before* the
 * status changes, so any client that sees a terminal status can be certain the
 * complete event log is already visible. This is what lets the SSE handler end
 * a finished stream without racing the last event.
 *
 * Idempotent for the same outcome: a retry (ambiguous commit, executor
 * settle-after-cancel, double finish) returns the existing terminal event's
 * sequence, appends no second event, stores no second message, and never
 * overwrites recorded tokens/errors/handles with nulls — it only fills in
 * fields that are still missing (e.g. the partial-answer message when a
 * status-only cancel won the race). A *different* outcome on an already
 * finished run throws RunAlreadyTerminalError: the first terminal transition
 * is the record, and the loser must not report its outcome as fact.
 *
 * The answer text is stored verbatim (leading indentation is content, e.g. a
 * code block); only an all-whitespace answer stores no message. If the
 * conversation was deleted (`conversation_id` is NULL) the run still closes —
 * there is simply nowhere left to attach the message.
 */
export async function finishRun(db: Db, runId: string, input: FinishRunInput): Promise<number> {
  if (!isTerminalStatus(input.status)) {
    throw new Error(`finishRun: status must be terminal, got ${String(input.status)}`);
  }
  const text = typeof input.text === 'string' && input.text.trim() ? input.text : null;
  const tokensIn = sanitizeTokens(input.tokensIn);
  const tokensOut = sanitizeTokens(input.tokensOut);
  const interactionId = sanitizeHandle(input.interactionId);
  const environmentId = sanitizeHandle(input.environmentId);

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.transaction(async (tx) => {
        const rows = await tx.query<{ status: RunStatus; conversation_id: string | null }>(
          'SELECT status, conversation_id FROM runs WHERE id = $1 FOR UPDATE',
          [runId],
        );
        const current = rows[0];
        if (!current) throw new RunNotFoundError(runId);

        if (isTerminalStatus(current.status)) {
          if (current.status !== input.status) {
            throw new RunAlreadyTerminalError(runId, current.status, input.status);
          }
          // Same outcome retried: repair anything a status-only close (or a
          // pruned event log) left missing, but duplicate nothing.
          const existing = await tx.query<{ seq: number }>(
            `SELECT seq FROM run_events
              WHERE run_id = $1 AND type = $2
              ORDER BY seq DESC LIMIT 1`,
            [runId, `run.${input.status}`],
          );
          const seq =
            existing[0]?.seq ??
            (await appendEvent(tx, runId, `run.${input.status}`, {
              status: input.status,
              errorType: input.errorType ?? null,
              errorMessage: input.errorMessage ?? null,
            }));

          await tx.query(
            `UPDATE runs
                SET error_type = COALESCE(error_type, $2),
                    error_message = COALESCE(error_message, $3),
                    tokens_in = COALESCE(tokens_in, $4),
                    tokens_out = COALESCE(tokens_out, $5),
                    interaction_id = COALESCE(interaction_id, $6),
                    environment_id = COALESCE(environment_id, $7),
                    finished_at = COALESCE(finished_at, now())
              WHERE id = $1`,
            [
              runId,
              input.errorType ?? null,
              input.errorMessage ?? null,
              tokensIn,
              tokensOut,
              interactionId,
              environmentId,
            ],
          );

          if (text && current.conversation_id) {
            const stored = await tx.query<{ id: string }>(
              `SELECT id FROM messages
                WHERE run_id = $1 AND role = 'assistant' LIMIT 1`,
              [runId],
            );
            if (!stored[0]) {
              await tx.query(
                `INSERT INTO messages (id, conversation_id, run_id, role, content)
                 VALUES ($1, $2, $3, 'assistant', $4)`,
                [newId('msg'), current.conversation_id, runId, text],
              );
              await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [
                current.conversation_id,
              ]);
            }
          }
          return Number(seq);
        }

        const seq = await appendEvent(tx, runId, `run.${input.status}`, {
          status: input.status,
          errorType: input.errorType ?? null,
          errorMessage: input.errorMessage ?? null,
        });

        const updated = await tx.query<{ id: string }>(
          `UPDATE runs
              SET status = $2,
                  error_type = $3,
                  error_message = $4,
                  tokens_in = $5,
                  tokens_out = $6,
                  interaction_id = COALESCE($7, interaction_id),
                  environment_id = COALESCE($8, environment_id),
                  finished_at = now()
            WHERE id = $1
              AND status NOT IN ('completed', 'failed', 'cancelled')
            RETURNING id`,
          [
            runId,
            input.status,
            input.errorType ?? null,
            input.errorMessage ?? null,
            tokensIn,
            tokensOut,
            interactionId,
            environmentId,
          ],
        );
        if (!updated[0]) {
          // Unreachable while the row lock is held, but never claim a close
          // that did not happen.
          throw new RunAlreadyTerminalError(runId, input.status, input.status);
        }

        if (text && current.conversation_id) {
          await tx.query(
            `INSERT INTO messages (id, conversation_id, run_id, role, content)
             VALUES ($1, $2, $3, 'assistant', $4)`,
            [newId('msg'), current.conversation_id, runId, text],
          );
        }
        if (current.conversation_id) {
          await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [
            current.conversation_id,
          ]);
        }
        return Number(seq);
      });
    } catch (err) {
      // Only a generated message-id collision is worth a blind retry; the
      // idempotent design above makes re-running the whole close safe.
      if (!isIdCollision(err) || attempt >= 2) throw err;
    }
  }
}

export async function listConversations(db: Db, limit = 50): Promise<
  Array<{ id: string; title: string; source: string; updatedAt: string; runCount: number }>
> {
  const rows = await db.query<{
    id: string;
    title: string;
    source: string;
    updated_at: Date | string;
    run_count: string;
  }>(
    `SELECT c.id, c.title, c.source, c.updated_at,
            (SELECT count(*) FROM runs r WHERE r.conversation_id = c.id)::text AS run_count
       FROM conversations c
      ORDER BY c.updated_at DESC, c.created_at DESC, c.id DESC
      LIMIT $1`,
    [clampLimit(limit, 50, 200)],
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    source: r.source,
    updatedAt: toIso(r.updated_at) as string,
    runCount: Number(r.run_count),
  }));
}

/**
 * The newest `limit` messages of a conversation, in reading order.
 *
 * (Previously the *oldest* `limit`, so the latest exchange vanished from long
 * threads.) Same-timestamp ties — common when a fast run's user and assistant
 * messages share a transaction timestamp — break by the run's start time and
 * then role (user before assistant), never by the random message id.
 *
 * @throws ConversationNotFoundError when the conversation does not exist, so
 *         "unknown" is distinguishable from "empty".
 */
export async function listMessages(
  db: Db,
  conversationId: string,
  limit = 200,
): Promise<Array<{ id: string; role: string; content: string; runId: string | null; createdAt: string }>> {
  const existing = await db.query<{ id: string }>('SELECT id FROM conversations WHERE id = $1', [
    conversationId,
  ]);
  if (!existing[0]) throw new ConversationNotFoundError(conversationId);

  const roleRank = `CASE m.role
                      WHEN 'system' THEN 0
                      WHEN 'user' THEN 1
                      WHEN 'tool' THEN 2
                      WHEN 'assistant' THEN 3
                      ELSE 4
                    END`;
  const rows = await db.query<{
    id: string;
    role: string;
    content: string;
    run_id: string | null;
    created_at: Date | string;
  }>(
    `SELECT id, role, content, run_id, created_at FROM (
       SELECT m.id, m.role, m.content, m.run_id, m.created_at,
              r.started_at AS run_started_at,
              ${roleRank} AS role_rank
         FROM messages m
         LEFT JOIN runs r ON r.id = m.run_id
        WHERE m.conversation_id = $1
        ORDER BY m.created_at DESC, r.started_at DESC NULLS LAST, role_rank DESC, m.id DESC
        LIMIT $2
     ) newest
     ORDER BY created_at ASC, run_started_at ASC NULLS FIRST, role_rank ASC, id ASC`,
    [conversationId, clampLimit(limit, 200, 500)],
  );
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    runId: r.run_id,
    createdAt: toIso(r.created_at) as string,
  }));
}
