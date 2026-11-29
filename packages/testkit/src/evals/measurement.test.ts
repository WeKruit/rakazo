import { expect, it } from "vitest";
import { gradeHistory, historyFixture } from "./history-fixtures.js";
import {
  measureCalls,
  validatePricing,
} from "./measurement.js";

const pricing = {
  source: "fixture",
  version: "v1",
  input: 1,
  output: 2,
  cacheRead: 0.1,
  cacheWrite: 3,
};
it("accounts cache buckets once, reasoning within output, operations and duplicate events", () => {
  const call = {
    id: "one",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 200,
    cacheWriteTokens: 10,
    reasoningTokens: 20,
    totalTokens: 360,
    operation: "compaction",
  };
  const report = measureCalls([call, call], pricing);
  expect(report.costUsd).toBeCloseTo(0.00025);
  expect(report.modelCalls).toBe(1);
  expect(report.cacheHitRate).toBeCloseTo(200 / 310);
  expect(report.operationCosts.compaction).toBe(report.costUsd);
});
it("does not turn missing usage or placeholder catalog costs into free inference", () => {
  expect(measureCalls([{ id: "one", inputTokens: 0, outputTokens: 0 }]).costUsd).toBeNull();
  expect(
    measureCalls([{ id: "one", inputTokens: 0, outputTokens: 0 }], pricing).cacheHitRate,
  ).toBeNull();
  expect(() => validatePricing({ input: 0 })).toThrow();
});
it("generates reproducible 10k originals and rejects obsolete decisions and writes", () => {
  const fixture = historyFixture(10000, "changed");
  expect(fixture).toEqual(historyFixture(10000, "changed"));
  expect(fixture.messages).toHaveLength(10000);
  expect(gradeHistory(fixture, "Tuesday graphite", 0).every((c) => c.pass)).toBe(true);
  expect(gradeHistory(fixture, "Friday cobalt", 0).every((c) => c.pass)).toBe(false);
  expect(gradeHistory(fixture, "Tuesday graphite", 1).every((c) => c.pass)).toBe(false);
});

it("uses provider-reported charge when cache buckets are unavailable", () => {
  expect(
    measureCalls(
      [
        {
          id: "one",
          inputTokens: 10,
          outputTokens: 4,
          costUsd: 0.002,
          costSource: "provider-reported",
        },
      ],
      pricing,
    ).costUsd,
  ).toBe(0.002);
});
it("prices one-hour writes as a subset without charging them twice", () => {
  const report = measureCalls(
    [
      {
        id: "one",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 100,
        cacheWrite1hTokens: 40,
      },
    ],
    { ...pricing, cacheWrite1h: 6 },
  );
  expect(report.costUsd).toBeCloseTo((60 * 3 + 40 * 6) / 1_000_000);
  expect(
    measureCalls(
      [{ id: "one", inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }],
      pricing,
      100,
    ).cacheHitRate,
  ).toBeNull();
});

it("leaves known one-hour write charges unknown without their price", () => {
  expect(
    measureCalls(
      [
        {
          id: "one",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 100,
          cacheWrite1hTokens: 40,
        },
      ],
      pricing,
    ).costUsd,
  ).toBeNull();
});

