import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { supplementPiModels } from "./pi-current-models.js";
import { normalizePiUsage, type ReportedUsageFields } from "./pi-usage.js";

const model: Model<Api> = {
  provider: "openrouter",
  id: "fixture",
  api: "openai-completions",
  name: "fixture",
  baseUrl: "https://model.example.test/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
  contextWindow: 4096,
  maxTokens: 256,
};

describe("Pi usage accounting", () => {
  it("does not derive an unsafe integer total from valid component counts", () => {
    expect(
      normalizePiUsage(
        {
          input: Number.MAX_SAFE_INTEGER,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: Number.MAX_SAFE_INTEGER + 1,
        },
        model,
        new Set(["cacheReadTokens", "cacheWriteTokens"]),
      ).totalTokens,
    ).toBeNull();
  });
  it("keeps fractional or unsafe token counts unknown", () => {
    expect(
      normalizePiUsage({ input: 1.5, output: Number.MAX_SAFE_INTEGER + 1 }, model),
    ).toMatchObject({ inputTokens: null, outputTokens: null });
  });
  it("keeps compatible zero pricing unknown", () => {
    expect(
      normalizePiUsage(
        {
          input: 10,
          output: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ).costUsd,
    ).toBeNull();
  });
});

describe("production model pricing", () => {
  const catalog = supplementPiModels(builtinModels());
  it.each([
    ["openai-codex", "gpt-6.1-sol"],
    ["openai-codex", "gpt-6-luna"],
    ["openai", "gpt-6-luna"],
  ])("prices %s/%s although the Responses API never reports cache writes", (provider, id) => {
    const model = catalog.getModel(provider, id);
    expect(model).toBeDefined();
    // Pi's Responses parsers leave cacheWrite at its zero placeholder: OpenAI has no
    // cache-write bucket, so the SSE observer never marks it as reported.
    const reported: ReportedUsageFields = new Set([
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "totalTokens",
    ]);
    const usage = { input: 60, output: 30, cacheRead: 40, cacheWrite: 0, totalTokens: 130 };
    const rates = model!.cost;
    const total = (60 * rates.input + 30 * rates.output + 40 * rates.cacheRead) / 1_000_000;
    const normalized = normalizePiUsage(
      {
        ...usage,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
      },
      model!,
      reported,
    );
    expect(normalized).toMatchObject({
      inputTokens: 60,
      cacheReadTokens: 40,
      cacheWriteTokens: null,
      costUsd: total,
      costSource: "pi-catalog-estimate",
      pricingVersion: "pi-ai-0.87.1",
    });
    expect(total).toBeGreaterThan(0);
  });
});
