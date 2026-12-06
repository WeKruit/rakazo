import { describe, expect, it } from "vitest";
import {
  PROVIDER_LIMIT_FIRST_PAUSE_MS as FIRST,
  PROVIDER_LIMIT_LONGEST_PAUSE_MS as LONGEST,
  ProviderLimitPause,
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
