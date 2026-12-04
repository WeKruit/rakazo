import { describe, expect, it, vi } from "vitest";
import { RECRUITING_CLAUDE_MODEL, recruitingClaudeEffort } from "./session-load.js";

const key = { userId: "recruiter", threadId: "role-thread", botId: "role", spaceId: "workspace" };
function settings(
  mode: string | null,
  operator: boolean,
  bot: { modelProvider?: string; modelId?: string; thinkingLevel?: string } = {},
) {
  const db = {
    thread: { findUnique: vi.fn(async () => ({ effortMode: mode })) },
    bot: { findUnique: vi.fn(async () => bot) },
    spaceModelPreference: {
      findFirst: vi.fn(async () => null as null | { thinkingLevel: string }),
    },
  };
  return {
    prisma: db as unknown as Parameters<typeof recruitingClaudeEffort>[0]["prisma"],
    isAccountOperator: vi.fn(async () => operator),
  };
}
describe("Claude recruiting effort", () => {
  it("reads the latest choice on each user run and retains the product's default", async () => {
    const deps = settings(null, true);
    const read = vi.mocked(deps.prisma.thread.findUnique);
    await expect(recruitingClaudeEffort(deps, key, "user")).resolves.toBe("low");
    read.mockResolvedValue({ effortMode: "deep" } as never);
    await expect(recruitingClaudeEffort(deps, key, "user")).resolves.toBe("high");
    expect(read).toHaveBeenCalledTimes(2);
    expect(deps.isAccountOperator).toHaveBeenCalledOnce();
    expect(deps.prisma.spaceModelPreference.findFirst).not.toHaveBeenCalled();
  });

  it("does not use a stored deep choice for a recruiter lacking the picker", async () => {
    await expect(recruitingClaudeEffort(settings("deep", false), key, "user")).resolves.toBe("low");
  });

  it("keeps a configured Sonnet setting for balanced and clears to the native default when unset", async () => {
    const deps = settings("balanced", true);
    const read = vi.mocked(deps.prisma.spaceModelPreference.findFirst);
    read.mockResolvedValueOnce({ thinkingLevel: "medium" } as never);
    await expect(recruitingClaudeEffort(deps, key, "user")).resolves.toBe("medium");
    expect(read).toHaveBeenCalledWith({
      where: {
        userId: key.userId,
        spaceId: key.spaceId,
        modelId: RECRUITING_CLAUDE_MODEL,
        credential: { provider: "anthropic" },
      },
      orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
      select: { thinkingLevel: true },
    });
    await expect(recruitingClaudeEffort(deps, key, "user")).resolves.toBeUndefined();
    read.mockRejectedValueOnce(new Error("Scoped preference unavailable"));
    await expect(recruitingClaudeEffort(deps, key, "user")).resolves.toBeUndefined();
  });

  it("applies an explicit bot level only for this model and lets authorized deep take precedence", async () => {
    const bot = {
      modelProvider: "anthropic",
      modelId: RECRUITING_CLAUDE_MODEL,
      thinkingLevel: "xhigh",
    };
    await expect(recruitingClaudeEffort(settings(null, false, bot), key, "user")).resolves.toBe(
      "xhigh",
    );
    await expect(recruitingClaudeEffort(settings("deep", true, bot), key, "user")).resolves.toBe(
      "high",
    );
    await expect(
      recruitingClaudeEffort(settings(null, false, { ...bot, modelId: "other" }), key, "user"),
    ).resolves.toBeUndefined();
  });

  it("does not give a background or peer run the recruiter's chat choice", async () => {
    const deps = settings("deep", true);
    for (const trigger of ["routine", "recruiting_checkin", "bot_message"]) {
      await expect(recruitingClaudeEffort(deps, key, trigger)).resolves.toBeUndefined();
    }
    expect(deps.prisma.thread.findUnique).not.toHaveBeenCalled();
  });
});
