import { describe, expect, it, vi } from "vitest";
import type { BotIntroHarness } from "./bot-intro.js";
import { waitForBotIntro } from "./bot-intro.js";

const harness = (pending: () => number, live: () => number) =>
  ({
    prisma: {
      sessionInput: { count: vi.fn(async () => pending()) },
      run: { count: vi.fn(async () => live()) },
    },
  }) as unknown as BotIntroHarness;

describe("waitForBotIntro", () => {
  it("waits until the intro input is taken and its run has ended", async () => {
    let reads = 0;
    const fixture = harness(
      () => (reads++ < 2 ? 1 : 0),
      () => (reads < 5 ? 1 : 0),
    );
    await waitForBotIntro(fixture, "bot-1");
    expect(reads).toBeGreaterThanOrEqual(5);
    expect(fixture.prisma.sessionInput.count).toHaveBeenLastCalledWith({
      where: { session: { botId: "bot-1" }, deliveredAt: null },
    });
  });

  it("returns at once for a bot that was given no intro", async () => {
    await expect(
      waitForBotIntro(
        harness(
          () => 0,
          () => 0,
        ),
        "bot-1",
      ),
    ).resolves.toBeUndefined();
  });

  it("fails when the intro never finishes", async () => {
    await expect(
      waitForBotIntro(
        harness(
          () => 0,
          () => 1,
        ),
        "bot-1",
        40,
      ),
    ).rejects.toThrow("Bot creation intro did not finish");
  });
});
