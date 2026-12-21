import { getLogger } from "@rakazo/logging";
import type { RuntimeSessionSpec } from "./contract.js";
import { readThreadEffort, type EffortDeps, type SessionKey } from "./session-load.js";

export const RECRUITING_CLAUDE_MODEL = {
  id: "claude-opus-5-5",
  provider: "anthropic",
  acceptsImages: true,
} as const;

/** Each run uses high effort unless balanced preserves the bot or account preference. */
export async function recruitingClaudeEffort(
  deps: EffortDeps,
  key: SessionKey,
): Promise<RuntimeSessionSpec["effort"]> {
  const { mode, agent } = await readThreadEffort(deps, key);
  if (mode !== "balanced") return "high";
  let level =
    agent?.modelProvider === RECRUITING_CLAUDE_MODEL.provider && agent.modelId === RECRUITING_CLAUDE_MODEL.id
      ? agent.thinkingLevel
      : null;
  if (!level) {
    const preference = await deps.prisma.spaceModelPreference
      .findFirst({
        where: {
          userId: key.userId,
          spaceId: key.spaceId,
          modelId: RECRUITING_CLAUDE_MODEL.id,
          credential: { provider: RECRUITING_CLAUDE_MODEL.provider },
        },
        orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
        select: { thinkingLevel: true },
      })
      .catch((error: unknown) => {
        getLogger().warn("recruiting.sdk.effort_preference_unavailable", {
          error,
          threadId: key.threadId,
        });
        return null;
      });
    level = preference?.thinkingLevel ?? null;
  }
  switch (level) {
    // The existing Pi catalog clamps unsupported lower levels to its minimum, low.
    case "off":
    case "minimal":
      return "low";
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return level;
    default:
      return undefined;
  }
}
