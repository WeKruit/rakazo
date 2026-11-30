import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertTransition,
  canTransition,
  isBackgroundRunTrigger,
  isConversationalRun,
  RUN_COST_LIMIT_USD,
  RUN_WALL_CLOCK_LIMIT_MS,
  runBudgetExceeded,
} from "./run-state.js";

describe("run state machine", () => {
  it("allows takeover resume onto a lease", () => {
    expect(canTransition("waiting_takeover", "leased")).toBe(true);
    expect(canTransition("waiting_takeover", "running")).toBe(false);
  });

  it("withholds user steering from routine, webhook, creation, and peer-message turns", () => {
    expect(isConversationalRun("user")).toBe(true);
    expect(isConversationalRun("follow_up")).toBe(true);
    expect(isConversationalRun("messaging")).toBe(true);
    expect(isConversationalRun("routine")).toBe(false);
    expect(isConversationalRun("webhook")).toBe(false);
    expect(isConversationalRun("created")).toBe(false);
    expect(isConversationalRun("bot_message")).toBe(false);
  });

  it("keeps the stored runs of retired background work out of the chat", () => {
    expect(isBackgroundRunTrigger("tickets")).toBe(true);
    expect(isBackgroundRunTrigger("recruiting_grade")).toBe(true);
    expect(isBackgroundRunTrigger("user")).toBe(false);
    expect(isBackgroundRunTrigger("routine")).toBe(false);
    expect(isBackgroundRunTrigger(null)).toBe(false);
  });

  it("rejects rewriting a completed run", () => {
    expect(() => assertTransition("completed", "running")).toThrow(/illegal/i);
  });

  it("never leaves a terminal state except failed retry", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("completed" as const, "cancelled" as const),
        fc.constantFrom(
          "queued" as const,
          "leased" as const,
          "running" as const,
          "waiting_input" as const,
          "completed" as const,
        ),
        (from, to) => {
          expect(canTransition(from, to)).toBe(false);
        },
      ),
    );
  });
});

describe("run budget guardrails", () => {
  it("names the first limit crossed and stays quiet under both", () => {
    expect(runBudgetExceeded({ costUsd: RUN_COST_LIMIT_USD - 0.01, elapsedMs: 0 })).toBeNull();
    expect(runBudgetExceeded({ costUsd: RUN_COST_LIMIT_USD, elapsedMs: 0 })).toBe("cost");
    expect(runBudgetExceeded({ costUsd: 0, elapsedMs: RUN_WALL_CLOCK_LIMIT_MS })).toBe("time");
    expect(runBudgetExceeded({ costUsd: 1, elapsedMs: 1 }, { costUsd: 1, wallClockMs: 1 })).toBe(
      "cost",
    );
  });
});
