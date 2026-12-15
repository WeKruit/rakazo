/**
 * A provider that answers HTTP 429 has no requests left for now: Gmail's daily project quota, or
 * the mail service's daily API limit. Every call before its window ends is refused and still
 * counts against the allowance, so the connection is left alone until then, as Google's API
 * guidance asks (exponential backoff on 429, honour Retry-After) and as the AWS SDK's retry quota
 * and Polly's circuit breaker do: a refused call opens the breaker, the first call after the
 * window probes again. Without Retry-After the window starts at a minute and doubles while the
 * provider keeps refusing, up to an hour, so a short burst limit costs a minute and a daily limit
 * costs about one refused call per connection per hour instead of one per scheduled read.
 */
export const PROVIDER_LIMIT_FIRST_PAUSE_MS = 60_000;
export const PROVIDER_LIMIT_LONGEST_PAUSE_MS = 60 * 60_000;
const LONGEST_RETRY_AFTER_MS = 24 * 60 * 60_000;

export class ProviderLimitPause {
  private readonly windows = new Map<string, { until: number; step: number }>();

  /** When calls on this connection may resume, while its provider's limit window is open. */
  until(key: string, now = Date.now()): number | undefined {
    const window = this.windows.get(key);
    if (!window) return undefined;
    if (now < window.until) return window.until;
    // A provider that stayed quiet for the longest window has recovered: start over.
    if (now >= window.until + PROVIDER_LIMIT_LONGEST_PAUSE_MS) this.windows.delete(key);
    return undefined;
  }

  /** The provider answered 429 on this connection; retryAfter is its Retry-After header. */
  record(key: string, retryAfter: string | null | undefined, now = Date.now()): number {
    const previous = this.until(key, now) === undefined ? this.windows.get(key) : undefined;
    const step = previous
      ? Math.min(previous.step * 2, PROVIDER_LIMIT_LONGEST_PAUSE_MS)
      : (this.windows.get(key)?.step ?? PROVIDER_LIMIT_FIRST_PAUSE_MS);
    const until = now + Math.min(retryAfterMs(retryAfter, now) ?? step, LONGEST_RETRY_AFTER_MS);
    this.windows.set(key, { until, step });
    return until;
  }
}

function retryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isNaN(date) || date <= now ? undefined : date - now;
}

/**
 * Spaces calls to an endpoint that has its own per-minute allowance, as a client-side limiter's
 * minimum gap does (Bottleneck's minTime, Google's "spread requests" quota guidance): each call
 * waits for the next free slot on its key, so a burst of background reads is spread over the minute
 * instead of drawing a 429 that stops every account sharing the provider's workspace.
 *
 * Waiting calls form a queue, as Bottleneck's does: a call someone is waiting on (`urgent`, e.g. an
 * agent run reading the thread it is answering) goes ahead of background calls already queued, as
 * Bottleneck's job priority does, and a call that is aborted leaves the queue and gives its slot
 * back. Without both, a background sweep that queued a minute of reads held every interactive read
 * on the same workspace behind it, even after the sweep itself had given up.
 */
type SpacingWaiter = { urgent: boolean; grant: () => void };

export class ProviderSpacing {
  private readonly keys = new Map<
    string,
    { nextFree: number; waiting: SpacingWaiter[]; timer?: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly gapMs: number) {}

  take(key: string, signal?: AbortSignal, urgent = false): Promise<void> {
    signal?.throwIfAborted();
    const state = this.keys.get(key) ?? { nextFree: 0, waiting: [] };
    this.keys.set(key, state);
    const now = Date.now();
    if (!state.waiting.length && now >= state.nextFree) {
      state.nextFree = now + this.gapMs;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = state.waiting.indexOf(waiter);
        if (index >= 0) state.waiting.splice(index, 1);
        reject(signal!.reason);
      };
      const waiter: SpacingWaiter = {
        urgent,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      // Urgent calls keep their order among themselves, ahead of every background call.
      const at = urgent ? state.waiting.findIndex((other) => !other.urgent) : -1;
      if (at >= 0) state.waiting.splice(at, 0, waiter);
      else state.waiting.push(waiter);
      this.pump(state);
    });
  }

  private pump(queue: {
    nextFree: number;
    waiting: SpacingWaiter[];
    timer?: ReturnType<typeof setTimeout>;
  }) {
    if (queue.timer || !queue.waiting.length) return;
    queue.timer = setTimeout(
      () => {
        queue.timer = undefined;
        const next = queue.waiting.shift();
        if (next) {
          queue.nextFree = Date.now() + this.gapMs;
          next.grant();
        }
        this.pump(queue);
      },
      Math.max(0, queue.nextFree - Date.now()),
    );
  }
}

/** Model-facing: the provider's limit window is open, so the call never reached it. */
export function providerLimitMessage(service: string, until: number): string {
  return `${service} has no requests left for now (its provider answered HTTP 429), so this call did nothing: nothing was read, sent or saved. Calls resume after ${new Date(until).toISOString()}.`;
}
