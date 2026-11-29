import type { UsageOperationKind } from "@rakazo/adapter-kit";

/** Prices are USD per million tokens. Output includes reasoning; never price it twice. */
export type EvalPricing = {
  source: string;
  version: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  longContext?: {
    thresholdTokens: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h?: number;
  };
};
export type UsageMeasurement = {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
};
export type Operation = UsageOperationKind;
export const OPERATION_KINDS = [
  "answer",
  "setup",
  "retrieval",
  "subagent",
  "compaction",
] as const satisfies readonly Operation[];
export type MeasuredCall = Partial<UsageMeasurement> & {
  operation?: string;
  id: string;
  costSource?: string | null;
};
export function validatePricing(value: unknown): EvalPricing {
  const p = value as EvalPricing;
  if (
    !p ||
    typeof p.source !== "string" ||
    !p.source.trim() ||
    typeof p.version !== "string" ||
    !p.version.trim() ||
    ["input", "output", "cacheRead", "cacheWrite"].some(
      (k) =>
        typeof p[k as keyof EvalPricing] !== "number" ||
        !Number.isFinite(p[k as keyof EvalPricing]) ||
        Number(p[k as keyof EvalPricing]) < 0,
    )
  )
    throw new Error(
      "Pricing requires source, version and nonnegative USD per million rates for input, output, cacheRead and cacheWrite",
    );
  if (
    p.longContext &&
    (!Number.isSafeInteger(p.longContext.thresholdTokens) ||
      p.longContext.thresholdTokens < 1 ||
      [
        p.longContext.input,
        p.longContext.output,
        p.longContext.cacheRead,
        p.longContext.cacheWrite,
      ].some((v) => !Number.isFinite(v) || v < 0))
  )
    throw new Error("Invalid long-context pricing");
  if (p.cacheWrite1h !== undefined && (!Number.isFinite(p.cacheWrite1h) || p.cacheWrite1h < 0))
    throw new Error("Invalid one-hour cache pricing");
  if (
    p.longContext?.cacheWrite1h !== undefined &&
    (!Number.isFinite(p.longContext.cacheWrite1h) || p.longContext.cacheWrite1h < 0)
  )
    throw new Error("Invalid one-hour cache pricing");
  return p;
}
const buckets = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "cacheWrite1hTokens",
  "reasoningTokens",
  "totalTokens",
] as const;
export function measureCalls(
  calls: readonly MeasuredCall[],
  pricing?: EvalPricing,
  minimumCacheTokens?: number,
) {
  const unique = [...new Map(calls.map((c) => [c.id, c])).values()];
  const sum = (key: keyof UsageMeasurement): number | null =>
    unique.length && unique.every((c) => typeof c[key] === "number")
      ? unique.reduce((n, c) => n + Number(c[key]), 0)
      : null;
  const usage = Object.fromEntries(buckets.map((k) => [k, sum(k)])) as Omit<
    UsageMeasurement,
    "costUsd"
  >;
  const priced = unique.map((c) => {
    if (c.costSource === "provider-reported" && typeof c.costUsd === "number") return c.costUsd;
    if (!pricing)
      return c.costSource === "pi-catalog-estimate" && typeof c.costUsd === "number"
        ? c.costUsd
        : null; // Unknown catalog placeholders remain unavailable.
    if (
      [c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens].some(
        (v) => typeof v !== "number",
      )
    )
      return null;
    const input = c.inputTokens! + c.cacheReadTokens! + c.cacheWriteTokens!;
    const rates =
      pricing.longContext && input >= pricing.longContext.thresholdTokens
        ? pricing.longContext
        : pricing;
    if (rates.cacheWrite1h !== undefined && typeof c.cacheWrite1hTokens !== "number") return null;
    const oneHour = typeof c.cacheWrite1hTokens === "number" ? c.cacheWrite1hTokens : 0;
    if (oneHour > c.cacheWriteTokens! || (oneHour > 0 && rates.cacheWrite1h === undefined))
      return null;
    return (
      (c.inputTokens! * rates.input +
        c.outputTokens! * rates.output +
        c.cacheReadTokens! * rates.cacheRead +
        (c.cacheWriteTokens! - oneHour) * rates.cacheWrite +
        oneHour * (rates.cacheWrite1h ?? rates.cacheWrite)) /
      1_000_000
    );
  });
  const costUsd =
    unique.length && priced.every((v) => v !== null)
      ? priced.reduce<number>((n, v) => n + v!, 0)
      : null;
  const eligibilityKnown =
    unique.length > 0 &&
    unique.every(
      (call) =>
        typeof call.inputTokens === "number" &&
        typeof call.cacheReadTokens === "number" &&
        typeof call.cacheWriteTokens === "number" &&
        (minimumCacheTokens !== undefined || call.cacheReadTokens! + call.cacheWriteTokens! > 0),
    );
  const eligibleCalls = eligibilityKnown
    ? unique.filter(
        (call) =>
          minimumCacheTokens === undefined ||
          call.inputTokens! + call.cacheReadTokens! + call.cacheWriteTokens! >= minimumCacheTokens,
      )
    : [];
  const eligible = eligibleCalls.reduce(
    (n, call) => n + call.inputTokens! + call.cacheReadTokens! + call.cacheWriteTokens!,
    0,
  );
  const reads = eligibleCalls.reduce((n, call) => n + call.cacheReadTokens!, 0);
  const operationCosts = Object.fromEntries(
    OPERATION_KINDS.map((operation) => {
      const indexes = unique.flatMap((c, i) =>
        (c.operation ?? "answer") === operation ? [i] : [],
      );
      return [
        operation,
        indexes.every((i) => priced[i] !== null)
          ? indexes.reduce((n, i) => n + priced[i]!, 0)
          : null,
      ];
    }),
  ) as Record<Operation, number | null>;
  return {
    ...usage,
    costUsd,
    costSources: [
      ...new Set(
        unique.flatMap((call, index) =>
          priced[index] === null
            ? []
            : [
                call.costSource === "provider-reported"
                  ? "provider-reported"
                  : pricing
                    ? "explicit-pricing-estimate"
                    : "pi-catalog-estimate",
              ],
        ),
      ),
    ],
    modelCalls: unique.length,
    cacheHitRate: eligibilityKnown && eligible ? reads / eligible : null,
    operationCosts,
  };
}
