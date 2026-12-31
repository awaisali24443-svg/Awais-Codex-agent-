/**
 * Durable state for the WhatsApp poller.
 *
 * Two tables, two jobs:
 *
 *   wa_state    the poll cursor, per agent. Advanced only after a batch has
 *               been handled, so a crash re-reads rather than skips.
 *   wa_updates  one row per inbound wamid — the idempotency backbone. Replaying
 *               an offset can therefore never execute the same task twice, no
 *               matter how the cursor is manipulated, restarted or reset.
 *
 * The three columns that matter on `wa_updates` are `run_id` (a task was
 * started for this message), `processed_at` (we are completely done with it)
 * and `error`. The split between the first two is what makes the recovery path
 * work: a message whose run exists but whose reply never went out is
 * *resumed*, not re-run.
 *
 * Cursors are exact decimal strings end to end. The platform's sequence is a
 * signed 64-bit integer; a JS `number` rounds it past 2^53, and a rounded
 * cursor replays or skips entries. Postgres stores it as `bigint` and every
 * read casts to text so the value never passes through a float.
 */
import type { Db } from '../db.js';
import { normalizeCursorOffset, type InboundMessage } from './api.js';

export interface Cursor {
  agentId: string;
  /** Exact 64-bit offset as a decimal string; compare with `BigInt(...)`. */
  offset: string;
}

export interface RecordedMessage {
  /** False when this wamid was already in the table — a replay, not new work. */
  fresh: boolean;
  runId: string | null;
  processedAt: string | null;
}

/**
 * The stored cursor for one agent.
 *
 * With an `agentId`, exactly that agent's row. Without one — the poller does
 * not know which agent a token belongs to until the first poll answers — the
 * newest row is returned only when a single agent has ever been stored. With
 * several agents on record, guessing the newest would resume a foreign
 * agent's sequence (skipping or replaying its messages), so the caller gets
 * `null` and starts at the head, learning the agent from the first batch.
 */
export async function loadCursor(db: Db, agentId?: string): Promise<Cursor | null> {
  if (agentId !== undefined) {
    const rows = await db.query<{ agent_id: string; poll_offset: string }>(
      `SELECT agent_id, poll_offset::text AS poll_offset FROM wa_state WHERE agent_id = $1`,
      [agentId],
    );
    if (!rows[0]) return null;
    return { agentId: rows[0].agent_id, offset: normalizeCursorOffset(rows[0].poll_offset) };
  }
  const rows = await db.query<{ agent_id: string; poll_offset: string }>(
    `SELECT agent_id, poll_offset::text AS poll_offset
       FROM wa_state ORDER BY updated_at DESC, agent_id DESC LIMIT 2`,
  );
  if (rows.length !== 1) return null;
  return { agentId: rows[0].agent_id, offset: normalizeCursorOffset(rows[0].poll_offset) };
}

/**
 * Store the cursor. `next_offset` is always the platform's own value, never a
 * computed one: it is a 64-bit signed sequence shared by messages and receipts,
 * and any arithmetic on our side is how a poll starts skipping entries.
 *
 * Monotonic: a regressing value (a stale process, a replayed batch) never
 * moves the stored cursor backwards. Returns the offset actually stored.
 */
export async function saveCursor(
  db: Db,
  agentId: string,
  offset: string | bigint | number,
): Promise<string> {
  if (!agentId) throw new Error('saveCursor: agentId is required');
  const exact = normalizeCursorOffset(offset);
  const rows = await db.query<{ poll_offset: string }>(
    `INSERT INTO wa_state (agent_id, poll_offset, updated_at)
          VALUES ($1, $2::bigint, now())
     ON CONFLICT (agent_id)
     DO UPDATE SET
          poll_offset = GREATEST(wa_state.poll_offset, EXCLUDED.poll_offset),
          updated_at = CASE
            WHEN EXCLUDED.poll_offset > wa_state.poll_offset THEN now()
            ELSE wa_state.updated_at
          END
      RETURNING poll_offset::text AS poll_offset`,
    [agentId, exact],
  );
  return normalizeCursorOffset(rows[0].poll_offset);
}

/**
 * Force-set the cursor, bypassing monotonicity. ONLY for a confirmed
 * re-baseline: the platform proved the stored offset belongs to a different
 * sequence (its `next_offset` regressed below the requested offset — a
 * replaced token's new agent, or a reset sequence), and `offset` is the
 * platform's own `next_offset` from a fresh head poll. Normal advancement
 * must use `saveCursor`; calling this on the ordinary path would let a stale
 * process rewind the cursor and replay the buffer.
 */
export async function resetCursor(
  db: Db,
  agentId: string,
  offset: string | bigint | number,
): Promise<string> {
  if (!agentId) throw new Error('resetCursor: agentId is required');
  const exact = normalizeCursorOffset(offset);
  const rows = await db.query<{ poll_offset: string }>(
    `INSERT INTO wa_state (agent_id, poll_offset, updated_at)
          VALUES ($1, $2::bigint, now())
     ON CONFLICT (agent_id)
     DO UPDATE SET poll_offset = EXCLUDED.poll_offset, updated_at = now()
      RETURNING poll_offset::text AS poll_offset`,
    [agentId, exact],
  );
  return normalizeCursorOffset(rows[0].poll_offset);
}

/** Insert-once. A row that already existed means this message is a replay. */
export async function recordMessage(db: Db, message: InboundMessage): Promise<RecordedMessage> {
  const inserted = await db.query<{ wamid: string }>(
    `INSERT INTO wa_updates (wamid, kind, payload)
          VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (wamid) DO NOTHING
      RETURNING wamid`,
    [message.id, message.type === 'text' ? 'text' : message.type, JSON.stringify(message)],
  );

  if (inserted.length > 0) {
    return { fresh: true, runId: null, processedAt: null };
  }

  const rows = await db.query<{ run_id: string | null; processed_at: Date | string | null }>(
    `SELECT run_id, processed_at FROM wa_updates WHERE wamid = $1`,
    [message.id],
  );
  const row = rows[0];
  return {
    fresh: false,
    runId: row?.run_id ?? null,
    processedAt: row?.processed_at ? new Date(row.processed_at).toISOString() : null,
  };
}

/**
 * Bind the run to the message as soon as it exists — before any reply is
 * attempted. If the process dies between here and the reply, the retry finds
 * `run_id` set and resumes instead of starting a second task.
 *
 * The binding is write-once: re-attaching the same run is a no-op, but a
 * *different* run for the same wamid means two tasks were started for one
 * message, and silently overwriting would orphan the first. That throws, so
 * the caller records the failure against the message instead of losing it.
 */
export async function attachRun(db: Db, wamid: string, runId: string): Promise<boolean> {
  const rows = await db.query<{ wamid: string }>(
    `UPDATE wa_updates SET run_id = $2
      WHERE wamid = $1 AND (run_id IS NULL OR run_id = $2)
      RETURNING wamid`,
    [wamid, runId],
  );
  if (rows.length > 0) return true;
  const existing = await db.query<{ run_id: string | null }>(
    `SELECT run_id FROM wa_updates WHERE wamid = $1`,
    [wamid],
  );
  if (!existing[0]) throw new Error(`attachRun: no recorded message ${wamid}`);
  throw new Error(
    `attachRun: message ${wamid} is already bound to run ${existing[0].run_id}; refusing run ${runId}`,
  );
}

/**
 * Record a failure *without* marking the message handled.
 *
 * A reply that could not be delivered leaves the row unprocessed on purpose:
 * the next boot sees it, and the user eventually hears back instead of the
 * message going silently missing.
 */
export async function noteError(db: Db, wamid: string, error: string): Promise<void> {
  await db.query(`UPDATE wa_updates SET error = $2 WHERE wamid = $1`, [wamid, error]);
}

/** We are done with this message: it will never be handled again. */
export async function markProcessed(db: Db, wamid: string, error: string | null = null): Promise<void> {
  await db.query(
    `UPDATE wa_updates SET processed_at = now(), error = $2 WHERE wamid = $1`,
    [wamid, error],
  );
}

/** Days a processed message's full payload (the user's text) is kept. */
export const PAYLOAD_RETENTION_DAYS = 30;

/**
 * Drop the stored payload of long-processed messages.
 *
 * The payload is only needed while a message is unprocessed — reconcile
 * replays from it after a crash. Once processed, keeping the user's text and
 * profile name forever is pure retention risk. The row itself stays as a
 * tombstone (wamid + run_id), so idempotency survives pruning: a replayed
 * offset still finds the wamid and starts nothing. Batched so one call never
 * locks the table for long; returns how many payloads were cleared.
 */
export async function pruneProcessedPayloads(
  db: Db,
  keepDays: number = PAYLOAD_RETENTION_DAYS,
  batchLimit = 1_000,
): Promise<number> {
  if (!Number.isFinite(keepDays) || keepDays < 0) {
    throw new RangeError(`pruneProcessedPayloads keepDays must be >= 0, got ${keepDays}`);
  }
  const limit = Math.min(Math.max(Math.trunc(batchLimit) || 1, 1), 10_000);
  const rows = await db.query<{ wamid: string }>(
    `UPDATE wa_updates
        SET payload = '{}'::jsonb, error = NULL
      WHERE wamid IN (
              SELECT wamid FROM wa_updates
               WHERE processed_at IS NOT NULL
                 AND processed_at < now() - ($1::double precision * interval '1 day')
                 AND payload <> '{}'::jsonb
               ORDER BY processed_at ASC
               LIMIT $2
            )
      RETURNING wamid`,
    [keepDays, limit],
  );
  return rows.length;
}

/**
 * The phone's conversation thread.
 *
 * Every task you send from WhatsApp lives in one conversation, so a follow-up
 * continues the same sandbox — the agent keeps the project it was midway
 * through building instead of meeting it for the first time. `/new` deliberately
 * bypasses this and starts another conversation.
 */
export async function latestWhatsappConversation(db: Db): Promise<string | null> {
  const rows = await db.query<{ id: string }>(
    `SELECT id FROM conversations
      WHERE source = 'whatsapp'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
  );
  return rows[0]?.id ?? null;
}

/** Messages still waiting to be handled — used by /api/status and the boot log. */
export async function countUnprocessed(db: Db): Promise<number> {
  const rows = await db.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM wa_updates WHERE processed_at IS NULL`,
  );
  return Number(rows[0]?.count ?? 0);
}
