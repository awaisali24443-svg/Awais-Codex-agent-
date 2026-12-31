/**
 * Outbound WhatsApp, serialised.
 *
 * The platform does not guarantee the order of concurrent sends to the same
 * recipient, so nothing is ever sent in parallel: every *message* (all of its
 * chunks together) goes through one promise chain as a single unit. Queueing
 * per chunk instead would let two long answers interleave chunk-by-chunk in
 * the chat. The chain also enforces the platform's 12-sends-per-minute cap:
 * a chunk that would exceed it waits inside its queue slot, so ordering is
 * preserved while the window slides.
 *
 * A failed send is logged, counted, and swallowed (reported as `false`).
 * Losing an answer is bad; taking the poll loop down with it is worse — the
 * run is still in Postgres and the web UI still shows it. Sending stops at
 * the first failed chunk: later chunks without their predecessors are worse
 * than useless, and a caller retry of the same text resumes after the last
 * chunk the platform accepted instead of duplicating it.
 */
import { MAX_TEXT_CHARS, WhatsAppError, splitText, type WhatsAppClient } from './api.js';

export interface WhatsAppSenderOptions {
  /** Platform cap on text sends (chunks) per window. Default 12. `Infinity` disables. */
  maxSendsPerMinute?: number;
  /** Rate-limit window in ms. Default 60_000. */
  rateWindowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_SENDS_PER_MINUTE = 12;
const DEFAULT_RATE_WINDOW_MS = 60_000;
/** How long a partially delivered message stays resumable by an identical retry. */
const RESUME_TTL_MS = 60 * 60_000;
const RESUME_CACHE_MAX = 50;

interface PartialDelivery {
  /** Index of the first chunk not yet accepted by the platform. */
  nextChunk: number;
  at: number;
}

function describeError(err: unknown): string {
  try {
    if (err instanceof Error) return err.message || err.name || 'Error';
    return String(err);
  } catch {
    return 'unknown error';
  }
}

export class WhatsAppSender {
  private chain: Promise<void> = Promise.resolve();
  private sentCount = 0;
  private readCount = 0;
  private failed = 0;
  private lastError: string | null = null;
  /** Timestamps of recent chunk sends, for the sliding-window rate limit. */
  private sendTimes: number[] = [];
  /** Partially delivered messages, keyed by reply target + exact text. */
  private partials = new Map<string, PartialDelivery>();

  private readonly maxSends: number;
  private readonly rateWindowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly client: WhatsAppClient,
    private readonly log: (message: string, level?: 'info' | 'warn' | 'error') => void = () => {},
    options: WhatsAppSenderOptions = {},
  ) {
    const max = options.maxSendsPerMinute ?? DEFAULT_MAX_SENDS_PER_MINUTE;
    this.maxSends =
      max === Infinity ? Infinity : Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_MAX_SENDS_PER_MINUTE;
    const window = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.rateWindowMs = Number.isFinite(window) && window > 0 ? window : DEFAULT_RATE_WINDOW_MS;
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** Text chunks accepted by the platform. Read receipts are not counted here. */
  get sent(): number {
    return this.sentCount;
  }

  /** Read receipts accepted by the platform. */
  get readReceipts(): number {
    return this.readCount;
  }

  get failures(): number {
    return this.failed;
  }

  get error(): string | null {
    return this.lastError;
  }

  /**
   * Queue a text, split into platform-legal chunks, in order.
   *
   * Resolves true only when every chunk was accepted by the platform — the
   * caller uses that to decide whether the message still needs delivering on
   * the next boot. Empty/whitespace text is *not* delivered: it resolves
   * false and nothing is sent, so a caller can never mark a message handled
   * on the strength of an empty bubble. Sending stops at the first failed
   * chunk; retrying the identical text (same reply target) resumes from
   * that chunk rather than re-sending chunks already delivered.
   */
  async send(
    text: string,
    options: { replyTo?: string | null; previewUrl?: boolean } = {},
  ): Promise<boolean> {
    const chunks = splitText(typeof text === 'string' ? text : '', MAX_TEXT_CHARS);
    if (chunks.length === 0) {
      this.safeLog('send skipped: empty text is not a delivered message', 'warn');
      return false;
    }
    // The whole message is one queue unit: no other send or read receipt can
    // land between its chunks.
    return await this.enqueue(() => this.sendChunks(chunks, text, options));
  }

  /**
   * Mark a message read, optionally showing the typing indicator.
   *
   * Queued like a send so it cannot overtake a reply that was already handed
   * to the chain — and, more importantly, so the caller can be sure it happens
   * *after* the message is durably recorded. Marking read deletes the message
   * from the platform's replay buffer; doing that before it is stored is how a
   * task disappears. A read receipt is not a sent message and is not counted
   * as one (nor against the send rate limit).
   */
  async markRead(messageId: string, options: { typing?: boolean } = {}): Promise<boolean> {
    if (typeof messageId !== 'string' || !messageId.trim()) {
      this.safeLog('markRead skipped: empty message id', 'warn');
      return false;
    }
    return await this.enqueue(async () => {
      try {
        await this.client.markRead(messageId, options);
        this.readCount += 1;
        return true;
      } catch (err) {
        this.recordFailure('markRead', err);
        return false;
      }
    });
  }

  private async sendChunks(
    chunks: string[],
    text: string,
    options: { replyTo?: string | null; previewUrl?: boolean },
  ): Promise<boolean> {
    const key = `${options.replyTo ?? ''}\u0000${text}`;
    this.prunePartials();
    const startAt = Math.min(this.partials.get(key)?.nextChunk ?? 0, chunks.length);

    for (let index = startAt; index < chunks.length; index += 1) {
      await this.waitForRateSlot();
      // Count the attempt, not just successes: the platform saw the request
      // either way.
      this.sendTimes.push(this.now());
      try {
        // Only the first chunk quotes the inbound message; quoting every
        // chunk would stack the same reply bubble in the chat. On a resumed
        // retry the first chunk is already delivered, so nothing quotes.
        await this.client.sendText(
          chunks[index] as string,
          index === 0 ? options : { previewUrl: options.previewUrl },
        );
      } catch (err) {
        this.recordFailure('send', err);
        // Remember exactly how far we got so an identical retry resumes
        // here instead of duplicating delivered chunks. (If the platform
        // accepted this chunk but the response was lost, no client-side
        // scheme can know; that one chunk may repeat.)
        this.partials.delete(key);
        this.partials.set(key, { nextChunk: index, at: this.now() });
        this.prunePartials();
        return false;
      }
      this.sentCount += 1;
    }

    this.partials.delete(key);
    return true;
  }

  /** Wait until one more chunk fits inside the sliding rate window. */
  private async waitForRateSlot(): Promise<void> {
    if (this.maxSends === Infinity) return;
    for (;;) {
      const now = this.now();
      this.sendTimes = this.sendTimes.filter((at) => now - at < this.rateWindowMs);
      if (this.sendTimes.length < this.maxSends) return;
      const oldest = this.sendTimes[0] as number;
      const waitMs = Math.max(1, oldest + this.rateWindowMs - now);
      await this.sleep(waitMs);
    }
  }

  private prunePartials(): void {
    const now = this.now();
    for (const [key, partial] of this.partials) {
      if (now - partial.at > RESUME_TTL_MS) this.partials.delete(key);
    }
    while (this.partials.size > RESUME_CACHE_MAX) {
      const oldest = this.partials.keys().next().value as string;
      this.partials.delete(oldest);
    }
  }

  private recordFailure(operation: string, err: unknown): void {
    this.failed += 1;
    const message = describeError(err);
    this.lastError = message;
    const kind = err instanceof WhatsAppError ? ` (${err.kind})` : '';
    this.safeLog(`${operation} failed${kind}: ${message}`, 'error');
  }

  /** The log callback is the caller's code; it must never break sending. */
  private safeLog(message: string, level: 'info' | 'warn' | 'error'): void {
    try {
      this.log(message, level);
    } catch {
      // Swallowed on purpose: logging is best-effort, delivery is not.
    }
  }

  private async enqueue(operation: () => Promise<boolean>): Promise<boolean> {
    let succeeded = false;
    const next = this.chain.then(async () => {
      try {
        succeeded = await operation();
      } catch (err) {
        // Operations report their own failures; this is the last line of
        // defence so the chain (and the caller) always settle.
        this.recordFailure('send', err);
        succeeded = false;
      }
    });
    // Keep the chain alive for the next caller even if this one failed.
    this.chain = next.catch(() => undefined);
    await next;
    return succeeded;
  }
}
