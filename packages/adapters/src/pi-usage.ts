import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { AgentUsage } from "@rakazo/adapter-kit";

/** The price table the costs Pi computes come from. */
export const PI_PRICING_VERSION = "pi-ai-0.87.1";

/** Pi initializes absent usage to zero. Only raw numeric fields can prove reported zero. */
export type ReportedUsageFields = Set<keyof AgentUsage>;
const reportedCosts = new WeakMap<ReportedUsageFields, number>();
const reportedValues = new WeakMap<ReportedUsageFields, Map<keyof AgentUsage, number>>();
export function normalizePiUsage(
  usage: Partial<Usage> | undefined,
  model: Pick<Model<Api>, "cost">,
  reported: ReportedUsageFields = new Set(),
): AgentUsage {
  const token = (value: number | undefined, key: keyof AgentUsage) =>
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    (value > 0 || (reported.has(key) && (reportedValues.get(reported)?.get(key) ?? 0) === 0))
      ? value
      : null;
  const inputTokens = token(usage?.input, "inputTokens");
  const outputTokens = token(usage?.output, "outputTokens");
  const cacheReadTokens = token(usage?.cacheRead, "cacheReadTokens");
  const cacheWriteTokens = token(usage?.cacheWrite, "cacheWriteTokens");
  const rawTotal = reportedValues.get(reported)?.get("totalTokens");
  const buckets = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens];
  const derivedTotal = buckets.every((value) => value !== null)
    ? buckets.reduce<number>((sum, value) => sum + value!, 0)
    : null;
  // Pi synthesizes totals using zero placeholders for absent cache measurements.
  // Trust a reported total, or derive one only from a complete measured breakdown.
  const totalTokens = reported.has("totalTokens")
    ? token(rawTotal ?? usage?.totalTokens, "totalTokens")
    : derivedTotal !== null && Number.isSafeInteger(derivedTotal)
      ? derivedTotal
      : null;
  // An unmeasured cache-write bucket does not block pricing: OpenAI's Responses and Codex
  // APIs never report cache writes (no write surcharge exists there), and Pi already priced
  // the absent bucket as zero in usage.cost.total. Requiring it left every OpenAI call unpriced.
  const costKnown =
    !!model.cost &&
    Object.values(model.cost).some((rate) => rate > 0) &&
    inputTokens !== null &&
    outputTokens !== null &&
    (model.cost.cacheRead === 0 || cacheReadTokens !== null);
  const providerCost = reportedCosts.get(reported);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens: token(usage?.cacheWrite1h, "cacheWrite1hTokens"),
    reasoningTokens: token(usage?.reasoning, "reasoningTokens"),
    totalTokens,
    costUsd:
      providerCost ??
      (costKnown && typeof usage?.cost?.total === "number" && Number.isFinite(usage.cost.total)
        ? usage.cost.total
        : null),
    costSource:
      providerCost !== undefined ? "provider-reported" : costKnown ? "pi-catalog-estimate" : null,
    pricingVersion: providerCost !== undefined ? null : costKnown ? PI_PRICING_VERSION : null,
    usageSource: reported.size ? "provider-reported-via-pi" : "pi-normalized",
  };
}
