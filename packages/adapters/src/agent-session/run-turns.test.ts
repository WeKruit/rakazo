import { describe, expect, it } from "vitest";
import type { RunTurnBinding } from "./run-turns.js";
import { createRunTurns } from "./run-turns.js";

describe("run turns", () => {
  // Appendix 3 row 11: the executor's tools heard Stop only at run_end, so a send or a search
  // kept running for the 10 s grace after the person pressed Stop.
  it("a stop reaches the operation's tools at once, before the run ends", async () => {
    let binding: RunTurnBinding | undefined;
    const turns = createRunTurns(async (_runId, bound) => {
      binding = bound;
      await bound.serve({ request: {} as never, showAsk: async () => {} });
    });
    turns.start("run-1");
    await Promise.resolve();
    expect(binding?.signal.aborted).toBe(false);
    turns.abort("run-1");
    expect(binding?.signal.aborted).toBe(true);
    await turns.end("run-1", true);
  });

  it("a stop for another run leaves this one's tools running", async () => {
    let binding: RunTurnBinding | undefined;
    const turns = createRunTurns(async (_runId, bound) => {
      binding = bound;
      await bound.serve({ request: {} as never, showAsk: async () => {} });
    });
    turns.start("run-1");
    await Promise.resolve();
    turns.abort("run-0");
    expect(binding?.signal.aborted).toBe(false);
    await turns.end("run-1", false);
  });
});
