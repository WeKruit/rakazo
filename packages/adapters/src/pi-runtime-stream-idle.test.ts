import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_STREAM_IDLE_TIMEOUT_MESSAGE, codexStreamIdleWatchdog } from "./pi-runtime.js";
import {
  MODEL_STREAM_FIRST_EVENT_TIMEOUT_MS,
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_STREAM_TIMEOUT_MS,
  MODEL_STREAM_TOTAL_TIMEOUT_MS,
} from "./pi-runtime-limits.js";

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "hi" }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-5.1-codex",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

function abortedByPi(): Parameters<AssistantMessageEventStream["push"]>[0] {
  // pi surfaces any request-signal abort as this generic terminal event.
  return {
    type: "error",
    reason: "aborted",
    error: assistantMessage({ stopReason: "aborted", errorMessage: "Request was aborted" }),
  };
}

const codexModel = { provider: "openai-codex", api: "openai-codex-responses" } as Model<Api>;

describe("Codex stream idle watchdog", () => {
  afterEach(() => vi.useRealTimers());

  it("ends a stream whose transport ignores the abort", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined, 1_000, 60_000);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner, codexModel as Model<Api> & { id: string });
    const iterator = stream[Symbol.asyncIterator]();
    const first = iterator.next();
    inner.push({ type: "start", partial: assistantMessage({ content: [] }) });
    await first;
    const ended = iterator.next();
    await vi.advanceTimersByTimeAsync(1_000 + 5_000);
    expect((await ended).value).toEqual({
      type: "error",
      reason: "error",
      error: expect.objectContaining({
        stopReason: "error",
        errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE,
      }),
    });
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "error" });
  });

  it("caps a stream that keeps sending events but never finishes", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined, 1_000, 5_000);
    watchdog.ping();
    for (let elapsed = 0; elapsed < 4_800; elapsed += 800) {
      await vi.advanceTimersByTimeAsync(800);
      watchdog.ping();
    }
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(watchdog.signal.aborted).toBe(true);
    expect((watchdog.signal.reason as Error).message).toBe(CODEX_STREAM_IDLE_TIMEOUT_MESSAGE);
    watchdog.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails a stream that reports nothing after its headers within the first-event bound", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined, 10_000, 60_000, 3_000);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();
    const first = iterator.next();
    inner.push({ type: "start", partial: assistantMessage({ content: [] }) });
    await first;
    await vi.advanceTimersByTimeAsync(2_999);
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchdog.signal.aborted).toBe(true);
    expect((watchdog.signal.reason as Error).message).toBe(CODEX_STREAM_IDLE_TIMEOUT_MESSAGE);
    watchdog.dispose();
  });

  it("keeps only the idle bound once the model reports its first item", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined, 10_000, 60_000, 3_000);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();
    const first = iterator.next();
    inner.push({ type: "start", partial: assistantMessage({ content: [] }) });
    await first;
    const item = iterator.next();
    // Long reasoning reports its item at once and then may stay quiet for a while.
    inner.push({
      type: "thinking_start",
      contentIndex: 0,
      partial: assistantMessage({ content: [] }),
    });
    await item;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchdog.signal.aborted).toBe(true);
    watchdog.dispose();
  });

  it("aborts the composed signal after the idle bound and relabels the terminal error", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(
      undefined,
      MODEL_STREAM_IDLE_TIMEOUT_MS,
      MODEL_STREAM_TOTAL_TIMEOUT_MS,
      MODEL_STREAM_IDLE_TIMEOUT_MS * 10,
    );
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();

    // No idle budget burns before response headers land: the pre-headers
    // window is bounded per attempt by timeoutMs, so this wait must never
    // abort.
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS * 2);
    expect(watchdog.signal.aborted).toBe(false);

    inner.push({ type: "start", partial: assistantMessage() });
    await pending;

    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS - 1);
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchdog.signal.aborted).toBe(true);
    expect(watchdog.signal.reason).toBeInstanceOf(Error);
    expect((watchdog.signal.reason as Error).message).toBe(CODEX_STREAM_IDLE_TIMEOUT_MESSAGE);

    const errored = iterator.next();
    inner.push(abortedByPi());
    inner.end();
    const { value } = await errored;
    expect(value).toEqual({
      type: "error",
      reason: "error",
      error: expect.objectContaining({
        stopReason: "error",
        errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE,
      }),
    });
    await expect(stream.result()).resolves.toMatchObject({
      stopReason: "error",
      errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE,
    });
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS * 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds silence once response headers land, even before the first event", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();

    // Pre-headers wait consumes no idle budget.
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS * 2);
    expect(watchdog.signal.aborted).toBe(false);

    // Headers landed — pi's onResponse seam pings the watchdog — but the body
    // then stays silent: the idle bound applies from here.
    watchdog.ping();
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_FIRST_EVENT_TIMEOUT_MS - 1);
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchdog.signal.aborted).toBe(true);
    expect((watchdog.signal.reason as Error).message).toBe(CODEX_STREAM_IDLE_TIMEOUT_MESSAGE);

    inner.push(abortedByPi());
    inner.end();
    expect((await pending).value).toMatchObject({
      reason: "error",
      error: { errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE },
    });
    await expect(stream.result()).resolves.toMatchObject({
      stopReason: "error",
      errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE,
    });
  });

  it("never aborts a retry that succeeds after an earlier attempt stalled out", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();

    // Attempt one burns its full headers timeout plus the retry backoff; a
    // second attempt then needs its own timeoutMs to deliver headers. No
    // leftover idle budget may kill it.
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_TIMEOUT_MS + MODEL_STREAM_IDLE_TIMEOUT_MS);
    expect(watchdog.signal.aborted).toBe(false);

    // The retried attempt's headers arrive: the first event arms the timer.
    inner.push({ type: "start", partial: assistantMessage() });
    expect((await pending).value).toMatchObject({ type: "start" });
    expect(watchdog.signal.aborted).toBe(false);

    const done = iterator.next();
    inner.push({ type: "done", reason: "stop", message: assistantMessage() });
    inner.end();
    expect((await done).value).toMatchObject({ type: "done" });
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "stop" });
  });

  it("re-arms on every delivered event so a busy stream never aborts", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(
      undefined,
      MODEL_STREAM_IDLE_TIMEOUT_MS,
      MODEL_STREAM_TOTAL_TIMEOUT_MS,
      MODEL_STREAM_IDLE_TIMEOUT_MS * 10,
    );
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();

    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS - 1);
    let pending = iterator.next();
    inner.push({ type: "start", partial: assistantMessage() });
    await pending;

    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS - 1);
    expect(watchdog.signal.aborted).toBe(false);

    pending = iterator.next();
    inner.push({ type: "text_delta", contentIndex: 0, delta: "x", partial: assistantMessage() });
    expect((await pending).value).toMatchObject({ type: "text_delta", delta: "x" });

    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS - 1);
    expect(watchdog.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchdog.signal.aborted).toBe(true);
  });

  it("propagates a caller abort without relabeling it", async () => {
    vi.useFakeTimers();
    const upstream = new AbortController();
    const watchdog = codexStreamIdleWatchdog(upstream.signal);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();

    upstream.abort("caller stop");
    expect(watchdog.signal.aborted).toBe(true);
    expect(watchdog.signal.reason).toBe("caller stop");

    inner.push(abortedByPi());
    inner.end();
    expect((await pending).value).toMatchObject({
      reason: "aborted",
      error: { errorMessage: "Request was aborted" },
    });
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "aborted" });
  });

  it("clears the watchdog once the stream completes", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);

    const eventTypes: string[] = [];
    const done = (async () => {
      for await (const event of stream) eventTypes.push(event.type);
    })();
    inner.push({ type: "start", partial: assistantMessage() });
    inner.push({ type: "done", reason: "stop", message: assistantMessage() });
    inner.end();
    await done;

    expect(eventTypes).toEqual(["start", "done"]);
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS * 2);
    expect(watchdog.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up when the consumer stops iterating early", async () => {
    vi.useFakeTimers();
    const watchdog = codexStreamIdleWatchdog(undefined);
    const inner = new AssistantMessageEventStream();
    const stream = watchdog.wrap(inner);
    const iterator = stream[Symbol.asyncIterator]();

    inner.push({ type: "start", partial: assistantMessage() });
    await iterator.next();
    await iterator.return?.(undefined);

    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS * 2);
    expect(watchdog.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
