/**
 * In-process pub/sub, one channel per run.
 *
 * Every event is *persisted first* and only then published, so a client that
 * reconnects can rebuild the full stream from Postgres. The bus is therefore a
 * latency optimisation, never the source of truth: if it drops something, the
 * client re-reads the database and is whole again.
 *
 * Transient events are the one exception. They carry no `seq`, are never
 * stored, and exist so tokens can reach the screen the instant they arrive.
 * A client that misses them loses no information — the next durable snapshot
 * carries the complete text.
 */

export interface StreamEvent {
  /** Absent on transient events. Present => replayable, and sets Last-Event-ID. */
  seq?: number;
  type: string;
  payload: Record<string, unknown>;
}

type Listener = (event: StreamEvent) => void;

export interface EventBusOptions {
  /**
   * Maximum subscriptions (counting repeat subscriptions of the same
   * listener) allowed on one run channel. `subscribe` throws a RangeError
   * past the cap instead of letting a leaking/abusive consumer grow the
   * channel without bound. Pass `Infinity` to disable. Default 100 — far
   * above the handful of SSE/WhatsApp consumers a single run ever has.
   */
  maxListenersPerChannel?: number;
}

interface Channel {
  /** Listener -> subscription refcount (same fn may subscribe more than once). */
  listeners: Map<Listener, number>;
  /** Total subscriptions, i.e. sum of refcounts. Kept for O(1) cap/count. */
  total: number;
}

const DEFAULT_MAX_LISTENERS_PER_CHANNEL = 100;

/**
 * Best-effort one-line description of anything a listener can throw.
 * Listeners may throw non-Errors (`null`, strings, `Object.create(null)`,
 * objects whose `toString`/`message` getter throws); formatting the log line
 * must never itself throw, or it would abort delivery to the listeners
 * after the thrower.
 */
function describeThrown(err: unknown): string {
  try {
    if (err instanceof Error) return err.message || err.name || 'Error';
    return String(err);
  } catch {
    return 'unknown error';
  }
}

export class EventBus {
  private readonly channels = new Map<string, Channel>();
  private readonly maxListenersPerChannel: number;

  constructor(options: EventBusOptions = {}) {
    const max = options.maxListenersPerChannel ?? DEFAULT_MAX_LISTENERS_PER_CHANNEL;
    if (max !== Infinity && (!Number.isInteger(max) || max < 1)) {
      throw new RangeError(
        `maxListenersPerChannel must be a positive integer or Infinity, got ${String(max)}`,
      );
    }
    this.maxListenersPerChannel = max;
  }

  /**
   * Returns an unsubscribe function. Safe to call more than once.
   *
   * Subscribing the same function twice creates two independent
   * subscriptions: it is invoked once per subscription, and each
   * unsubscribe removes only its own subscription.
   *
   * Throws TypeError for a non-function listener / empty runId, and
   * RangeError when the channel is already at its listener cap; a rejected
   * subscribe registers nothing.
   */
  subscribe(runId: string, listener: Listener): () => void {
    if (typeof runId !== 'string' || runId.length === 0) {
      throw new TypeError('subscribe requires a non-empty runId string');
    }
    if (typeof listener !== 'function') {
      throw new TypeError('subscribe requires a listener function');
    }

    let channel = this.channels.get(runId);
    if (channel && channel.total >= this.maxListenersPerChannel) {
      throw new RangeError(
        `too many listeners for run ${runId} (max ${this.maxListenersPerChannel})`,
      );
    }
    if (!channel) {
      channel = { listeners: new Map(), total: 0 };
      this.channels.set(runId, channel);
    }
    channel.listeners.set(listener, (channel.listeners.get(listener) ?? 0) + 1);
    channel.total += 1;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.channels.get(runId);
      if (!current) return;
      const count = current.listeners.get(listener);
      if (count === undefined) return;
      if (count <= 1) current.listeners.delete(listener);
      else current.listeners.set(listener, count - 1);
      current.total -= 1;
      // Deleting the key matters: runs are unbounded, so an empty channel
      // left behind would leak one entry per mission for the process lifetime.
      if (current.total === 0) this.channels.delete(runId);
    };
  }

  publish(runId: string, event: StreamEvent): void {
    const channel = this.channels.get(runId);
    if (!channel || channel.total === 0) return;
    // Snapshot: listeners (un)subscribing during delivery do not affect
    // this event — a listener removed mid-publish still receives it, one
    // added mid-publish does not.
    for (const [listener, count] of [...channel.listeners]) {
      for (let i = 0; i < count; i += 1) {
        try {
          listener(event);
        } catch (err) {
          // One dead consumer must never break the run or the other
          // consumers — including when it throws a non-Error, and even if
          // logging itself were to fail.
          try {
            console.error(`[bus] listener threw on ${runId}:`, describeThrown(err));
          } catch {
            // Nothing sensible left to do; keep delivering.
          }
        }
      }
    }
  }

  /** Fire-and-forget, not stored, no sequence number. */
  publishTransient(runId: string, type: string, payload: Record<string, unknown>): void {
    this.publish(runId, { type, payload });
  }

  /** Diagnostics for /api/status. Counts repeat subscriptions individually. */
  subscriberCount(runId: string): number {
    return this.channels.get(runId)?.total ?? 0;
  }

  get channelCount(): number {
    return this.channels.size;
  }
}
