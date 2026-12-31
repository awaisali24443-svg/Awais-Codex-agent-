/**
 * Accepting a task — the one path every channel goes through.
 *
 * Before this existed, the rules for starting a task lived inside the
 * `POST /api/runs` handler. The moment a second channel appeared (WhatsApp),
 * that became a fork: two places checking the one-active-run rule, two places
 * spending the daily budget, and eventually two slightly different answers to
 * "may this task run?". So the rules moved here and both callers use them:
 *
 *   1. refuse if a task is already in flight (the unique index is the real
 *      enforcement; the pre-check only exists to produce a good message)
 *   2. insert the run
 *   3. claim one run from today's budget atomically — from the global
 *      `engine` bucket *and* the channel bucket, in one transaction, so the
 *      daily cap is a cap across every channel and each channel separately
 *      (as the settings copy promises), not the full limit per channel
 *   4. if the budget refuses, close the run immediately so it cannot cost
 *      anything and cannot block the next task
 *   5. if anything else fails after the run exists, close the run and refund
 *      any budget claimed before rethrowing — a queued run nobody will ever
 *      execute blocks every future task, which is worse than the failure
 *
 * The return value is a discriminated result, not an HTTP status: a caller
 * that speaks JSON and a caller that speaks WhatsApp both need to explain the
 * same outcome in their own language.
 */
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import type { RunExecutor } from './executor.js';
import {
  BudgetExceededError,
  budgetSnapshot,
  consumeRunBudgetClaim,
  refundBudgetClaim,
  type BudgetBucket,
  type BudgetClaim,
} from './budget.js';
import { RunConflictError, createRun, getActiveRun, setRunStatus, type Run, type RunKind } from './runs.js';

export const BUCKET_FOR_KIND: Record<RunKind, BudgetBucket> = {
  chat: 'web',
  whatsapp: 'whatsapp',
  api: 'api',
};

const RUN_KINDS: readonly RunKind[] = ['chat', 'whatsapp', 'api'];

export interface AcceptDeps {
  db: Db;
  executor: RunExecutor;
  config: AppConfig;
}

export interface AcceptInput {
  prompt: string;
  kind: RunKind;
  conversationId?: string | null;
  /** Start a fresh sandbox instead of continuing the conversation's last one. */
  fresh?: boolean;
}

export type AcceptResult =
  | { ok: true; run: Run; remaining: number; bucket: BudgetBucket }
  | { ok: false; reason: 'in_progress'; active: Run }
  | {
      ok: false;
      reason: 'budget';
      message: string;
      used: number;
      limit: number;
      resetsAt: string;
    };

/**
 * The budget window is UTC midnight, which is not when the engine's own quota
 * resets. This is the honest answer for *our* guard, and the only one we can
 * compute without asking the provider.
 */
export function budgetResetsAt(now = Date.now()): string {
  if (!Number.isFinite(now)) throw new Error('budgetResetsAt: now must be a finite timestamp');
  const at = new Date(now);
  const next = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
  return new Date(next).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Runtime shape check. The TypeScript types stop our own callers, but a value
 * that arrives from JSON (or a future caller) must fail as a validation error
 * naming the field, not as a TypeError from `.trim()` on null or an
 * `undefined` bucket reaching the budget table.
 */
function validateInput(input: AcceptInput): Required<Omit<AcceptInput, 'conversationId'>> & {
  conversationId: string | null;
} {
  if (!input || typeof input !== 'object') throw new Error('acceptRun: input must be an object');
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) {
    throw new Error('acceptRun: prompt is empty');
  }
  if (!RUN_KINDS.includes(input.kind)) {
    throw new Error(`acceptRun: kind must be one of ${RUN_KINDS.join(', ')}`);
  }
  if (
    input.conversationId !== undefined &&
    input.conversationId !== null &&
    (typeof input.conversationId !== 'string' || !input.conversationId.trim())
  ) {
    throw new Error('acceptRun: conversationId must be a non-empty string or null');
  }
  if (input.fresh !== undefined && typeof input.fresh !== 'boolean') {
    throw new Error('acceptRun: fresh must be a boolean');
  }
  return {
    prompt: input.prompt.trim(),
    kind: input.kind,
    conversationId: input.conversationId ?? null,
    fresh: input.fresh ?? false,
  };
}

/**
 * A limit below 1 must never reach the claim: the budget upsert's guard only
 * covers the conflict path, so a first claim at limit 0 would still insert
 * count=1 and let a run through a cap of zero.
 */
function validateLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`acceptRun: dailyRunBudget must be a positive integer (got ${limit})`);
  }
  return limit;
}

/**
 * Claim one run from today's budget. `consumeRunBudgetClaim` spends from the
 * channel bucket and the global `engine` bucket in a single statement (each
 * capped at `limit`, either both spent or neither, legacy channel-only rows
 * counting toward the global total), so the settings promise — a hard cap
 * across every channel and each channel separately — is what is enforced,
 * not the full limit per channel. The claim object is kept so a later
 * failure can refund exactly this claim, on its own day, at most once.
 */
async function claimBudget(
  db: Db,
  bucket: BudgetBucket,
  limit: number,
): Promise<{ claim: BudgetClaim; remaining: number }> {
  const claim = await consumeRunBudgetClaim(db, bucket, limit);
  const used = Math.max(claim.used, claim.globalUsed);
  return { claim, remaining: Math.max(0, limit - used) };
}

/**
 * Close a run that will never execute, retrying once: the failure that got us
 * here may be the same transient DB error that would otherwise leave the run
 * queued and blocking every future task. Throws the last error if the run
 * could not be closed, so the caller can decide how loudly to fail.
 */
async function closeRun(db: Db, runId: string, errorType: string, errorMessage: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await setRunStatus(db, runId, 'failed', { errorType, errorMessage });
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/**
 * Undo a half-accepted run after a non-budget failure: stop anything the
 * executor may have started, close the run so it cannot block the next task,
 * and refund the budget if the claim had landed. Every step is attempted even
 * if an earlier one fails, and cleanup failures are logged rather than thrown
 * so they never mask the original error.
 */
async function cleanupFailedRun(
  deps: AcceptDeps,
  run: Run,
  claim: BudgetClaim | null,
  cause: unknown,
): Promise<void> {
  const message = cause instanceof Error ? cause.message : String(cause);
  try {
    deps.executor.cancel(run.id);
  } catch (err) {
    console.error(`[run] ${run.id} cancel during cleanup failed:`, err);
  }
  try {
    await closeRun(deps.db, run.id, 'accept_failed', message);
  } catch (err) {
    console.error(`[run] ${run.id} could not be closed after accept failure; it may block new tasks:`, err);
  }
  if (claim) {
    try {
      await refundBudgetClaim(deps.db, claim);
    } catch (err) {
      // One retry: a lost refund only costs one run of today's budget, but
      // there is no reason to lose it to a transient error. The claim guard
      // makes the retry safe — it cannot refund twice.
      try {
        await refundBudgetClaim(deps.db, claim);
      } catch {
        console.error(`[run] ${run.id} budget refund failed; today is charged for a run that never started:`, err);
      }
    }
  }
}

/**
 * Take a task and start it, or explain why it did not start.
 *
 * Never throws for the two ordinary refusals — in-progress and out-of-budget —
 * because both are normal outcomes that deserve a friendly explanation rather
 * than a 500.
 */
export async function acceptRun(deps: AcceptDeps, input: AcceptInput): Promise<AcceptResult> {
  const { db, executor, config } = deps;
  const { prompt, kind, conversationId, fresh } = validateInput(input);
  const limit = validateLimit(config.dailyRunBudget);
  const bucket = BUCKET_FOR_KIND[kind];

  // Optimisation for a readable message — the partial unique index is what
  // actually prevents two tasks from running at once.
  const active = await getActiveRun(db);
  if (active) return { ok: false, reason: 'in_progress', active };

  let run: Run;
  try {
    run = await createRun(db, {
      prompt,
      kind,
      engine: config.engineName,
      conversationId,
      fresh,
    });
  } catch (err) {
    if (err instanceof RunConflictError) {
      // The row we lost to may not be readable a millisecond later (or the
      // read itself may fail); fall back to a complete stub so the caller can
      // still name the task in flight and read status/kind/startedAt safely.
      let winner: Run | null = null;
      try {
        winner = await getActiveRun(db);
      } catch (readErr) {
        console.error('[run] could not read the active run after a conflict:', readErr);
      }
      return {
        ok: false,
        reason: 'in_progress',
        active: winner ?? {
          id: err.activeRunId ?? 'unknown',
          conversationId: null,
          kind,
          prompt: 'Another task',
          status: 'running',
          engine: config.engineName,
          interactionId: null,
          environmentId: null,
          previousInteractionId: null,
          errorType: null,
          errorMessage: null,
          startedAt: new Date().toISOString(),
          finishedAt: null,
        },
      };
    }
    throw err;
  }

  // Spend only once the run exists. A refused task is closed immediately, so
  // the engine never sees the prompt and the day is not charged. Any other
  // failure from here on must also close (and, if claimed, refund) the run
  // before propagating, or it stays queued and blocks every future task.
  let claim: BudgetClaim | null = null;
  try {
    const claimed = await claimBudget(db, bucket, limit);
    claim = claimed.claim;
    const { remaining } = claimed;
    executor.start(run);
    console.log(`[run] ${run.id} queued (${kind}, ${remaining} left today)`);
    return { ok: true, run, remaining, bucket };
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      // The claim transaction rolled back, so nothing was spent. Close the
      // run; if even that fails after a retry, surface the error instead of
      // reporting a tidy budget refusal while a queued run blocks the queue.
      await closeRun(db, run.id, 'budget_exceeded', err.message);
      return {
        ok: false,
        reason: 'budget',
        message: err.message,
        used: err.used,
        limit: err.limit,
        resetsAt: budgetResetsAt(),
      };
    }
    await cleanupFailedRun(deps, run, claim, err);
    throw err;
  }
}

/**
 * Today's remaining runs for a channel, without spending anything. This is
 * the tighter of the channel bucket and the global cap: a channel with runs
 * left of its own still has none if every channel together spent the day.
 * Channel rows written before the global bucket existed count toward the
 * global total, matching the reconcile step in the claim.
 */
export async function remainingRuns(deps: AcceptDeps, kind: RunKind): Promise<number> {
  if (!RUN_KINDS.includes(kind)) {
    throw new Error(`remainingRuns: kind must be one of ${RUN_KINDS.join(', ')}`);
  }
  const limit = validateLimit(deps.config.dailyRunBudget);
  const bucket = BUCKET_FOR_KIND[kind];
  // The snapshot's remaining is bounded by both the channel bucket and the
  // global cap (including legacy channel-only rows), which is exactly the
  // number of runs this channel could still start today.
  const [row] = await budgetSnapshot(deps.db, [bucket], limit);
  return row?.remaining ?? 0;
}
