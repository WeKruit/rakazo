export type EffortMode = "fast" | "balanced" | "deep";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * A chat's effort mode applied to the turn's thinking level. Fast (the default) thinks at low:
 * with thinking off or minimal the model wrote its planning into the reply the recruiter sees.
 * Balanced keeps the configured level; deep thinks at high.
 */
export function effortThinkingLevel(
  mode: EffortMode,
  level: ThinkingLevel | null | undefined,
): ThinkingLevel | null | undefined {
  if (mode === "deep") return "high";
  if (mode === "balanced") return level;
  return "medium";
}

/**
 * The stored mode when the account may choose one; fast otherwise. A bot whose settings name its
 * model or thinking level keeps that level (balanced) unless the chat asks for deep.
 */
export function resolveEffortMode(
  stored: string | null | undefined,
  mayChoose: boolean,
  botChosen = false,
): EffortMode {
  if (botChosen && !(mayChoose && stored === "deep")) return "balanced";
  if (!mayChoose) return "fast";
  return stored === "balanced" || stored === "deep" ? stored : "fast";
}
