/**
 * WhatsApp Agent Platform client — the wire, and nothing else.
 *
 * This speaks `POST /messages`, `GET /updates` and `POST /statuses` against
 * `https://api.whatsapp.com/agent/v1` (overridable, so tests point it at a
 * local fake). It knows nothing about runs, tasks or the database: the poller
 * above it decides what an inbound message means.
 *
 * The facts that shape every line here, all from the platform's own contract:
 *
 *   ONE RECIPIENT
 *     An agent has exactly one recipient — its creator. `to` is optional and
 *     must be the `user:<id>` the platform gave us on an inbound message, so
 *     the id is learned from traffic and passed back unchanged, never typed in.
 *
 *   SENDS ARE NOT IDEMPOTENT
 *     A 4xx means it was not sent and a retry fails the same way; a 429 or a
 *     503/131016 means it was not sent and a retry is safe; a 500 or a dropped
 *     connection means *unknown*, and a blind retry can deliver twice. So sends
 *     are never retried here — the caller decides, and the answer is no.
 *
 *   ORDER IS NOT PRESERVED UNDER CONCURRENCY
 *     Two sends in flight at once can arrive out of order, so every send goes
 *     through one caller-side queue (see the poller).
 *
 *   MARKING READ DELETES
 *     A message leaves the platform's buffer the moment it is marked read, so
 *     read receipts are sent only after the message is safely recorded.
 */

export const DEFAULT_API_BASE = 'https://api.whatsapp.com/agent/v1';

/** Documented cap on a text body. Longer replies must be split. */
export const MAX_TEXT_CHARS = 4_096;

export type WaErrorKind =
  | 'aborted'
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'invalid'
  | 'rate_limited'
  | 'poll_replaced'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'unknown';

export class WhatsAppError extends Error {
  constructor(
    message: string,
    readonly kind: WaErrorKind,
    readonly status?: number,
    readonly code?: number,
    readonly retryAfterMs?: number,
    /**
     * Machine-readable sub-reason the caller must act on, beyond `kind`.
     * `offset_regressed`: the platform's `next_offset` is below the offset we
     * requested, so that offset belongs to a different sequence (a replaced
     * token's new agent, or a reset platform sequence). Retrying the same
     * offset can never succeed — the poller must re-baseline at the head.
     */
    readonly reason?: 'offset_regressed',
  ) {
    super(message);
    this.name = 'WhatsAppError';
  }

  /**
   * Safe to retry: the platform said it did not deliver. Deliberately excludes
   * `server` and `network`, where the message may well have gone out.
   */
  get retryable(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'unavailable';
  }
}

export interface InboundMessage {
  /** wamid — the platform's message id, and our idempotency key. */
  id: string;
  /** `user:<id>`; also the value to send back to. */
  from: string;
  timestamp: number | null;
  type: string;
  /** Present for `type: 'text'`. */
  text: string;
  /** Quote context, when the user replied to one of our messages. */
  contextId: string | null;
  profileName: string | null;
}

export interface InboundStatus {
  id: string;
  status: string;
  recipient: string | null;
  timestamp: number | null;
}

export interface Updates {
  messages: InboundMessage[];
  statuses: InboundStatus[];
  contacts: Array<{ waId: string; name: string | null }>;
  /**
   * The platform's 64-bit poll cursor as an exact decimal string. It must
   * never pass through a JS `number`: past 2^53 that silently rounds, and a
   * rounded cursor replays or skips entries. Compare with `BigInt(...)`.
   */
  nextOffset: string;
  agentId: string | null;
  /** Entries dropped as malformed (e.g. a message with no id). */
  dropped: number;
  raw: unknown;
}

/** Largest value the platform's signed 64-bit cursor can hold. */
export const MAX_CURSOR_OFFSET = 9_223_372_036_854_775_807n;

/** Cap on a server-supplied Retry-After, so one header cannot park the loop. */
export const MAX_RETRY_AFTER_MS = 300_000;

/**
 * Validate a cursor from any source and return its exact decimal string.
 * Numbers are accepted only when they are safe integers — anything larger has
 * already lost precision and must arrive as a string or bigint instead.
 */
export function normalizeCursorOffset(value: string | bigint | number): string {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new WhatsAppError(`poll offset ${value} is not an exact integer`, 'invalid');
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new WhatsAppError('poll offset is missing or not an integer', 'invalid');
  }
  if (parsed < 0n || parsed > MAX_CURSOR_OFFSET) {
    throw new WhatsAppError(`poll offset ${parsed} is outside the 64-bit cursor range`, 'invalid');
  }
  return parsed.toString();
}

export interface WhatsAppOptions {
  /**
   * The platform token, or a function returning the current one.
   *
   * The function form lets a token stored in Settings start working on the next
   * poll rather than after a redeploy — the client is constructed once, but it
   * reads the credential per request.
   */
  token: string | (() => string);
  baseUrl?: string;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  /** Extra slack on top of the long-poll window before the socket is aborted. */
  timeoutSlackMs?: number;
}

interface FetchOutcome {
  status: number;
  headers: Headers;
  text: string;
}

function parseErrorCode(body: unknown): number | undefined {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof error?.code === 'number' ? error.code : undefined;
}

function parseErrorMessage(body: unknown, fallback: string): string {
  const error = (body as { error?: { message?: unknown; details?: unknown } } | null)?.error;
  const message = typeof error?.message === 'string' ? error.message : fallback;
  const details = typeof error?.details === 'string' ? ` (${error.details})` : '';
  return `${message}${details}`;
}

/** Map status + platform error code onto something the poller can act on. */
function classify(status: number, code: number | undefined, message: string): WaErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  // 409 (1752041) means a newer poll replaced ours: one poll per agent.
  if (status === 409) return 'poll_replaced';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 422) {
    // 100 = malformed request or bad token; 190 = missing/malformed header.
    return code === 190 ? 'auth' : 'invalid';
  }
  // Any 503 means "not delivered, retry is safe" per the contract comment at
  // the top of this file — with or without the 131016 code attached.
  if (status === 503) return 'unavailable';
  if (status >= 500) return 'server';
  return 'unknown';
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000));
  }
  const when = Date.parse(raw);
  return Number.isFinite(when)
    ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, when - Date.now()))
    : undefined;
}

/**
 * Split a reply into platform-legal chunks.
 *
 * Breaks on the last paragraph, then sentence, then word boundary so a chunk
 * never lands mid-word. A single unbreakable run longer than the cap is cut
 * hard — losing a line break is better than failing to deliver the answer.
 *
 * Content is preserved as written: chunks are not trimmed, so indented code
 * keeps its indentation (only the separator a chunk broke on is consumed),
 * and a hard cut never splits a surrogate pair.
 */
export function splitText(text: string, limit = MAX_TEXT_CHARS): string[] {
  if (!Number.isFinite(limit) || Math.floor(limit) < 1) {
    throw new RangeError(`splitText limit must be a positive integer, got ${limit}`);
  }
  const cap = Math.floor(limit);
  if (!text.trim()) return [];
  if (text.length <= cap) return [text];

  const chunks: string[] = [];
  let rest = text;
  while (rest.length > cap) {
    const window = rest.slice(0, cap);
    // Candidate breaks: [where the chunk ends, separator chars to skip].
    // A sentence break keeps its full stop and skips only the space.
    const sentence = window.lastIndexOf('. ');
    const candidates: Array<[number, number]> = [
      [window.lastIndexOf('\n\n'), 2],
      [window.lastIndexOf('\n'), 1],
      [sentence === -1 ? -1 : sentence + 1, 1],
      [window.lastIndexOf(' '), 1],
    ];
    // Preference order, not latest position: a space inside the next line's
    // indentation must not beat the newline before it.
    let cut = -1;
    let separator = 0;
    for (const [index, length] of candidates) {
      if (index > cap * 0.5) {
        cut = index;
        separator = length;
        break;
      }
    }

    let at: number;
    let skip: number;
    if (cut !== -1) {
      // Break on the separator: the chunk ends before it, the next chunk
      // starts after it — with any indentation that followed it intact.
      at = cut;
      skip = separator;
    } else {
      at = cap;
      skip = 0;
      // Never split a surrogate pair across chunks.
      const last = rest.charCodeAt(at - 1);
      const next = rest.charCodeAt(at);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        at = at > 1 ? at - 1 : at + 1;
      }
    }
    const chunk = rest.slice(0, at);
    if (chunk.trim()) chunks.push(chunk);
    rest = rest.slice(at + skip);
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

export class WhatsAppClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutSlackMs: number;

  /** Accept either a plain token or a getter that reads the current one. */
  private static resolveToken(token: string | (() => string)): string {
    return (typeof token === 'function' ? token() : token).trim();
  }

  constructor(private readonly options: WhatsAppOptions) {
    if (!WhatsAppClient.resolveToken(options.token)) {
      throw new Error('WhatsAppClient: token is required');
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    const slack = options.timeoutSlackMs ?? 15_000;
    this.timeoutSlackMs = Number.isFinite(slack) ? Math.max(0, slack) : 15_000;
  }

  private async call(
    path: string,
    init: {
      method: string;
      body?: unknown;
      query?: Record<string, string | number>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<FetchOutcome> {
    // An already-aborted caller must not put a request on the wire at all —
    // least of all a send, which cannot be unsent.
    if (init.signal?.aborted) {
      throw new WhatsAppError(`call to ${path} aborted`, 'aborted');
    }
    const token = WhatsAppClient.resolveToken(this.options.token);
    if (!token) {
      throw new WhatsAppError('WhatsApp token is missing', 'auth');
    }

    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      url.searchParams.set(key, String(value));
    }

    // The read timeout must outlast the long poll, or every empty poll would
    // look like a network failure.
    const budget = Math.max(0, init.timeoutMs ?? 30_000) + this.timeoutSlackMs;

    // One controller fed by two sources: the wall clock and the caller's stop
    // signal. A 25-second long poll means `AbortSignal.timeout` alone would
    // make shutdown wait out the whole window. Both stay armed until the
    // body is fully consumed: headers arriving is not the request finishing,
    // and a stalled body would otherwise hang the sender queue/poll loop
    // forever with no way for shutdown to interrupt it.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('request timed out'));
    }, budget);
    const onExternalAbort = (): void => controller.abort(new Error('aborted'));
    init.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await this.fetchImpl(url, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text };
    } catch (err) {
      if (init.signal?.aborted) throw new WhatsAppError(`call to ${path} aborted`, 'aborted');
      if (timedOut) {
        throw new WhatsAppError(`call to ${path} timed out after ${budget}ms`, 'network');
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new WhatsAppError(`network failure calling ${path}: ${message}`, 'network');
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private static parseJson(text: string): unknown {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /**
   * Long-poll for inbound updates.
   *
   * Returns `null` for the 204 that means "nothing yet" — and a 204 carries no
   * `next_offset`, so the caller must re-poll with the same offset.
   */
  async getUpdates(options: {
    /** Exact 64-bit cursor; a number is accepted only if it is a safe integer. */
    offset?: string | bigint | number | null;
    limit?: number;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  } = {}): Promise<Updates | null> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
    const timeoutSeconds = Math.min(Math.max(Math.trunc(options.timeoutSeconds ?? 25), 0), 25);
    const query: Record<string, string | number> = { limit, timeout: timeoutSeconds };
    // Omitting `offset` resolves to the head *at request time*; only ever done
    // once, on a first run with no stored cursor. After that the stored value
    // is passed explicitly so nothing can slip between two polls.
    const requestedOffset =
      options.offset === null || options.offset === undefined
        ? null
        : normalizeCursorOffset(options.offset);
    if (requestedOffset !== null) query.offset = requestedOffset;

    const outcome = await this.call('/updates', {
      method: 'GET',
      query,
      timeoutMs: timeoutSeconds * 1000,
      signal: options.signal,
    });

    if (outcome.status === 204) return null;

    const body = WhatsAppClient.parseJson(outcome.text);
    if (outcome.status !== 200) {
      const code = parseErrorCode(body);
      throw new WhatsAppError(
        parseErrorMessage(body, `updates failed with HTTP ${outcome.status}`),
        classify(outcome.status, code, outcome.text),
        outcome.status,
        code,
        retryAfterMs(outcome.headers),
      );
    }

    // Read next_offset from the raw text: JSON.parse would already have
    // rounded a value past 2^53 before parseUpdates ever saw it.
    const updates = parseUpdates(body, extractRawNextOffset(outcome.text));
    if (requestedOffset !== null && BigInt(updates.nextOffset) < BigInt(requestedOffset)) {
      // A regressing cursor would replay the whole buffer; refuse the batch.
      // The requested offset is not "trusted" here — it is foreign to the
      // sequence now answering (token replaced with a new agent, or the
      // platform reset its sequence), so retrying it would wedge the poller
      // in a permanent error loop. `reason` tells the caller to re-baseline
      // at the head instead of backing off and retrying the same offset.
      throw new WhatsAppError(
        `next_offset ${updates.nextOffset} regressed below requested offset ${requestedOffset}`,
        'invalid',
        outcome.status,
        undefined,
        undefined,
        'offset_regressed',
      );
    }
    return updates;
  }

  async sendText(
    body: string,
    options: { replyTo?: string | null; previewUrl?: boolean } = {},
  ): Promise<{ messageId: string | null; waId: string | null }> {
    if (!body.trim()) {
      throw new WhatsAppError('text is empty; nothing to send', 'invalid');
    }
    if (body.length > MAX_TEXT_CHARS) {
      throw new WhatsAppError(
        `text is ${body.length} characters; the platform caps a message at ${MAX_TEXT_CHARS}`,
        'invalid',
      );
    }

    const payload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      type: 'text',
      text: options.previewUrl ? { body, preview_url: true } : { body },
    };
    // Omitted deliberately: the platform knows the single recipient. Passing an
    // id we did not learn from traffic is how a send goes to the wrong place.
    if (options.replyTo) payload.context = { message_id: options.replyTo };

    const outcome = await this.call('/messages', { method: 'POST', body: payload });
    const parsed = WhatsAppClient.parseJson(outcome.text);

    if (outcome.status < 200 || outcome.status >= 300) {
      const code = parseErrorCode(parsed);
      throw new WhatsAppError(
        parseErrorMessage(parsed, `send failed with HTTP ${outcome.status}`),
        classify(outcome.status, code, outcome.text),
        outcome.status,
        code,
        retryAfterMs(outcome.headers),
      );
    }

    const messages = (parsed as { messages?: Array<{ id?: unknown }> } | null)?.messages;
    const messageId = typeof messages?.[0]?.id === 'string' ? messages[0].id : null;
    if (!messageId) {
      // A 2xx we cannot parse is not proof of delivery. `unknown` is not
      // retryable, so the caller will not blindly send a duplicate.
      throw new WhatsAppError(
        'send response carried no message id; delivery is unknown',
        'unknown',
        outcome.status,
      );
    }
    const waId = (parsed as { contacts?: Array<{ wa_id?: unknown }> } | null)?.contacts?.[0]?.wa_id;
    return {
      messageId,
      waId: typeof waId === 'string' ? waId : null,
    };
  }

  /**
   * Mark a message read — optionally raising the typing indicator in the same
   * call, which is what makes the phone show "typing…" while the agent works.
   *
   * This *removes* the message from the platform's replay buffer, so the caller
   * must have persisted it first.
   */
  async markRead(messageId: string, options: { typing?: boolean } = {}): Promise<void> {
    const payload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    };
    if (options.typing) payload.typing_indicator = { type: 'text' };

    const outcome = await this.call('/statuses', { method: 'POST', body: payload });
    if (
      outcome.status >= 200 &&
      outcome.status < 300 &&
      (WhatsAppClient.parseJson(outcome.text) as { success?: unknown } | null)?.success === false
    ) {
      throw new WhatsAppError('status update was refused by the platform', 'unknown', outcome.status);
    }
    if (outcome.status < 200 || outcome.status >= 300) {
      const parsed = WhatsAppClient.parseJson(outcome.text);
      const code = parseErrorCode(parsed);
      throw new WhatsAppError(
        parseErrorMessage(parsed, `status update failed with HTTP ${outcome.status}`),
        classify(outcome.status, code, outcome.text),
        outcome.status,
        code,
        retryAfterMs(outcome.headers),
      );
    }
  }
}

/**
 * The last `"next_offset": <integer>` token in the raw body, as text. The
 * root field rides after `entry`, and a lookalike inside a message string is
 * backslash-escaped in raw JSON, so the last unescaped match is the cursor.
 */
function extractRawNextOffset(text: string): string | undefined {
  let found: string | undefined;
  for (const match of text.matchAll(/"next_offset"\s*:\s*"?(-?\d+)"?/g)) {
    found = match[1];
  }
  return found;
}

/**
 * The platform delivers a webhook-shaped envelope even through the poll:
 *
 *   { object, entry: [{ id, changes: [{ field, value: { messages, statuses,
 *     contacts } }] }], next_offset }
 *
 * Several changes can ride in one poll, so messages are flattened — and parsed
 * defensively, because a malformed entry must not take the whole loop down.
 */
export function parseUpdates(body: unknown, rawNextOffset?: string): Updates {
  const root = (body ?? {}) as {
    entry?: unknown;
    next_offset?: unknown;
  };

  // A 200 without a usable next_offset must not become offset 0 — that is a
  // full replay of the buffer. Refuse the batch; the caller retries from the
  // cursor it already has. (The 204 "nothing yet" case never reaches here.)
  const nextOffset = normalizeCursorOffset(
    (rawNextOffset ?? root.next_offset) as string | bigint | number,
  );

  const contacts: Array<{ waId: string; name: string | null }> = [];
  const contactById = new Map<string, { waId: string; name: string | null }>();
  const rawMessages: Array<Record<string, unknown>> = [];
  const rawStatuses: Array<Record<string, unknown>> = [];
  let agentId: string | null = null;
  let dropped = 0;

  const asId = (value: unknown): string | null => {
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    return null;
  };
  // Number(null) is 0, which would date a message to 1970; only a real
  // numeric value counts as a timestamp.
  const asTimestamp = (value: unknown): number | null => {
    const ts =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim()
          ? Number(value)
          : NaN;
    return Number.isFinite(ts) && ts >= 0 ? ts : null;
  };

  // First pass collects everything, so profile lookup is a Map built once —
  // and a contact arriving in a later change still names an earlier message.
  const entries = Array.isArray(root.entry) ? root.entry : [];
  for (const entry of entries) {
    const entryObj = (entry ?? {}) as { id?: unknown; changes?: unknown };
    if (agentId === null) agentId = asId(entryObj.id);

    const changes = Array.isArray(entryObj.changes) ? entryObj.changes : [];
    for (const change of changes) {
      const value = (change as { value?: unknown } | null)?.value as {
        messages?: unknown;
        statuses?: unknown;
        contacts?: unknown;
      } | null;
      if (!value) continue;

      for (const raw of Array.isArray(value.contacts) ? value.contacts : []) {
        const contact = (raw ?? {}) as { wa_id?: unknown; profile?: { name?: unknown } };
        const waId = asId(contact.wa_id);
        if (!waId) {
          dropped += 1;
          continue;
        }
        const name = typeof contact.profile?.name === 'string' ? contact.profile.name : null;
        const existing = contactById.get(waId);
        if (existing) {
          if (existing.name === null && name !== null) existing.name = name;
        } else {
          const entryContact = { waId, name };
          contactById.set(waId, entryContact);
          contacts.push(entryContact);
        }
      }
      for (const raw of Array.isArray(value.messages) ? value.messages : []) {
        rawMessages.push((raw ?? {}) as Record<string, unknown>);
      }
      for (const raw of Array.isArray(value.statuses) ? value.statuses : []) {
        rawStatuses.push((raw ?? {}) as Record<string, unknown>);
      }
    }
  }

  const messages: InboundMessage[] = [];
  const seenMessages = new Set<string>();
  for (const message of rawMessages) {
    const id = asId(message.id);
    if (!id) {
      dropped += 1;
      continue;
    }
    if (seenMessages.has(id)) continue; // same wamid twice in one batch
    seenMessages.add(id);
    const from = typeof message.from === 'string' ? message.from : '';
    const text = message.text as { body?: unknown } | undefined;
    const context = message.context as { id?: unknown } | undefined;
    messages.push({
      id,
      from,
      timestamp: asTimestamp(message.timestamp),
      type: typeof message.type === 'string' ? message.type : 'unknown',
      text: typeof text?.body === 'string' ? text.body : '',
      contextId: asId(context?.id),
      profileName:
        typeof message.from_profile_name === 'string'
          ? message.from_profile_name
          : (contactById.get(from)?.name ?? null),
    });
  }

  const statuses: InboundStatus[] = [];
  const seenStatuses = new Set<string>();
  for (const status of rawStatuses) {
    const id = asId(status.id);
    if (!id) {
      dropped += 1;
      continue;
    }
    const state = typeof status.status === 'string' ? status.status : 'unknown';
    const key = `${id}\u0000${state}`;
    if (seenStatuses.has(key)) continue;
    seenStatuses.add(key);
    statuses.push({
      id,
      status: state,
      recipient: asId(status.recipient_id ?? status.recipient),
      timestamp: asTimestamp(status.timestamp),
    });
  }

  return { messages, statuses, contacts, nextOffset, agentId, dropped, raw: body };
}
