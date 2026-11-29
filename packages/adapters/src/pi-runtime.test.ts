import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "./builtin-tools.js";
import { parametersFor, serializeToolResult } from "./pi-runtime.js";
import { TOOL_RESULT_TEXT_LIMIT } from "./pi-runtime-limits.js";

it("gives the memory tool a nonnegative revision and its commands in Pi's tool schema", () => {
  const schema = parametersFor(builtinAgentTools.find((tool) => tool.name === "memory")!);
  expect(schema.required).toEqual(["command"]);
  expect(schema.properties).toHaveProperty(
    "expectedRevision",
    expect.objectContaining({ type: "integer", minimum: 0 }),
  );
  expect(schema.properties).toHaveProperty(
    "command",
    expect.objectContaining({
      enum: ["view", "create", "str_replace", "insert", "delete", "rename", "search"],
    }),
  );
});

describe("serializeToolResult", () => {
  it.each(["current", "retrieval"] as const)(
    "projects an exact duplicate MCP text payload once before the %s limit without changing the receipt",
    (strategy) => {
      const structuredContent = { data: { note: "x".repeat(6_500) } };
      const content = [{ type: "text", text: JSON.stringify(structuredContent) }];
      const result = Object.freeze({
        content,
        structuredContent,
        isError: true,
        _meta: { cursor: 2 },
        extra: "retained",
      });
      expect(JSON.stringify(result).length).toBeGreaterThan(TOOL_RESULT_TEXT_LIMIT);

      const serialized = serializeToolResult(result, strategy, "mcp__service__read", {});

      expect(JSON.parse(serialized)).toEqual({
        structuredContent,
        isError: true,
        _meta: { cursor: 2 },
        extra: "retained",
      });
      expect(result.content).toBe(content);
      expect(result.content[0]?.text).toBe(JSON.stringify(structuredContent));
    },
  );

  const structuredContent = { value: "retained" };
  const exact = { type: "text", text: JSON.stringify(structuredContent) };
  it.each([
    { structuredContent, content: [{ type: "text", text: '{ "value": "retained" }' }] },
    { structuredContent, content: [exact, { type: "text", text: "another block" }] },
    { structuredContent, content: [exact, { type: "image", data: "AA==", mimeType: "image/png" }] },
    { structuredContent, content: [{ ...exact, annotations: { audience: ["user"] } }] },
    { content: [exact], isError: false },
    { structuredContent, content: "unknown content shape" },
    "unknown result",
  ])("preserves non-duplicate, multipart, annotated and unknown results: %j", (result) => {
    expect(serializeToolResult(result, "current", "mcp__service__read", {})).toBe(
      JSON.stringify(result),
    );
  });

  it("still applies the existing limit when the deduplicated projection is too large", () => {
    const structuredContent = { value: "x".repeat(TOOL_RESULT_TEXT_LIMIT) };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    };
    const projected = serializeToolResult(result, "current", "mcp__service__read", {});
    expect(projected.length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(JSON.parse(projected)).toMatchObject({ contextTruncated: true });
  });

  it.each(["current", "retrieval"] as const)(
    "marks only the model excerpt omitted when %s result metadata cannot fit",
    (strategy) => {
      const result = {
        isError: false,
        rows: Array.from({ length: 100 }, (_, index) => ({
          id: `row-${index}`,
          name: "x".repeat(120),
          status: "unreviewed",
        })),
      };
      const original = JSON.stringify(result);
      const projected = serializeToolResult(result, strategy, "mcp__service__read", {});
      expect(projected.length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
      expect(JSON.parse(projected)).toEqual({
        contextTruncated: true,
        isError: false,
        notice: "Model excerpt omitted; original result unchanged. Never repeat writes.",
      });
      expect(JSON.stringify(result)).toBe(original);
    },
  );
});
