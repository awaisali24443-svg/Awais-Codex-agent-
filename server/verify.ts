/**
 * Verifying the two credentials this app depends on.
 *
 * A settings screen can tell you a key was stored. It cannot tell you the key
 * works — that requires calling the provider, and the provider's answer is the
 * only answer that counts. This module does exactly that, and nothing else:
 * it never touches the database, never starts the server, and never prints a
 * credential. Run it wherever there is internet (`npm run verify`, or the
 * "Verify integrations" workflow) and it says, in the platform's own words,
 * whether each key is good.
 *
 * Three checks, cheapest first:
 *
 *   1. **Gemini key** — a GET on the models list (key in the `x-goog-api-key`
 *      header, never the URL, where proxies and logs would keep it). One
 *      request, no tokens spent, and it separates "key rejected" from
 *      "network unreachable". A 200 only counts when it is the JSON models
 *      payload — an HTML 200 is a captive portal or proxy, not acceptance.
 *   2. **The agent** — a real mission through the *real* `AntigravityEngine`.
 *      An empty answer is a failure, not a pass.
 *   3. **WhatsApp** — a read-only long poll (`getUpdates`, zero-second
 *      timeout) proves the token authenticates; an optional send puts a
 *      message in the agent's chat. The poll is skipped when a poller is
 *      known to be live locally, because one poll replaces another and a
 *      verification must not knock the real connection offline.
 *
 * Every check has a default timeout that stays armed while the response body
 * is read, every response body read is size-bounded, and everything that can
 * reach a report (summaries, upstream messages, evidence) is sanitized:
 * credentials, key-shaped strings, waIds and other PII never print.
 *
 * Every failure is classified rather than thrown, because "it did not work" is
 * not a useful thing to tell someone at midnight: the difference between a bad
 * key, a bad agent id, an exhausted quota and a blocked network is the whole
 * value of running this.
 */
import { AntigravityEngine } from './engine/antigravity.js';
import { EngineAbortedError, EngineError, type EngineContext, type EngineErrorType } from './engine/types.js';
import { WhatsAppClient, WhatsAppError } from './whatsapp/api.js';
import { fingerprintOf } from './crypto.js';

export const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_AGENT = 'antigravity-preview-09-2026';
export const DEFAULT_WHATSAPP_BASE = 'https://api.whatsapp.com/agent/v1';

/** Default per-check timeouts; a caller signal can only shorten them. */
export const DEFAULT_GEMINI_TIMEOUT_MS = 15_000;
export const DEFAULT_WHATSAPP_TIMEOUT_MS = 15_000;
export const DEFAULT_AGENT_TIMEOUT_MS = 180_000;

/** Hard caps on response bodies read by the cheap checks. */
export const MAX_GEMINI_BODY_BYTES = 4 * 1024 * 1024; // models list is verbose
export const MAX_WHATSAPP_BODY_BYTES = 4 * 1024 * 1024;

const MAX_SUMMARY_CHARS = 500;
const MAX_EVIDENCE_STRING_CHARS = 300;
const MAX_AGENT_TEXT_CHARS = 8_000;

/** A plain-language outcome, plus the machine-readable cause behind it. */
export type Verdict =
  | 'ok'
  | 'not_configured'
  | 'auth_failed'
  | 'agent_unavailable'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'invalid_request'
  | 'upstream_error'
  | 'network'
  | 'timeout'
  /**
   * Another process is polling this agent (409), or a local poller made us
   * skip polling. The token is proven good in the 409 case and merely
   * unproven in the skipped case — either way it is a warning, not a failure:
   * the fix is never "replace the key".
   */
  | 'conflict';

export interface CheckResult {
  /** Which credential or capability was checked. */
  check: 'gemini_key' | 'agent' | 'whatsapp_token' | 'whatsapp_send';
  verdict: Verdict;
  /** One sentence a human can act on. Sanitized before it reaches a report. */
  summary: string;
  /** Where the answer came from, for the record. Never a credential or PII. */
  evidence?: Record<string, unknown>;
  /** How long the check took. */
  ms?: number;
}

const OK: Verdict = 'ok';
const REDACTED = '[redacted]';

// ---------------------------------------------------------------------------
// sanitizing: nothing secret or personal reaches a summary, evidence or report
// ---------------------------------------------------------------------------

/**
 * Scrub a string for display: known secrets verbatim, key/token-shaped
 * strings, credential query parameters, bearer headers, email addresses,
 * waId-style identifiers (`user:<id>`, `wa_id: …`) and bare phone-length
 * digit runs. Control characters (incl. newlines, which would forge extra
 * report lines) collapse to spaces, and the result is length-capped.
 */
export function sanitizeForReport(input: unknown, secrets: readonly string[] = []): string {
  let text = input instanceof Error ? input.message : String(input ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.split(secret).join(REDACTED);
  }
  text = text
    // Credential-bearing query params / assignments, whatever the value shape.
    .replace(/([?&](?:key|api[_-]?key|access[_-]?token|token|secret|password)=)[^&\s"']+/gi, `$1${REDACTED}`)
    .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*[^\s"',}]+/gi, `$1=${REDACTED}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    // Provider key shapes: Google AQ./AIza keys, WhatsApp agent tokens, JWTs.
    .replace(/\bAQ\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/\bAIza[A-Za-z0-9_-]{10,}\b/g, REDACTED)
    .replace(/\bWAA[A-Za-z0-9_-]{10,}\b/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, REDACTED)
    // PII: emails, WhatsApp identifiers, phone-length digit runs.
    .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g, REDACTED)
    .replace(/\buser:\d{5,}\b/g, `user:${REDACTED}`)
    .replace(/\b(wa_?id|phone|recipient(?:_id)?|from)\s*[:=]\s*"?\+?\d[\d\s-]{5,}\d"?/gi, `$1=${REDACTED}`)
    .replace(/\+\d[\d\s-]{8,}\d/g, REDACTED)
    .replace(/\b\d{11,15}\b/g, REDACTED)
    // One line, no control characters.
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > MAX_SUMMARY_CHARS) text = `${text.slice(0, MAX_SUMMARY_CHARS)}…`;
  return text;
}

const SENSITIVE_EVIDENCE_KEY =
  /^(wa_?id|phone|email|name|profile_?name|from|recipient(_id)?|token|api_?key|key|secret|password|authorization|auth|raw|body|text|contacts?|messages?)$/i;

/**
 * Deep-sanitize evidence for printing: sensitive keys are redacted wholesale,
 * strings go through {@link sanitizeForReport}, and depth/width/length are
 * capped. Circular structures, bigints, errors and functions cannot throw or
 * leak through here.
 */
export function sanitizeEvidence(
  value: unknown,
  secrets: readonly string[] = [],
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    const clean = sanitizeForReport(value, secrets);
    return clean.length > MAX_EVIDENCE_STRING_CHARS
      ? `${clean.slice(0, MAX_EVIDENCE_STRING_CHARS)}…`
      : clean;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) return sanitizeForReport(value, secrets);
  if (typeof value !== 'object') return REDACTED;
  if (seen.has(value)) return '[circular]';
  if (depth >= 4) return '[truncated]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 20).map((item) => sanitizeEvidence(item, secrets, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      out[key] = SENSITIVE_EVIDENCE_KEY.test(key)
        ? REDACTED
        : sanitizeEvidence(item, secrets, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

// ---------------------------------------------------------------------------
// timeouts and bounded reads
// ---------------------------------------------------------------------------

/** A positive finite timeout, or the default — never an instant abort. */
function resolveTimeoutMs(timeoutMs: number | undefined, fallback: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.max(1, Math.trunc(timeoutMs))
    : fallback;
}

interface Deadline {
  signal: AbortSignal;
  /** True only when our own timer fired (not a caller abort). */
  timedOut: () => boolean;
  clear: () => void;
}

/**
 * One signal fed by the caller's signal and a default deadline. The timer is
 * cleared only by `clear()` after the body is fully read, so a slow-drip
 * body cannot outlive the timeout.
 */
function deadline(callerSignal: AbortSignal | undefined, timeoutMs: number): Deadline {
  const controller = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    controller.abort(new Error(`timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onCallerAbort = (): void => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) controller.abort(callerSignal.reason);
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => fired,
    clear: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

function combineSignals(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
  if (!a) return b;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  const controller = new AbortController();
  const forward = (signal: AbortSignal): void => controller.abort(signal.reason);
  if (a.aborted) forward(a);
  else a.addEventListener('abort', () => forward(a), { once: true });
  if (b.aborted) forward(b);
  else b.addEventListener('abort', () => forward(b), { once: true });
  return controller.signal;
}

interface BoundedBody {
  text: string;
  truncated: boolean;
}

/**
 * Read a response body with a byte cap and an abort that works mid-body:
 * the read races the signal and cancels the reader, so a body that drips
 * forever (or a fake fetch that ignores signals) still stops at the deadline.
 */
async function readBoundedText(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<BoundedBody> {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let truncated = false;
  const onAbort = (): void => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        truncated = true;
        const keep = value.byteLength - (bytes - maxBytes);
        if (keep > 0) text += decoder.decode(value.subarray(0, keep), { stream: true });
        await reader.cancel(new Error('response body too large')).catch(() => {});
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { text, truncated };
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* already released by cancel */
    }
  }
}

const TOO_LARGE_MARKER = 'verify: response body exceeded size cap';
const NOT_JSON_MARKER = 'verify: 200 response was not JSON (captive portal or proxy?)';

/**
 * Wrap a fetch so the deadline signal is injected into every request (the
 * WhatsApp client's send path takes no signal of its own) and every 200 body
 * is read bounded and must be JSON. An HTML 200 from a captive portal would
 * otherwise parse as "empty inbox / delivered" downstream. Oversize and
 * non-JSON bodies throw marker errors the checks classify as upstream_error.
 */
function guardedFetch(fetchImpl: typeof fetch, signal: AbortSignal, maxBytes: number): typeof fetch {
  return async (input, init) => {
    const res = await fetchImpl(input, { ...init, signal: combineSignals(init?.signal ?? undefined, signal) });
    if (res.status === 204 || res.status === 205 || res.status === 304) return res;
    const { text, truncated } = await readBoundedText(res, maxBytes, signal);
    if (truncated) throw new Error(TOO_LARGE_MARKER);
    if (res.status >= 200 && res.status < 300) {
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        throw new Error(NOT_JSON_MARKER);
      }
      if (parsed === null || typeof parsed !== 'object') throw new Error(NOT_JSON_MARKER);
    }
    return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

// ---------------------------------------------------------------------------
// classification helpers
// ---------------------------------------------------------------------------

/** Turn an engine failure into the same vocabulary the other checks use. */
export function verdictForEngineError(errorType: EngineErrorType): Verdict {
  switch (errorType) {
    case 'auth_failed':
      return 'auth_failed';
    case 'agent_unavailable':
    case 'invalid_request':
      return errorType === 'invalid_request' ? 'invalid_request' : 'agent_unavailable';
    case 'quota_exceeded':
      return 'quota_exceeded';
    case 'rate_limited':
      return 'rate_limited';
    case 'network_error':
      return 'network';
    case 'idle_timeout':
      return 'timeout';
    case 'truncated':
      // Includes "completed with an empty answer": an upstream failure,
      // not a timeout — nothing was still running when it gave up.
      return 'upstream_error';
    default:
      return 'upstream_error';
  }
}

function verdictForWhatsAppError(err: WhatsAppError): Verdict {
  // `forbidden` is a token the platform will not accept: same fix as `auth`.
  if (err.kind === 'auth' || err.kind === 'forbidden') return 'auth_failed';
  if (err.kind === 'rate_limited') return 'rate_limited';
  if (err.kind === 'network') return 'network';
  // One poller per agent. A 409 here means the token is *fine* and something
  // else already holds the connection — usually the other deployment, and the
  // one case where the fix is not to touch the key.
  if (err.kind === 'poll_replaced') return 'conflict';
  if (err.kind === 'not_found') return 'invalid_request';
  if (err.status && err.status >= 500) return 'upstream_error';
  return 'invalid_request';
}

function isNetworkFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code
    ?? (err as { code?: unknown } | null)?.code;
  return /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|network|socket hang up|SSL/i.test(
    `${message} ${typeof code === 'string' ? code : ''}`,
  );
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || /aborted|timed out/i.test(err.message));
}

/**
 * The credential's identity, for the report: a fingerprint says "this is the
 * value I was given" without ever being (or resembling) the value. No mask —
 * first/last characters plus a fingerprint only help a guesser.
 */
export function identify(secret: string): string {
  if (!secret) return '(none)';
  return fingerprintOf(secret);
}

// ---------------------------------------------------------------------------
// 1. the key
// ---------------------------------------------------------------------------

export interface GeminiCheckOptions {
  apiKey: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Default {@link DEFAULT_GEMINI_TIMEOUT_MS}; invalid values fall back to it. */
  timeoutMs?: number;
}

/**
 * Is the key accepted by the API?
 *
 * A GET on the models list is the cheapest request that distinguishes a rejected
 * key from a broken network, and it costs nothing. The key travels in the
 * `x-goog-api-key` header, never the URL.
 */
export async function checkGeminiKey(options: GeminiCheckOptions): Promise<CheckResult> {
  const startedAt = Date.now();
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    return {
      check: 'gemini_key',
      verdict: 'not_configured',
      summary: 'No Gemini key was provided (GEMINI_API_KEY, or store one in Settings).',
    };
  }

  const base = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_GEMINI_TIMEOUT_MS);
  const limit = deadline(options.signal, timeoutMs);

  try {
    const res = await fetchImpl(`${base}/models`, {
      headers: { 'x-goog-api-key': apiKey, accept: 'application/json' },
      signal: limit.signal,
    });
    // Deadline stays armed through the body read; the read itself is capped.
    const { text, truncated } = await readBoundedText(res, MAX_GEMINI_BODY_BYTES, limit.signal);
    const ms = Date.now() - startedAt;

    if (res.ok) {
      // A 200 is only acceptance if it is the models payload. HTML (captive
      // portal, proxy login page) or any other shape proves nothing.
      let count: number | null = null;
      try {
        const body = JSON.parse(text) as { models?: unknown };
        count = Array.isArray(body.models) ? body.models.length : null;
      } catch {
        count = null;
      }
      if (count === null) {
        return {
          check: 'gemini_key',
          verdict: 'upstream_error',
          summary:
            `The API answered ${res.status} but not with the models list — ` +
            'this looks like a captive portal or proxy intercepting the request, so the key was not actually checked.',
          evidence: {
            status: res.status,
            contentType: sanitizeForReport(res.headers.get('content-type') ?? '', [apiKey]),
            truncated,
            fingerprint: fingerprintOf(apiKey),
          },
          ms,
        };
      }
      return {
        check: 'gemini_key',
        verdict: OK,
        summary: `Key accepted — ${count} models visible to it.`,
        evidence: { status: res.status, models: count, fingerprint: fingerprintOf(apiKey) },
        ms,
      };
    }

    // The API's own words are more useful than any paraphrase of them — once
    // scrubbed of anything key-shaped the upstream chose to echo back.
    let apiMessage = text.slice(0, 300);
    let apiReason = '';
    try {
      const body = JSON.parse(text) as { error?: { message?: string; status?: string } };
      apiMessage = body.error?.message ?? apiMessage;
      apiReason = body.error?.status ?? '';
    } catch {
      /* not JSON: keep the raw prefix, sanitized below */
    }
    apiMessage = sanitizeForReport(apiMessage, [apiKey]);
    apiReason = sanitizeForReport(apiReason, [apiKey]);

    const verdict: Verdict =
      res.status === 401 || res.status === 403 || /API key not valid|API_KEY_INVALID/i.test(apiMessage)
        ? 'auth_failed'
        : res.status === 429
          ? 'rate_limited'
          : res.status >= 500
            ? 'upstream_error'
            : 'invalid_request';

    return {
      check: 'gemini_key',
      verdict,
      summary:
        verdict === 'auth_failed'
          ? `The API rejected this key: ${apiMessage}`
          : `The API answered ${res.status}: ${apiMessage}`,
      evidence: { status: res.status, reason: apiReason, truncated, fingerprint: fingerprintOf(apiKey) },
      ms,
    };
  } catch (err) {
    const ms = Date.now() - startedAt;
    if (limit.timedOut() || options.signal?.aborted || isAbort(err)) {
      return {
        check: 'gemini_key',
        verdict: 'timeout',
        summary: limit.timedOut()
          ? `The models check did not finish within ${Math.round(timeoutMs / 1000)}s (including reading the response).`
          : 'The models check was aborted before it finished.',
        evidence: { fingerprint: fingerprintOf(apiKey) },
        ms,
      };
    }
    return {
      check: 'gemini_key',
      verdict: isNetworkFailure(err) ? 'network' : 'upstream_error',
      summary: `Could not reach ${sanitizeForReport(base, [apiKey])} — ${sanitizeForReport(err, [apiKey])}. If this machine has no outbound internet, the check has to run somewhere that does.`,
      evidence: { fingerprint: fingerprintOf(apiKey) },
      ms,
    };
  } finally {
    limit.clear();
  }
}

// ---------------------------------------------------------------------------
// 2. the agent
// ---------------------------------------------------------------------------

export interface AgentCheckOptions {
  apiKey: string;
  agent?: string;
  apiBase?: string;
  /** Kept tiny on purpose: this is a smoke test, not a mission. */
  prompt?: string;
  fetchImpl?: typeof fetch;
  /** Default {@link DEFAULT_AGENT_TIMEOUT_MS}; invalid values fall back to it. */
  timeoutMs?: number;
  maxTotalTokens?: number;
  signal?: AbortSignal;
}

export interface AgentCheckResult extends CheckResult {
  text?: string;
  thinking?: string;
  interactionId?: string;
  environmentId?: string;
  toolCalls?: string[];
  tokensIn?: number;
  tokensOut?: number;
}

/**
 * Does the configured agent actually answer?
 *
 * This runs the production engine — the same class, the same request shape, the
 * same continuation fields — with a hand-built context, so a pass here means the
 * real path works rather than that a hand-written probe does. It costs one
 * interaction, so the prompt is deliberately trivial. Completing with an empty
 * answer is a failure: nothing was proven.
 */
export async function checkAgent(options: AgentCheckOptions): Promise<AgentCheckResult> {
  const startedAt = Date.now();
  const apiKey = options.apiKey.trim();
  const agent = (options.agent ?? '').trim() || DEFAULT_AGENT;
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_AGENT_TIMEOUT_MS);

  if (!apiKey) {
    return {
      check: 'agent',
      verdict: 'not_configured',
      summary: 'No Gemini key was provided, so the agent cannot be tried.',
    };
  }

  const engine = new AntigravityEngine({
    apiKey,
    agent,
    apiBase: options.apiBase,
    maxTotalTokens: options.maxTotalTokens,
    fetchImpl: options.fetchImpl,
  });

  const answer: string[] = [];
  const thinking: string[] = [];
  const toolCalls: string[] = [];
  let answerChars = 0;
  let thinkingChars = 0;
  const limit = deadline(options.signal, timeoutMs);

  const ctx: EngineContext = {
    runId: 'verify',
    signal: limit.signal,
    previousInteractionId: null,
    environmentId: null,
    text: (chunk) => {
      if (answerChars < MAX_AGENT_TEXT_CHARS) {
        answer.push(chunk.slice(0, MAX_AGENT_TEXT_CHARS - answerChars));
        answerChars += chunk.length;
      }
    },
    thinking: (chunk) => {
      if (thinkingChars < MAX_AGENT_TEXT_CHARS) {
        thinking.push(chunk.slice(0, MAX_AGENT_TEXT_CHARS - thinkingChars));
        thinkingChars += chunk.length;
      }
    },
    tool: (name) => {
      if (toolCalls.length < 50) toolCalls.push(sanitizeForReport(name, [apiKey]).slice(0, 100));
    },
    toolResult: () => {},
    log: () => {},
  };

  try {
    const result = await engine.run(options.prompt ?? 'Reply with the single word: ready', ctx);
    const text = (result.text || answer.join('')).trim().slice(0, MAX_AGENT_TEXT_CHARS);
    const ms = Date.now() - startedAt;

    if (!text) {
      return {
        check: 'agent',
        verdict: 'upstream_error',
        summary: `Agent "${sanitizeForReport(agent, [apiKey])}" completed without answering (empty response), so it is not verified.`,
        evidence: { agent, emptyAnswer: true, interactionId: result.interactionId ?? null, toolCalls },
        text,
        thinking: thinking.join(''),
        interactionId: result.interactionId,
        environmentId: result.environmentId,
        toolCalls,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        ms,
      };
    }

    return {
      check: 'agent',
      verdict: OK,
      summary: `Agent "${sanitizeForReport(agent, [apiKey])}" answered: ${sanitizeForReport(text.slice(0, 200), [apiKey])}`,
      evidence: { agent, interactionId: result.interactionId ?? null, toolCalls },
      text,
      thinking: thinking.join(''),
      interactionId: result.interactionId,
      environmentId: result.environmentId,
      toolCalls,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      ms,
    };
  } catch (err) {
    const ms = Date.now() - startedAt;

    // A definite engine verdict (bad key, missing agent, quota) outranks an
    // abort that happened to race it; only abort-shaped failures are timeouts.
    const definite =
      err instanceof EngineError &&
      ['auth_failed', 'agent_unavailable', 'quota_exceeded', 'rate_limited', 'invalid_request'].includes(
        err.errorType,
      );

    if (!definite && (err instanceof EngineAbortedError || limit.timedOut() || options.signal?.aborted)) {
      return {
        check: 'agent',
        verdict: 'timeout',
        summary: limit.timedOut()
          ? `The agent did not finish within ${Math.round(timeoutMs / 1000)}s.`
          : 'The agent check was aborted before it finished.',
        evidence: { agent },
        ms,
      };
    }

    if (err instanceof EngineError) {
      const verdict = verdictForEngineError(err.errorType);
      const message = sanitizeForReport(err.message, [apiKey]);
      return {
        check: 'agent',
        verdict,
        summary:
          verdict === 'auth_failed'
            ? `The agent refused the key: ${message}`
            : verdict === 'agent_unavailable'
              ? `Agent "${sanitizeForReport(agent, [apiKey])}" is not available: ${message}. The date suffix on the agent id changes — check ANTIGRAVITY_AGENT.`
              : `Agent check failed (${err.errorType}): ${message}`,
        evidence: {
          agent,
          errorType: err.errorType,
          status: err.status ?? null,
          retryable: err.retryable,
          ...(err.errorType === 'truncated' && !answer.join('').trim() ? { emptyAnswer: true } : {}),
        },
        ms,
      };
    }

    return {
      check: 'agent',
      verdict: isNetworkFailure(err) ? 'network' : 'upstream_error',
      summary: `Agent check failed: ${sanitizeForReport(err, [apiKey])}`,
      evidence: { agent },
      ms,
    };
  } finally {
    limit.clear();
  }
}

// ---------------------------------------------------------------------------
// 3. WhatsApp
// ---------------------------------------------------------------------------

export interface WhatsAppCheckOptions {
  token: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Default {@link DEFAULT_WHATSAPP_TIMEOUT_MS}; invalid values fall back to it. */
  timeoutMs?: number;
  /**
   * A poller for this agent is live in this deployment. Polling to verify
   * would replace it (one poller per agent), so the token check is skipped
   * with a `conflict` warning instead. Defaults to detecting an explicit
   * `POLLER_ENABLED=true`-style environment.
   */
  localPollerActive?: boolean;
  /** Explicitly poll anyway, knowing it replaces the local poller. */
  allowReplacingLocalPoller?: boolean;
}

function localPollerFromEnv(): boolean {
  return ['1', 'true', 'yes', 'on'].includes((process.env.POLLER_ENABLED ?? '').trim().toLowerCase());
}

/** Classify a failure shared by both WhatsApp checks. */
function whatsappFailure(
  check: 'whatsapp_token' | 'whatsapp_send',
  err: unknown,
  token: string,
  limit: Deadline,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  ms: number,
): CheckResult {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes(TOO_LARGE_MARKER) || message.includes(NOT_JSON_MARKER)) {
    return {
      check,
      verdict: 'upstream_error',
      summary: message.includes(TOO_LARGE_MARKER)
        ? 'The platform returned an oversized response, so the check could not be trusted.'
        : 'The platform answered 200 with a non-JSON body — this looks like a captive portal or proxy, so the token was not actually checked.',
      evidence: { fingerprint: fingerprintOf(token) },
      ms,
    };
  }
  if (limit.timedOut() || callerSignal?.aborted || (err instanceof WhatsAppError && err.kind === 'aborted')) {
    return {
      check,
      verdict: 'timeout',
      summary: limit.timedOut()
        ? `The WhatsApp check did not finish within ${Math.round(timeoutMs / 1000)}s (including reading the response).`
        : 'The WhatsApp check was aborted before it finished.',
      evidence: { fingerprint: fingerprintOf(token) },
      ms,
    };
  }
  if (err instanceof WhatsAppError) {
    const verdict = verdictForWhatsAppError(err);
    const detail = sanitizeForReport(err.message, [token]);
    return {
      check,
      verdict,
      summary:
        verdict === 'network'
          ? `Could not reach the WhatsApp Agent Platform — ${detail}. This check needs outbound internet from wherever it runs.`
          : verdict === 'auth_failed'
            ? check === 'whatsapp_send'
              ? `The platform refused the send because the token is not valid: ${detail}`
              : `The platform rejected this token: ${detail}. Generate a new API key in WhatsApp → Settings → Agents → the agent's chat → Chat info.`
            : verdict === 'conflict'
              ? 'Another process is already polling this agent, so the token works — that connection is just held elsewhere. Exactly one poller is allowed; set POLLER_ENABLED=false on whichever host should stay quiet.'
              : `The platform answered: ${detail}`,
      evidence: { status: err.status ?? null, kind: err.kind, fingerprint: fingerprintOf(token) },
      ms,
    };
  }
  return {
    check,
    verdict: isNetworkFailure(err) ? 'network' : 'upstream_error',
    summary: `Could not reach the WhatsApp Agent Platform — ${sanitizeForReport(err, [token])}. This check needs outbound internet.`,
    evidence: { fingerprint: fingerprintOf(token) },
    ms,
  };
}

/**
 * Does the token authenticate?
 *
 * A zero-second long poll is the read-only way to ask: 204 means "nothing
 * waiting, and your token is fine", 200 means the same with messages attached.
 * Nothing is consumed and nothing is sent. But the poll itself claims the
 * agent's single poller slot, so when a poller is live locally this check
 * refuses to replace it and reports `conflict` (a warning) without polling.
 */
export async function checkWhatsAppToken(options: WhatsAppCheckOptions): Promise<CheckResult> {
  const startedAt = Date.now();
  const token = options.token.trim();
  if (!token) {
    return {
      check: 'whatsapp_token',
      verdict: 'not_configured',
      summary:
        'No WhatsApp token was provided (WHATSAPP_TOKEN, or store the agent API key in Settings).',
    };
  }

  const localPollerActive = options.localPollerActive ?? localPollerFromEnv();
  if (localPollerActive && !options.allowReplacingLocalPoller) {
    return {
      check: 'whatsapp_token',
      verdict: 'conflict',
      summary:
        'Skipped the token poll: a poller for this agent is live locally and polling here would replace it. ' +
        'The token was not re-proven; check the running poller\'s health, or run verify where POLLER_ENABLED is not set.',
      evidence: { skippedPoll: true, localPollerActive: true, tokenProven: false, fingerprint: fingerprintOf(token) },
      ms: Date.now() - startedAt,
    };
  }

  const timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_WHATSAPP_TIMEOUT_MS);
  const limit = deadline(options.signal, timeoutMs);
  try {
    const client = new WhatsAppClient({
      token,
      baseUrl: options.baseUrl,
      fetchImpl: guardedFetch(options.fetchImpl ?? fetch, limit.signal, MAX_WHATSAPP_BODY_BYTES),
    });
    const updates = await client.getUpdates({ timeoutSeconds: 0, signal: limit.signal });
    const ms = Date.now() - startedAt;

    const pending = updates?.messages?.length ?? 0;
    return {
      check: 'whatsapp_token',
      verdict: OK,
      summary:
        pending > 0
          ? `Token accepted — ${pending} message(s) waiting in the agent's inbox.`
          : 'Token accepted — the agent\'s inbox is empty and the connection is live.',
      // Counts only: message contents, contacts and waIds are PII and stay out.
      evidence: {
        status: updates ? 200 : 204,
        pending,
        nextOffset: updates?.nextOffset ?? null,
        fingerprint: fingerprintOf(token),
      },
      ms,
    };
  } catch (err) {
    return whatsappFailure(
      'whatsapp_token',
      err,
      token,
      limit,
      timeoutMs,
      options.signal,
      Date.now() - startedAt,
    );
  } finally {
    limit.clear();
  }
}

/**
 * Put a test message in the agent's chat.
 *
 * The platform routes a send to the single account that created the agent, which
 * is why no recipient is passed: there is exactly one place a message can go,
 * and guessing an identifier is how a send ends up somewhere unintended. The
 * recipient waId the platform echoes back is PII and is never reported.
 */
export async function sendWhatsAppTestMessage(
  options: WhatsAppCheckOptions & { text?: string },
): Promise<CheckResult> {
  const startedAt = Date.now();
  const token = options.token.trim();
  if (!token) {
    return {
      check: 'whatsapp_send',
      verdict: 'not_configured',
      summary: 'No WhatsApp token was provided, so nothing could be sent.',
    };
  }

  const text =
    options.text ??
    'Awais Codex check-in: this connection works. Reply with any task and it will run.';

  const timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_WHATSAPP_TIMEOUT_MS);
  const limit = deadline(options.signal, timeoutMs);
  try {
    const client = new WhatsAppClient({
      token,
      baseUrl: options.baseUrl,
      fetchImpl: guardedFetch(options.fetchImpl ?? fetch, limit.signal, MAX_WHATSAPP_BODY_BYTES),
    });
    const { messageId } = await client.sendText(text);
    const safeId = messageId ? sanitizeForReport(messageId, [token]) : null;
    return {
      check: 'whatsapp_send',
      verdict: OK,
      summary: `Message delivered to the agent's chat${safeId ? ` (id ${safeId})` : ''}. It should be on your phone now.`,
      evidence: { status: 200, messageId: safeId, fingerprint: fingerprintOf(token) },
      ms: Date.now() - startedAt,
    };
  } catch (err) {
    return whatsappFailure(
      'whatsapp_send',
      err,
      token,
      limit,
      timeoutMs,
      options.signal,
      Date.now() - startedAt,
    );
  } finally {
    limit.clear();
  }
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

const MARK: Record<Verdict, string> = {
  ok: 'PASS',
  not_configured: 'SKIP',
  auth_failed: 'FAIL',
  agent_unavailable: 'FAIL',
  quota_exceeded: 'FAIL',
  rate_limited: 'FAIL',
  invalid_request: 'FAIL',
  upstream_error: 'FAIL',
  network: 'FAIL',
  timeout: 'FAIL',
  // Token proven (409) or poll deliberately skipped: warn, never fail.
  conflict: 'WARN',
};

function markFor(verdict: Verdict): string {
  return MARK[verdict] ?? 'FAIL';
}

/**
 * A report with no credentials or PII in it — asserted by the tests. Summaries
 * and evidence are sanitized here as well as at the source, so even a result
 * constructed elsewhere cannot leak through the report; unknown verdicts and
 * circular evidence degrade to FAIL / `[circular]` instead of throwing.
 */
export function formatReport(results: CheckResult[]): string {
  const lines = results.map((result, index) => {
    const timing =
      typeof result.ms === 'number' && Number.isFinite(result.ms) ? ` (${Math.round(result.ms)} ms)` : '';
    const detail = result.evidence
      ? `\n     evidence: ${JSON.stringify(sanitizeEvidence(result.evidence))}`
      : '';
    return `${index + 1}. [${markFor(result.verdict)}] ${sanitizeForReport(result.check)}${timing}\n     ${sanitizeForReport(result.summary)}${detail}`;
  });

  const failed = results.filter((r) => markFor(r.verdict) === 'FAIL').length;
  const skipped = results.filter((r) => r.verdict === 'not_configured').length;
  const warned = results.filter((r) => r.verdict === 'conflict').length;
  const passed = results.filter((r) => r.verdict === 'ok').length;

  const header = [
    'Awais Codex — credential verification',
    `${passed} passed · ${failed} failed · ${skipped} skipped` +
      (warned ? ` · ${warned} warning${warned === 1 ? '' : 's'}` : ''),
    '',
  ].join('\n');

  return `${header}${lines.join('\n')}\n`;
}

export function hasFailure(results: CheckResult[]): boolean {
  return results.some((result) => markFor(result.verdict) === 'FAIL');
}
