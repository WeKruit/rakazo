import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROVIDER_LIMIT_FIRST_PAUSE_MS as FIRST,
  PROVIDER_LIMIT_LONGEST_PAUSE_MS as LONGEST,
  ProviderLimitPause,
  ProviderSpacing,
} from "./provider-limit.js";

const t0 = Date.parse("2026-12-06T14:00:00Z");

describe("ProviderLimitPause", () => {
  it("leaves a connection alone after a 429, doubling the window while the provider keeps refusing", () => {
    const pause = new ProviderLimitPause();
    expect(pause.until("gmail:a", t0)).toBeUndefined();
    let now = t0;
    const windows: number[] = [];
    for (let i = 0; i < 8; i++) {
      const until = pause.record("gmail:a", undefined, now);
      windows.push(until - now);
      expect(pause.until("gmail:a", until - 1)).toBe(until);
      expect(pause.until("gmail:b", until - 1)).toBeUndefined();
      now = until;
      expect(pause.until("gmail:a", now)).toBeUndefined();
    }
    expect(windows).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((m) => m * FIRST));
  });

  it("starts over at a minute once the provider has accepted calls for the longest window", () => {
    const pause = new ProviderLimitPause();
    const first = pause.record("a", undefined, t0);
    pause.record("a", undefined, first);
    expect(pause.until("a", first + 2 * FIRST + LONGEST)).toBeUndefined();
    const later = first + 2 * FIRST + LONGEST;
    expect(pause.record("a", undefined, later)).toBe(later + FIRST);
  });

  it("follows the provider's Retry-After, in seconds or as a date, within a day", () => {
    const pause = new ProviderLimitPause();
    expect(pause.record("a", "120", t0)).toBe(t0 + 120_000);
    expect(pause.record("b", "Sun, 06 Dec 2026 16:00:00 GMT", t0)).toBe(
      Date.parse("2026-12-06T16:00:00Z"),
    );
    expect(pause.record("c", "999999", t0)).toBe(t0 + 24 * 60 * 60_000);
    expect(pause.record("d", "soon", t0)).toBe(t0 + FIRST);
  });
});

describe("ProviderSpacing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
  });
  afterEach(() => vi.useRealTimers());

  const grantedAt = (calls: Promise<void>[]) => {
    const at: (number | string)[] = calls.map(() => "waiting");
    for (const [index, call] of calls.entries()) {
      call.then(
        () => {
          at[index] = Date.now() - t0;
        },
        () => {
          at[index] = "aborted";
        },
      );
    }
    return at;
  };

  it("gives each call on a key the next free slot, so a burst is spread over the limit's minute", async () => {
    const spacing = new ProviderSpacing(4_000);
    const at = grantedAt([0, 0, 0, 0].map(() => spacing.take("workspace")));
    const other = grantedAt([spacing.take("other")]);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(at).toEqual([0, 4_000, 8_000, 12_000]);
    expect(other).toEqual([0]);
    // A quiet key starts at once again.
    await vi.advanceTimersByTimeAsync(60_000);
    const later = grantedAt([spacing.take("workspace")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(later).toEqual([72_000]);
  });

  it("serves an urgent call ahead of background calls already queued", async () => {
    const spacing = new ProviderSpacing(4_000);
    const background = grantedAt([0, 0, 0, 0].map(() => spacing.take("workspace")));
    const urgent = grantedAt([spacing.take("workspace", undefined, true)]);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(urgent).toEqual([4_000]);
    expect(background).toEqual([0, 8_000, 12_000, 16_000]);
  });

  it("gives an aborted call's slot back to the queue", async () => {
    const spacing = new ProviderSpacing(4_000);
    const sweep = new AbortController();
    const swept = grantedAt([0, 0, 0].map(() => spacing.take("workspace", sweep.signal)));
    const after = grantedAt([spacing.take("workspace")]);
    await vi.advanceTimersByTimeAsync(1_000);
    sweep.abort();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(swept).toEqual([0, "aborted", "aborted"]);
    expect(after).toEqual([4_000]);
  });
});
