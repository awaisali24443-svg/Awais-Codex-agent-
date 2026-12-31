/**
 * Antigravity engine — the real one.
 *
 * Talks to the Gemini Interactions API (`/v1beta/interactions`) with the
 * `antigravity-preview` managed agent, in a remote sandbox, streaming.
 *
 * ## What it sends
 *
 * POST /v1beta/interactions
 *   agent: <agent id>          e.g. antigravity-preview-09-2026
 *   input: [{type:'text', ...}] the mission prompt
 *   environment: 'remote'      or a previous environment id, to resume a sandbox
 *   previous_interaction_id    when continuing, so the agent keeps its memory
 *   stream: true               tokens as they are produced
 *   store: true                so the interaction can be re-read if the stream dies
 *   agent_config               optional hard token ceiling
 *
 * ## The three rules this file obeys
 *
 * 1. NEVER RETRY SOMETHING THAT WAS PAID FOR. A mission costs one of ~100 daily
 *    runs and every token counts against a 100K TPM ceiling. A repost happens
 *    only when the previous request provably never ran: an explicit
 *    stale-environment / unknown-optional-field rejection (400/404 naming the
 *    problem), or a 429/503 — and only while nothing has been emitted yet.
 *    Any other failure (other 5xx, a dropped connection, a generic 400) may
 *    already have been accepted and paid for, so it is never reposted and is
 *    not marked retryable.
 *
 * 2. NEVER LOSE OUTPUT. Google's stream can be cut mid-mission. Rather than
 *    returning a truncated answer, the engine re-reads the stored interaction by
 *    id and recovers the complete text. Streaming is for feel; the stored
 *    interaction is the record. A `failed`/`cancelled` terminal status is a
 *    failure even when text arrived — but the partial text is preserved (emitted
 *    and attached to the error), never silently dropped or passed off as success.
 *
 * 3. NEVER HANG THE ONLY MISSION SLOT. There is exactly one run at a time. An
 *    idle watchdog aborts a connection that has gone quiet, and a total-runtime
 *    ceiling aborts one that trickles bytes forever (which would defeat the
 *    idle watchdog). Buffers, output, and error/recovery bodies are bounded so
 *    a hostile or broken upstream cannot grow memory without limit.
 *
 * ## Parsing
 *
 * The upstream event schema is tolerated rather than assumed: the agent preview
 * is a beta and v1's parser already had to accept several shapes for the same
 * field. Everything is read defensively, and a shape we do not recognise is
 * skipped rather than crashing the mission.
 */
import {
  EngineAbortedError,
  EngineError,
  type Engine,
  type EngineContext,
  type EnginePartialOutput,
  type EngineResult,
} from './types.js';

/**
 * A credential, or a function that produces the current one.
 *
 * The function form exists so a key stored in Settings takes effect on the next
 * mission instead of the next deployment: the engine is built once at boot, but
 * it asks for the value every time it makes a request. Callers with a plain
 * string (tests, mostly) are unaffected.
 */
type Credential = string | (() => string);

export interface AntigravityEngineOptions {
  apiKey: Credential;
  /** Agent id, e.g. antigravity-preview-09-2026. The date suffix changes. */
  agent: Credential;
  /** Base URL, overridable so tests can run against a local fake. */
  apiBase?: string;
  /** Optional hard ceiling on tokens for one interaction. */
  maxTotalTokens?: number;
  /** Give up on a socket that has produced nothing for this long. */
  idleTimeoutMs?: number;
  /**
   * Hard ceiling on the whole mission, however active the stream is. Without
   * it a trickle of bytes resets the idle watchdog forever and holds the only
   * mission slot. Defaults to 45 minutes, matching the WhatsApp relay wait.
   */
  maxRuntimeMs?: number;
  /** How long to keep polling a stored interaction after a cut stream. */
  recoveryAttempts?: number;
  /** Backoff before the single retry-safe retry. Tests set 0. */
  retryDelayMs?: number;
  /** Largest single incomplete SSE frame buffered before giving up. */
  maxBufferedBytes?: number;
  /** Largest answer (streamed or authoritative) retained, in characters. */
  maxOutputChars?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RUNTIME_MS = 45 * 60 * 1000;
const DEFAULT_RECOVERY_ATTEMPTS = 4;
const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 2_000_000;
/** Error bodies are for a message, not an archive: read a bounded prefix. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Stored-interaction bodies carry the answer, so allow more — still bounded. */
const MAX_RECOVERY_BODY_BYTES = 8 * 1024 * 1024;
/** Cumulative step lists are re-sent whole; cap how much of one we scan. */
const MAX_STEPS_SCANNED = 10_000;

/** Optional request fields we can drop and repost without changing the mission. */
const DROPPABLE_FIELDS = ['store', 'agent_config'] as const;

type TerminalStatus = 'completed' | 'failed' | 'cancelled';

/** Shape of one streamed event. Every field optional: the schema is a beta. */
interface StreamPayload {
  event_type?: string;
  type?: string;
  status?: string;
  usage?: Record<string, unknown>;
  usage_metadata?: Record<string, unknown>;
  interaction?: {
    id?: string;
    environment_id?: string;
    output_text?: string;
    status?: string;
    steps?: unknown[];
    usage?: Record<string, unknown>;
    usage_metadata?: Record<string, unknown>;
  };
  step?: {
    id?: string;
    summary?: string;
    tool_calls?: Array<{ id?: string; name?: string; arguments?: Record<string, unknown> }>;
  };
  delta?: { text?: string };
  error?: { message?: string; code?: number | string };
}

interface Emit {
  text: (chunk: string) => void;
  thinking: (chunk: string) => void;
  tool: (name: string, args?: unknown) => void;
  log: (message: string, level?: 'info' | 'warn' | 'error') => void;
}

type Recovery =
  | {
      kind: 'completed';
      text: string;
      environmentId?: string;
      tokensIn?: number;
      tokensOut?: number;
    }
  | {
      kind: 'failed';
      status: 'failed' | 'cancelled';
      text: string;
      environmentId?: string;
      tokensIn?: number;
      tokensOut?: number;
    }
  | null;

export class AntigravityEngine implements Engine {
  readonly name = 'antigravity';

  private readonly apiBase: string;
  private readonly idleTimeoutMs: number;
  private readonly maxRuntimeMs: number;
  private readonly recoveryAttempts: number;
  private readonly retryDelayMs: number;
  private readonly maxBufferedBytes: number;
  private readonly maxOutputChars: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: AntigravityEngineOptions) {
    this.apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
    this.idleTimeoutMs = positiveOption('idleTimeoutMs', options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
    this.maxRuntimeMs = positiveOption('maxRuntimeMs', options.maxRuntimeMs, DEFAULT_MAX_RUNTIME_MS);
    this.maxBufferedBytes = positiveOption(
      'maxBufferedBytes',
      options.maxBufferedBytes,
      DEFAULT_MAX_BUFFERED_BYTES,
    );
    this.maxOutputChars = positiveOption('maxOutputChars', options.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS);
    if (
      options.maxTotalTokens !== undefined &&
      (!Number.isFinite(options.maxTotalTokens) || options.maxTotalTokens <= 0)
    ) {
      throw new RangeError(`maxTotalTokens must be a finite number > 0, got ${options.maxTotalTokens}`);
    }
    const attempts = options.recoveryAttempts ?? DEFAULT_RECOVERY_ATTEMPTS;
    if (!Number.isInteger(attempts) || attempts < 0) {
      throw new RangeError(`recoveryAttempts must be an integer >= 0, got ${attempts}`);
    }
    this.recoveryAttempts = attempts;
    const retryDelay = options.retryDelayMs ?? 3_000;
    if (!Number.isFinite(retryDelay) || retryDelay < 0) {
      throw new RangeError(`retryDelayMs must be a finite number >= 0, got ${retryDelay}`);
    }
    this.retryDelayMs = retryDelay;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Resolve a credential that may have been replaced since the last mission. */
  private static resolve(value: Credential): string {
    return (typeof value === 'function' ? value() : value).trim();
  }

  private get apiKey(): string {
    return AntigravityEngine.resolve(this.options.apiKey);
  }

  private get agent(): string {
    return AntigravityEngine.resolve(this.options.agent);
  }

  async run(prompt: string, ctx: EngineContext): Promise<EngineResult> {
    if (!this.apiKey) {
      throw new EngineError(
        'No API key configured. Add GEMINI_API_KEY in Settings, or set it in the environment.',
        'auth_failed',
      );
    }

    // One controller for the whole mission: the operator's cancel, the idle
    // watchdog, the total-runtime ceiling and shutdown all funnel into it.
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (ctx.signal.aborted) controller.abort();
    ctx.signal.addEventListener('abort', forwardAbort, { once: true });

    const startedAt = Date.now();
    let lastActivity = startedAt;
    let idleTimedOut = false;
    let runtimeTimedOut = false;

    const watchdog = setInterval(
      () => {
        const now = Date.now();
        if (now - startedAt > this.maxRuntimeMs) {
          console.warn(`[antigravity] runtime over ${this.maxRuntimeMs}ms — aborting upstream`);
          runtimeTimedOut = true;
          controller.abort();
        } else if (now - lastActivity > this.idleTimeoutMs) {
          console.warn(`[antigravity] idle for ${this.idleTimeoutMs}ms — aborting upstream`);
          idleTimedOut = true;
          controller.abort();
        }
      },
      Math.min(15_000, Math.max(10, Math.min(this.idleTimeoutMs, this.maxRuntimeMs) / 4)),
    );

    try {
      return await this.attempt(prompt, ctx, controller, () => {
        lastActivity = Date.now();
      });
    } catch (err) {
      // The watchdogs abort the same controller as an operator cancel, so the
      // abort surfaces as EngineAbortedError. Translate it back: a stalled or
      // over-running agent is a failure to report, not a cancellation the
      // operator asked for. An actual operator cancel wins over both.
      if (err instanceof EngineAbortedError && !ctx.signal.aborted) {
        if (runtimeTimedOut) {
          throw new EngineError(
            `The agent exceeded the maximum mission runtime of ${Math.round(this.maxRuntimeMs / 1000)}s. ` +
              'The mission was closed so the slot stays free.',
            'timeout',
          );
        }
        if (idleTimedOut) {
          throw new EngineError(
            `The agent stopped responding for ${Math.round(this.idleTimeoutMs / 1000)}s. ` +
              'The mission was closed so the slot stays free.',
            'idle_timeout',
          );
        }
      }
      throw err;
    } finally {
      clearInterval(watchdog);
      ctx.signal.removeEventListener('abort', forwardAbort);
    }
  }

  private async attempt(
    prompt: string,
    ctx: EngineContext,
    controller: AbortController,
    touch: () => void,
  ): Promise<EngineResult> {
    let emitted = false;
    const emit: Emit = {
      text: (chunk: string): void => {
        if (chunk) emitted = true;
        ctx.text(chunk);
      },
      thinking: (chunk: string): void => {
        if (chunk) emitted = true;
        ctx.thinking(chunk);
      },
      tool: (name: string, args?: unknown): void => {
        emitted = true;
        ctx.tool(name, args);
      },
      log: (message: string, level?: 'info' | 'warn' | 'error'): void => ctx.log(message, level),
    };

    const payload: Record<string, unknown> = {
      agent: this.agent,
      input: [{ type: 'text', text: prompt }],
      environment: ctx.environmentId?.trim() || 'remote',
      stream: true,
      store: true,
    };
    if (ctx.previousInteractionId) {
      payload.previous_interaction_id = ctx.previousInteractionId;
    }
    if (this.options.maxTotalTokens && this.options.maxTotalTokens > 0) {
      payload.agent_config = { type: 'antigravity', max_total_tokens: this.options.maxTotalTokens };
    }

    let response = await this.post(payload, controller, touch);
    // The error body can only be read once, so cache it per response.
    let detail: string | null = null;
    const failureDetail = async (): Promise<string> => {
      if (detail === null) detail = await this.readError(response);
      return detail;
    };
    const repost = async (): Promise<void> => {
      response = await this.post(payload, controller, touch);
      detail = null;
    };

    // Corrective reposts, each at most once and only on an explicit rejection
    // that proves the request never ran (so nothing was paid for):
    //   * the continuation sandbox/interaction is explicitly gone -> fresh one
    //   * an optional field is explicitly unknown/unsupported -> drop it
    // A generic 400/404 (bad prompt, unknown agent, invalid input field) is
    // NOT corrected: reposting it would risk paying twice for one mission.
    let correctedStale = false;
    let correctedFields = false;
    for (;;) {
      if (response.ok || emitted) break;

      if (
        !correctedStale &&
        (response.status === 400 || response.status === 404) &&
        (payload.environment !== 'remote' || payload.previous_interaction_id !== undefined)
      ) {
        const message = await failureDetail();
        if (isStaleContinuationError(message)) {
          correctedStale = true;
          ctx.log(`Sandbox unavailable (${response.status}): ${message}. Starting a fresh one.`, 'warn');
          delete payload.previous_interaction_id;
          payload.environment = 'remote';
          await repost();
          continue;
        }
      }

      if (!correctedFields && response.status === 400) {
        const message = await failureDetail();
        const droppable = unknownDroppableFields(message, payload);
        if (droppable.length > 0) {
          correctedFields = true;
          ctx.log(`Retrying without optional fields (${droppable.join(', ')}): ${message}`, 'warn');
          for (const field of droppable) delete payload[field];
          await repost();
          continue;
        }
      }

      break;
    }

    if (!response.ok) {
      const error = classify(response.status, await failureDetail());

      // Retry-safe statuses only (429/503 — see classify), and only before
      // anything was produced: a retry re-runs the whole mission, and on a
      // ~100-run daily quota a wrong retry is a wasted day.
      if (error.retryable && !emitted) {
        ctx.log(`${error.errorType} (${response.status}) — retrying once`, 'warn');
        await this.sleep(this.retryDelayMs, controller.signal);
        await repost();
        if (response.ok) return this.consume(response, ctx, emit, controller, touch);
        throw classify(response.status, await failureDetail());
      }
      throw error;
    }

    return this.consume(response, ctx, emit, controller, touch);
  }

  private post(
    payload: Record<string, unknown>,
    controller: AbortController,
    touch: () => void,
  ): Promise<Response> {
    touch();
    return this.fetchImpl(`${this.apiBase}/interactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Header only, never a `?key=` query string: URLs end up in logs.
        'x-goog-api-key': this.apiKey,
        accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).catch((err: Error) => {
      if (controller.signal.aborted) throw new EngineAbortedError();
      // Not retryable: the request may have reached Google and been paid for
      // before the connection dropped.
      throw new EngineError(`Could not reach the agent: ${err.message}`, 'network_error', false);
    });
  }

  private async consume(
    response: Response,
    ctx: EngineContext,
    emit: Emit,
    controller: AbortController,
    touch: () => void,
  ): Promise<EngineResult> {
    let interactionId: string | undefined;
    let environmentId: string | undefined;
    let streamed = '';
    let authoritative = '';
    let tokensIn: number | undefined;
    let tokensOut: number | undefined;
    let terminal: TerminalStatus | undefined;
    const artifacts = new Set<string>();
    // Cumulative frames re-send earlier steps/tool calls/summaries whole.
    // Remember what was already surfaced so each is emitted exactly once.
    const seenTools = new Set<string>();
    const seenSummaries = new Set<string>();

    const partial = (): EnginePartialOutput => ({
      text: pickLonger(authoritative, streamed) || undefined,
      interactionId,
      environmentId,
      tokensIn,
      tokensOut,
    });

    /** Emit any authoritative tail the deltas never delivered, before failing. */
    const preservePartial = (): void => {
      if (authoritative.length > streamed.length && authoritative.startsWith(streamed)) {
        emit.text(authoritative.slice(streamed.length));
        streamed = authoritative;
      }
    };

    const terminalError = (status: 'failed' | 'cancelled', detail: string): EngineError => {
      preservePartial();
      return new EngineError(
        detail ||
          (status === 'cancelled'
            ? 'The agent interaction was cancelled upstream.'
            : 'The agent interaction failed.'),
        status === 'cancelled' ? 'cancelled' : 'upstream_error',
        false,
        undefined,
        partial(),
      );
    };

    if (!response.body) {
      throw new EngineError('The agent returned no stream body', 'upstream_error');
    }

    const emitTool = (name: string, args: Record<string, unknown> | undefined, id?: string): void => {
      const key = id ? `id:${id}` : `${name}:${safeStringify(args ?? {})}`;
      if (seenTools.has(key)) return;
      seenTools.add(key);
      emit.tool(name, args ?? {});
      const artifact = findArtifact(args);
      if (artifact && !artifacts.has(artifact)) {
        artifacts.add(artifact);
        emit.log(`Artifact produced: ${artifact}`);
        // First-class, not just a log line: the executor records it so
        // the file can actually be downloaded later.
        ctx.artifact?.(artifact);
      }
    };

    const processBlock = (block: string): void => {
      const parsed = parseSseBlock(block);
      if (!parsed) return;
      const data = parsed as StreamPayload;

      if (data.interaction?.id) interactionId = data.interaction.id;
      if (data.interaction?.environment_id) environmentId = data.interaction.environment_id;

      const status =
        normalizeStatus(data.interaction?.status) ??
        normalizeStatus(data.status) ??
        normalizeStatus(statusFromEventType(data.event_type ?? data.type));
      // An explicit failed/cancelled always wins over an earlier/completed
      // guess; a completed never overwrites a failure.
      if (status && (terminal === undefined || status !== 'completed')) terminal = status;

      if (data.interaction?.output_text) {
        authoritative = capText(data.interaction.output_text, this.maxOutputChars);
        // A final output_text with no explicit status is the beta's way of
        // saying "done" — but only as a guess an explicit status can override.
        if (terminal === undefined) terminal = 'completed';
      } else if (Array.isArray(data.interaction?.steps)) {
        const extracted = extractOutputText(data.interaction.steps, this.maxOutputChars);
        if (extracted) authoritative = extracted;
      }

      const usage = mergeUsage(
        { tokensIn, tokensOut },
        extractUsageFrom(data.usage ?? data.usage_metadata),
        extractUsageFrom(data.interaction?.usage ?? data.interaction?.usage_metadata),
        Array.isArray(data.interaction?.steps) ? extractUsage(data.interaction.steps) : {},
      );
      tokensIn = usage.tokensIn;
      tokensOut = usage.tokensOut;

      if (Array.isArray(data.interaction?.steps)) {
        for (const call of extractToolCalls(data.interaction.steps)) {
          emitTool(call.name, call.arguments, call.id);
        }
      }

      const summary = data.step?.summary;
      if (summary && !seenSummaries.has(summary)) {
        seenSummaries.add(summary);
        emit.log(summary);
      }

      for (const call of data.step?.tool_calls ?? []) {
        if (!call?.name) continue;
        emitTool(call.name, call.arguments, call.id ?? (data.step?.id ? `${data.step.id}:${call.name}` : undefined));
      }

      if (data.delta?.text) {
        const room = this.maxOutputChars - streamed.length;
        if (room <= 0) {
          throw new EngineError(
            `The agent answer exceeded the ${this.maxOutputChars}-character limit and was cut off.`,
            'truncated',
            false,
            undefined,
            partial(),
          );
        }
        const chunk = data.delta.text.slice(0, room);
        streamed += chunk;
        emit.text(chunk);
        if (chunk.length < data.delta.text.length) {
          throw new EngineError(
            `The agent answer exceeded the ${this.maxOutputChars}-character limit and was cut off.`,
            'truncated',
            false,
            undefined,
            partial(),
          );
        }
      }

      // An error frame is terminal. Everything else in the frame (ids, text,
      // tools) has already been recorded above, so the partial answer is
      // preserved instead of thrown away with the error.
      if (data.error?.message) {
        throw terminalError('failed', data.error.message);
      }
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        touch();
        buffer += decoder.decode(value, { stream: true });

        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          if (block.length > this.maxBufferedBytes) {
            throw new EngineError(
              `The agent stream sent an oversized frame (over ${this.maxBufferedBytes} bytes) and was cut off.`,
              'upstream_error',
              false,
              undefined,
              partial(),
            );
          }
          processBlock(block);
        }
        if (buffer.length > this.maxBufferedBytes) {
          throw new EngineError(
            `The agent stream sent an oversized frame (over ${this.maxBufferedBytes} bytes) and was cut off.`,
            'upstream_error',
            false,
            undefined,
            partial(),
          );
        }
      }

      // EOF: flush the decoder (a multi-byte character may be split across
      // the last chunks) and process a final block that arrived without its
      // trailing blank line — that tail used to be silently dropped.
      buffer += decoder.decode();
      if (buffer.trim()) processBlock(buffer);
      buffer = '';
    } catch (err) {
      if (controller.signal.aborted) throw new EngineAbortedError();
      if (err instanceof EngineError) throw err;

      // A cut stream is not a failure yet: the interaction is stored, so try to
      // recover the real answer before giving up on the mission.
      if (interactionId) {
        ctx.log('Stream interrupted — recovering the stored interaction.', 'warn');
        const recovered = await this.recover(interactionId, controller, touch);
        if (recovered?.kind === 'completed') {
          return this.recoveredResult(recovered, { streamed, interactionId, environmentId, tokensIn, tokensOut }, emit);
        }
        if (recovered?.kind === 'failed') {
          authoritative = capText(pickLonger(recovered.text, authoritative), this.maxOutputChars);
          environmentId = recovered.environmentId ?? environmentId;
          tokensIn = recovered.tokensIn ?? tokensIn;
          tokensOut = recovered.tokensOut ?? tokensOut;
          throw terminalError(recovered.status, '');
        }
      }
      preservePartial();
      throw new EngineError(
        `The agent stream failed: ${(err as Error).message}`,
        'network_error',
        false,
        undefined,
        partial(),
      );
    } finally {
      // Stop a still-open upstream (bounds/terminal errors, aborts) instead of
      // leaving it producing into a socket nobody reads.
      await reader.cancel().catch(() => {});
      reader.releaseLock?.();
    }

    if (terminal === 'failed' || terminal === 'cancelled') {
      throw terminalError(terminal, '');
    }

    if (terminal === undefined && interactionId) {
      // Clean EOF but no terminal status: the stream may have been cut
      // politely. The stored interaction is the record — verify against it
      // rather than passing a fragment off as a finished answer.
      ctx.log('Stream ended without a final status — checking the stored interaction.', 'warn');
      const recovered = await this.recover(interactionId, controller, touch);
      if (controller.signal.aborted) throw new EngineAbortedError();
      if (recovered?.kind === 'completed') {
        return this.recoveredResult(recovered, { streamed, interactionId, environmentId, tokensIn, tokensOut }, emit);
      }
      if (recovered?.kind === 'failed') {
        authoritative = capText(pickLonger(recovered.text, authoritative), this.maxOutputChars);
        environmentId = recovered.environmentId ?? environmentId;
        tokensIn = recovered.tokensIn ?? tokensIn;
        tokensOut = recovered.tokensOut ?? tokensOut;
        throw terminalError(recovered.status, '');
      }
      preservePartial();
      throw new EngineError(
        'The agent stream ended before the mission finished, and the stored interaction could not confirm completion.',
        'truncated',
        false,
        undefined,
        partial(),
      );
    }

    if (!streamed && !authoritative) {
      throw new EngineError(
        'The agent finished without producing an answer. It may have refused the mission or hit a limit.',
        'truncated',
        false,
        undefined,
        partial(),
      );
    }

    return {
      text: pickLonger(authoritative, streamed),
      interactionId,
      environmentId,
      tokensIn,
      tokensOut,
    };
  }

  /** Build a success result from a recovered, confirmed-completed interaction. */
  private recoveredResult(
    recovered: Extract<Recovery, { kind: 'completed' }>,
    seen: {
      streamed: string;
      interactionId?: string;
      environmentId?: string;
      tokensIn?: number;
      tokensOut?: number;
    },
    emit: Emit,
  ): EngineResult {
    const text = capText(recovered.text, this.maxOutputChars);
    if (text.length > seen.streamed.length && text.startsWith(seen.streamed)) {
      emit.text(text.slice(seen.streamed.length));
    }
    return {
      text: pickLonger(text, seen.streamed),
      interactionId: seen.interactionId,
      environmentId: recovered.environmentId ?? seen.environmentId,
      tokensIn: recovered.tokensIn ?? seen.tokensIn,
      tokensOut: recovered.tokensOut ?? seen.tokensOut,
    };
  }

  /**
   * Re-read a stored interaction after the stream died.
   *
   * Success criteria are strict: only a `completed` interaction (or, when the
   * beta omits status entirely, one carrying answer text) counts as recovered.
   * A failed/cancelled interaction is reported as such — its text is partial
   * output, not an answer — and a still-running one is polled, never returned
   * early as if it were finished. Returns null when nothing conclusive could
   * be read within the attempt budget.
   */
  private async recover(
    interactionId: string,
    controller: AbortController,
    touch: () => void,
  ): Promise<Recovery> {
    for (let attempt = 0; attempt < this.recoveryAttempts; attempt++) {
      if (controller.signal.aborted) return null;
      await this.sleep(250 * (attempt + 1), controller.signal).catch(() => {});
      if (controller.signal.aborted) return null;

      try {
        touch();
        const res = await this.fetchImpl(`${this.apiBase}/interactions/${encodeURIComponent(interactionId)}`, {
          headers: { 'x-goog-api-key': this.apiKey },
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          // A rejected key will not fix itself by polling.
          if (res.status === 401 || res.status === 403) return null;
          continue;
        }

        const raw = await readBounded(res, MAX_RECOVERY_BODY_BYTES);
        if (raw === null) continue;
        const data = JSON.parse(raw) as StreamPayload['interaction'] & {
          status?: string;
          usage?: Record<string, unknown>;
          usage_metadata?: Record<string, unknown>;
        };
        const steps = Array.isArray(data?.steps) ? data.steps : [];
        const text = capText(data?.output_text || extractOutputText(steps, this.maxOutputChars), this.maxOutputChars);
        const usage = mergeUsage(
          extractUsageFrom(data?.usage ?? data?.usage_metadata),
          extractUsage(steps),
        );
        const status = normalizeStatus(data?.status);

        if (status === 'failed' || status === 'cancelled') {
          return {
            kind: 'failed',
            status,
            text,
            environmentId: data?.environment_id,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
          };
        }
        if (status === 'completed' || (data?.status === undefined && text)) {
          return {
            kind: 'completed',
            text,
            environmentId: data?.environment_id,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
          };
        }
        // Still running (or completed-but-empty so far): keep polling.
      } catch {
        if (controller.signal.aborted) return null;
        // Ignore and try again; the loop is bounded.
      }
    }
    return null;
  }

  private async readError(response: Response): Promise<string> {
    try {
      const body = (await readBounded(response, MAX_ERROR_BODY_BYTES)) ?? '';
      if (!body) return `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(body) as { error?: { message?: string; status?: string } };
        if (parsed.error?.message) {
          // Keep Google's machine status (NOT_FOUND, INVALID_ARGUMENT, …):
          // the corrective-repost checks look for explicit wording.
          return parsed.error.status
            ? `${parsed.error.message} (${parsed.error.status})`
            : parsed.error.message;
        }
        return body.slice(0, 300);
      } catch {
        return body.slice(0, 300);
      }
    } catch {
      return `HTTP ${response.status}`;
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new EngineAbortedError());
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new EngineAbortedError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

function positiveOption(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite number > 0, got ${value}`);
  }
  return value;
}

/**
 * Does this rejection explicitly say the continuation target is gone?
 *
 * Deliberately narrow: the message must name the environment / interaction /
 * sandbox AND say it is missing/expired/stale. A bare 400/404, an unknown
 * agent, or an invalid prompt must never trigger a fresh-sandbox repost —
 * that request may already have run and been paid for.
 */
export function isStaleContinuationError(detail: string): boolean {
  // "Unknown field: previous_interaction_id" is a schema rejection, not a
  // stale sandbox — the unknown-field correction owns that case.
  if (/unknown|unrecognized|unrecognised|unsupported|unexpected/i.test(detail) && /field|parameter|argument|property/i.test(detail)) {
    return false;
  }
  const target = String.raw`(?:environment(?:_id)?|previous_interaction_id|interaction|sandbox)`;
  const gone = String.raw`(?:not[_\s-]?found|does not exist|no longer exists|expired|stale|unknown|invalid|missing|deleted)`;
  return (
    new RegExp(String.raw`\b${target}\b[^.]{0,80}\b${gone}\b`, 'i').test(detail) ||
    new RegExp(String.raw`\b${gone}\b[^.]{0,80}\b${target}\b`, 'i').test(detail)
  );
}

/**
 * Which optional fields does this rejection explicitly call unknown?
 *
 * Returns the droppable fields to remove before one corrective repost, or []
 * when the message is not an explicit unknown/unsupported-field rejection, or
 * names only essential fields (`agent`, `input`, `stream`, …) we cannot drop.
 * A generic "invalid field" complaint is not enough — that phrasing also
 * covers bad values in fields the mission needs.
 */
export function unknownDroppableFields(
  detail: string,
  payload: Record<string, unknown>,
): string[] {
  if (!/unknown|unrecognized|unrecognised|unsupported|unexpected/i.test(detail)) return [];
  if (!/field|parameter|argument|property/i.test(detail)) return [];

  const present = DROPPABLE_FIELDS.filter((field) => payload[field] !== undefined);
  if (present.length === 0) return [];

  // Fields named in the message, droppable or not (`agent_config` may be
  // named via its nested `max_total_tokens`).
  const named = new Set<string>();
  for (const field of [...DROPPABLE_FIELDS, 'agent', 'input', 'environment', 'stream', 'previous_interaction_id']) {
    if (new RegExp(String.raw`\b${field}\b`, 'i').test(detail)) named.add(field);
  }
  if (/\bmax_total_tokens\b/i.test(detail)) named.add('agent_config');

  if (named.size === 0) {
    // Explicit unknown-field rejection that names no field: dropping every
    // optional field is the only correction available, and the request
    // provably never ran.
    return [...present];
  }
  const droppableNamed = present.filter((field) => named.has(field));
  // If it also names an essential field, dropping optionals cannot fix it.
  if (droppableNamed.length !== named.size) return [];
  return droppableNamed;
}

/** Map an HTTP status to a failure the operator can act on. */
export function classify(status: number, detail: string): EngineError {
  if (status === 429) {
    // Google returns 429 both for "you are going too fast" and for "you have
    // spent the day". Only an explicit per-day marker is treated as spent:
    // messages like "Resource has been exhausted" are ambiguous, and the first
    // version of this treated the word "exhausted" as a spent quota, which
    // would have killed missions on a transient blip.
    //
    // Retrying an ambiguous 429 is safe here because a retry only ever happens
    // BEFORE any tokens have been produced — nothing was paid for, and the
    // daily budget guard is what actually stops over-spending.
    const spent = /per[\s_-]?day|perday|daily/i.test(detail);
    return spent
      ? new EngineError(`Daily quota reached: ${detail}`, 'quota_exceeded', false, status)
      : new EngineError(`Rate limited: ${detail}`, 'rate_limited', true, status);
  }
  if (status === 503) return new EngineError(`Agent unavailable: ${detail}`, 'upstream_error', true, status);
  if (status === 401 || status === 403) {
    return new EngineError(`API key rejected: ${detail}`, 'auth_failed', false, status);
  }
  if (status === 404) {
    return new EngineError(
      `Agent not found (${detail}). The agent id is date-stamped — set ANTIGRAVITY_AGENT to a current one.`,
      'agent_unavailable',
      false,
      status,
    );
  }
  if (status === 400 || status === 422) {
    return new EngineError(`The agent rejected the request: ${detail}`, 'invalid_request', false, status);
  }
  // Every other status — including other 5xx — is NOT retryable. Only 429/503
  // are known to mean "not run"; a 500/502 may arrive after the interaction
  // was accepted and paid for.
  return new EngineError(`Agent error ${status}: ${detail}`, 'upstream_error', false, status);
}

/** Longer wins: the authoritative text can be complete while deltas were cut. */
export function pickLonger(a: string, b: string): string {
  return a.length >= b.length ? a : b;
}

function capText(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/** Read a response body up to `maxBytes`; cancels the rest. Null if no body. */
async function readBounded(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        const room = Math.max(0, value.byteLength - (bytes - maxBytes));
        out += decoder.decode(value.subarray(0, room), { stream: true });
        await reader.cancel().catch(() => {});
        break;
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock?.();
  }
}

/** Normalise the beta's many spellings of a terminal status. */
export function normalizeStatus(raw: string | undefined): TerminalStatus | undefined {
  if (!raw) return undefined;
  const status = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['completed', 'complete', 'succeeded', 'success', 'done', 'finished'].includes(status)) {
    return 'completed';
  }
  if (['failed', 'failure', 'error', 'errored'].includes(status)) return 'failed';
  if (['cancelled', 'canceled', 'cancel', 'aborted'].includes(status)) return 'cancelled';
  return undefined;
}

function statusFromEventType(eventType: string | undefined): string | undefined {
  if (!eventType) return undefined;
  const tail = eventType.toLowerCase().split(/[._]/).pop() ?? '';
  return ['complete', 'completed', 'failed', 'failure', 'error', 'cancelled', 'canceled'].includes(tail)
    ? tail
    : undefined;
}

/**
 * Read one `event:`/`data:` block from the upstream stream.
 *
 * Tolerant on purpose. Multi-line `data:` is joined per the SSE spec, a
 * comment-only block is ignored, and a payload that is not JSON is dropped
 * rather than thrown — one malformed frame must not kill a running mission.
 */
export function parseSseBlock(block: string): StreamPayload | null {
  if (!block.trim()) return null;

  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    if (trimmed.startsWith('data:')) dataLines.push(trimmed.slice(5).trim());
  }

  const raw = dataLines.join('\n');
  if (!raw || raw === '[DONE]') return null;

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as StreamPayload) : null;
  } catch {
    return null;
  }
}

/** Pull the model's text out of an interaction's step list. */
export function extractOutputText(steps: unknown[], maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
  let out = '';
  for (const raw of steps.slice(0, MAX_STEPS_SCANNED)) {
    if (out.length >= maxChars) break;
    const step = raw as {
      type?: string;
      content?: unknown;
      text?: string;
    };
    if (step?.type !== 'model_output' && !step?.text) continue;

    if (typeof step.text === 'string') {
      out += step.text;
      continue;
    }
    if (Array.isArray(step.content)) {
      for (const part of step.content) {
        if (typeof part === 'string') out += part;
        else if (part && typeof (part as { text?: string }).text === 'string') {
          out += (part as { text: string }).text;
        }
      }
    } else if (typeof step.content === 'string') {
      out += step.content;
    } else if (step.content && typeof (step.content as { text?: string }).text === 'string') {
      out += (step.content as { text: string }).text;
    }
  }
  return capText(out, maxChars);
}

interface ToolCallShape {
  id?: string;
  name: string;
  arguments?: Record<string, unknown>;
}

/** Tool calls embedded in a cumulative step list, in the shapes the beta uses. */
export function extractToolCalls(steps: unknown[]): ToolCallShape[] {
  const calls: ToolCallShape[] = [];
  for (const raw of steps.slice(0, MAX_STEPS_SCANNED)) {
    const step = raw as {
      id?: string;
      type?: string;
      name?: string;
      arguments?: Record<string, unknown>;
      args?: Record<string, unknown>;
      input?: Record<string, unknown>;
      tool_calls?: Array<{ id?: string; name?: string; arguments?: Record<string, unknown> }>;
    };
    if (Array.isArray(step?.tool_calls)) {
      for (const call of step.tool_calls) {
        if (call?.name) calls.push({ id: call.id, name: call.name, arguments: call.arguments });
      }
    } else if (
      step?.name &&
      (step.type === 'tool_call' || step.type === 'function_call' || step.type === 'tool_use')
    ) {
      calls.push({
        id: step.id,
        name: step.name,
        arguments: step.arguments ?? step.args ?? step.input,
      });
    }
  }
  return calls;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** Token usage from one usage object, wherever the beta decided to put it. */
export function extractUsageFrom(
  usage: Record<string, unknown> | undefined,
): { tokensIn?: number; tokensOut?: number } {
  if (!usage) return {};
  const tokensIn = tokenCount(
    usage.input_tokens ?? usage.prompt_token_count ?? usage.input_token_count,
  );
  let tokensOut = tokenCount(
    usage.output_tokens ?? usage.candidates_token_count ?? usage.output_token_count,
  );
  if (tokensOut === undefined) {
    // total_token_count is input+output, never output alone. Only derive the
    // output share when the input share is known and the arithmetic is sane.
    const total = tokenCount(usage.total_token_count ?? usage.total_tokens);
    if (total !== undefined && tokensIn !== undefined && total >= tokensIn) {
      tokensOut = total - tokensIn;
    }
  }
  return { tokensIn, tokensOut };
}

/**
 * Merge usage snapshots. Frames/steps are cumulative, so the largest figure
 * seen is the current one — summing would double-count every re-sent step,
 * and last-wins could move the count backwards on a stale frame.
 */
export function mergeUsage(
  ...parts: Array<{ tokensIn?: number; tokensOut?: number }>
): { tokensIn?: number; tokensOut?: number } {
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;
  for (const part of parts) {
    if (part.tokensIn !== undefined) tokensIn = Math.max(tokensIn ?? 0, part.tokensIn);
    if (part.tokensOut !== undefined) tokensOut = Math.max(tokensOut ?? 0, part.tokensOut);
  }
  return { tokensIn, tokensOut };
}

/** Token usage, wherever the beta decided to put it this week. */
export function extractUsage(steps: unknown[]): { tokensIn?: number; tokensOut?: number } {
  const parts: Array<{ tokensIn?: number; tokensOut?: number }> = [];
  for (const raw of steps.slice(0, MAX_STEPS_SCANNED)) {
    const step = raw as { usage?: Record<string, unknown>; usage_metadata?: Record<string, unknown> };
    parts.push(extractUsageFrom(step?.usage ?? step?.usage_metadata));
  }
  return mergeUsage(...parts);
}

/** A path that looks like something worth handing back to the operator. */
export function findArtifact(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  for (const key of ['TargetFile', 'target_file', 'path', 'file', 'filename']) {
    const value = args[key];
    if (typeof value === 'string' && /\.(apk|zip|tar|tar\.gz|aab|ipa)$/i.test(value)) return value;
  }
  return null;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}
