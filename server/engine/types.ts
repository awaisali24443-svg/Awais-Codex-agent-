/**
 * The engine seam.
 *
 * Everything above this interface — the run lifecycle, the event log, the SSE
 * stream, the budget guard — is engine agnostic. Swapping the scripted engine
 * for the real Antigravity client is a one-line change in one place, and it
 * cannot accidentally change how runs are recorded.
 *
 * Engines only push output. They never touch the database, never know a run id
 * exists in a table, and never decide their own retries. That keeps the
 * "nothing is lost to a dropped connection" guarantee in a single place
 * (executor.ts) instead of spread across every provider integration.
 */

export interface EngineContext {
  readonly runId: string;
  /** Aborted when the operator cancels, or on shutdown. Engines must honour it. */
  readonly signal: AbortSignal;

  /**
   * Continuation handles. When set, the engine should resume that sandbox
   * rather than start a new one, so the agent keeps its workspace and its
   * memory of the previous mission.
   */
  readonly previousInteractionId: string | null;
  readonly environmentId: string | null;

  /** Append to the assistant's visible answer. */
  text(chunk: string): void;
  /** Append to the reasoning trace. Kept separate from the answer. */
  thinking(chunk: string): void;
  /** A tool/step the agent is starting. */
  tool(name: string, args?: unknown): void;
  /** The outcome of that step. */
  toolResult(name: string, result: unknown): void;
  /** A line in the run log, surfaced in the thinking panel. */
  log(message: string, level?: LogLevel): void;
  /**
   * A file the mission produced — an `.apk`, `.zip`, `.tar`. Optional because
   * not every engine has artifacts, and a context built by hand (a test, a new
   * engine) should not have to stub one out.
   */
  artifact?(path: string): void;
}

export type LogLevel = 'info' | 'warn' | 'error';

export interface EngineResult {
  /** The complete answer. The executor also accumulates from `text()`. */
  text: string;
  /** Engine-side identifiers, stored on the run for continuation. */
  interactionId?: string;
  environmentId?: string;
  tokensIn?: number;
  tokensOut?: number;
}

export interface Engine {
  readonly name: string;
  /**
   * Produce an answer. Must not throw for ordinary failures — throw only for
   * genuine errors, and the executor will record them as `run.failed`.
   */
  run(prompt: string, ctx: EngineContext): Promise<EngineResult>;
}

/** Raised by engines when the operator cancels; recorded as `cancelled`, not `failed`. */
export class EngineAbortedError extends Error {
  constructor() {
    super('Run cancelled by operator');
    this.name = 'EngineAbortedError';
  }
}

/** Machine-readable failure kinds, stored on the run as `error_type`. */
export type EngineErrorType =
  | 'auth_failed'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'agent_unavailable'
  | 'invalid_request'
  | 'upstream_error'
  | 'network_error'
  | 'idle_timeout'
  /** Total runtime ceiling hit, even though bytes kept trickling in. */
  | 'timeout'
  /** The upstream interaction itself ended cancelled (not an operator cancel). */
  | 'cancelled'
  | 'truncated';

/** Every valid {@link EngineErrorType}, for runtime validation of untyped input. */
export const ENGINE_ERROR_TYPES: readonly EngineErrorType[] = [
  'auth_failed',
  'quota_exceeded',
  'rate_limited',
  'agent_unavailable',
  'invalid_request',
  'upstream_error',
  'network_error',
  'idle_timeout',
  'timeout',
  'cancelled',
  'truncated',
];

export function isEngineErrorType(value: unknown): value is EngineErrorType {
  return typeof value === 'string' && (ENGINE_ERROR_TYPES as readonly string[]).includes(value);
}

/**
 * Whatever a mission managed to produce before it failed.
 *
 * Attached to {@link EngineError} so a failed/cancelled/truncated run never
 * silently discards recoverable output: the executor already accumulates what
 * was streamed through `text()`, and this carries the authoritative text (which
 * may be longer than the deltas that arrived) plus the continuation handles.
 */
export interface EnginePartialOutput {
  text?: string;
  interactionId?: string;
  environmentId?: string;
  tokensIn?: number;
  tokensOut?: number;
}

/**
 * An engine failure that says what went wrong and whether retrying is safe.
 *
 * `retryable` is deliberately narrow. A retry re-sends the whole mission, and
 * on a ~100-run daily quota a wrong retry is a wasted run. Only 429 and 503
 * qualify, and only before the engine has produced any output — once tokens
 * have been generated, the run has been paid for and retrying would pay twice.
 * Ambiguous failures (other 5xx, a dropped connection) are NOT retryable: the
 * request may already have been accepted and paid for.
 */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly errorType: EngineErrorType,
    readonly retryable = false,
    readonly status?: number,
    /** Recoverable output produced before the failure, if any. */
    readonly partial?: EnginePartialOutput,
  ) {
    super(message);
    this.name = 'EngineError';
  }

  /** Convenience for the common case: the partial answer text, if any. */
  get partialText(): string | undefined {
    return this.partial?.text;
  }
}
