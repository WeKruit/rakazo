import { describe, expect, it } from "vitest";
import type { AlertState } from "./operator-alerts.js";
import { stepAlert } from "./operator-alerts.js";

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 7, 0, minutes));
const held = { holdMs: 5 * 60_000, sendResolved: true };

describe("stepAlert", () => {
  it("waits for the hold before firing, then repeats only after four hours", () => {
    const first = stepAlert(held, null, "down", at(0));
    expect(first.send).toBeNull();
    const still = stepAlert(held, first.next, "down", at(4));
    expect(still.send).toBeNull();
    const fired = stepAlert(held, still.next, "down", at(5));
    expect(fired.send).toBe("firing");
    expect(fired.next?.pendingSince).toEqual(at(0));
    expect(stepAlert(held, fired.next, "down", at(60)).send).toBeNull();
    expect(stepAlert(held, fired.next, "down", at(5 + 240)).send).toBe("repeat");
  });

  it("sends resolved only for a fired alert whose rule wants it", () => {
    const firing: AlertState = {
      summary: "down",
      pendingSince: at(0),
      firingSince: at(5),
      lastSentAt: at(5),
    };
    expect(stepAlert(held, firing, null, at(10))).toEqual({ next: null, send: "resolved" });
    expect(stepAlert({ holdMs: 0, sendResolved: false }, firing, null, at(10)).send).toBeNull();
    const pending = { ...firing, firingSince: null, lastSentAt: null };
    expect(stepAlert(held, pending, null, at(3))).toEqual({ next: null, send: null });
  });

  it("fires at once when the rule has no hold", () => {
    expect(stepAlert({ holdMs: 0, sendResolved: false }, null, "restarted", at(0)).send).toBe(
      "firing",
    );
  });

  it("mails again when a listed summary changes, for rules that ask for it", () => {
    const firing: AlertState = {
      summary: "a",
      pendingSince: at(0),
      firingSince: at(0),
      lastSentAt: at(0),
    };
    const listed = { holdMs: 0, sendResolved: false, sendOnChange: true };
    expect(stepAlert(listed, firing, "a, b", at(10)).send).toBe("repeat");
    expect(stepAlert(listed, firing, "a", at(10)).send).toBeNull();
    expect(stepAlert(held, firing, "a, b", at(10)).send).toBeNull();
  });
});
