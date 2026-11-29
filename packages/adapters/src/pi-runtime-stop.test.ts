import { describe, expect, it, vi } from "vitest";
import { STOPPED_TOOL_OUTCOME, untilStopped } from "./pi-runtime.js";

describe("untilStopped", () => {
  it("ends a stopped run even when its tool call never settles", async () => {
    const controller = new AbortController();
    const onAbandon = vi.fn();
    const pending = untilStopped(
      new Promise<never>(() => undefined),
      controller.signal,
      onAbandon,
      10,
    );
    controller.abort(new Error("stopped"));
    // The model reads that the call's outcome is unknown, never a plain "Abort requested"
    // failure (Pi's INTERRUPTION_MARKER for the same case; appendix 3 row 12).
    await expect(pending).rejects.toThrow(STOPPED_TOOL_OUTCOME);
    expect(STOPPED_TOOL_OUTCOME).toContain("outcome is unknown");
    expect(onAbandon).toHaveBeenCalledOnce();
  });

  it("keeps the result of a tool that settles within the grace after a stop", async () => {
    const controller = new AbortController();
    const onAbandon = vi.fn();
    let finish!: (value: number) => void;
    const pending = untilStopped(
      new Promise<number>((resolve) => {
        finish = resolve;
      }),
      controller.signal,
      onAbandon,
      1_000,
    );
    controller.abort(new Error("stopped"));
    finish(7);
    await expect(pending).resolves.toBe(7);
    expect(onAbandon).not.toHaveBeenCalled();
  });

  it("returns the tool result while the run is live", async () => {
    await expect(untilStopped(Promise.resolve(7), new AbortController().signal)).resolves.toBe(7);
  });
});
