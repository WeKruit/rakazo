import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { approvedReplayArgs } from "./approval-effect.js";
import { resolveRoutedCall } from "./lazy-tool-catalog.js";

describe("executor approval replay", () => {
  it("resolves a routed call to the routed source when tool names collide", () => {
    const tools: ConnectorTool[] = ["install-A", "install-B"].map((resourceId) => ({
      name: "create_item",
      description: "Create one item",
      inputSchema: {
        type: "object",
        properties: { count: { type: "integer", default: 3 } },
        additionalProperties: false,
      },
      route: { connectorId: "installed", resourceId, toolName: "create_item" },
    }));
    const resolved = resolveRoutedCall(
      {
        tool: "create_item",
        args: {},
        executionId: "approved",
        route: { connectorId: "installed", resourceId: "install-A", toolName: "create_item" },
      },
      tools,
    );
    expect(resolved?.call.route?.resourceId).toBe("install-A");
    // The tool's schema fills its defaults, as the approved request was parsed.
    expect(resolved?.call.args).toEqual({ count: 3 });
    expect(
      resolveRoutedCall(
        {
          tool: "create_item",
          args: {},
          executionId: "x",
          route: { connectorId: "installed", toolName: "create_item" },
        },
        tools,
      ),
    ).toBeUndefined();
  });

  it("preserves direct approved args that use the catalog marker as data", () => {
    const approvedRequest = {
      __rakazoCatalogTool: "user-provided-value",
      target: "approved",
    };

    expect(approvedReplayArgs(approvedRequest, "__rakazoCatalogTool")).toEqual(approvedRequest);
  });
});
