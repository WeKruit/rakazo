import type { ConnectorTool } from "@rakazo/adapter-kit";
import { boundDirectApprovalRequest, catalogApprovalRequest } from "@rakazo/core";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { describe, expect, it } from "vitest";
import { approvedReplayArgs, createApprovedEffectReplayQueue } from "./approval-effect.js";
import { APPROVED_EFFECT_REPLAY_ORDER, approvalReplayEffectToolName } from "./executor.js";
import { disambiguateInstalledToolNames, resolveRoutedCall } from "./lazy-tool-catalog.js";

describe("executor approval replay", () => {
  it.each([
    ["MCP", "install-mcp", "notes.write"],
    ["API", "install-api", "createContact"],
  ])("replays a pre-namespaced installed %s approval", (_kind, resourceId, toolName) => {
    const [tool] = disambiguateInstalledToolNames([
      {
        name: toolName,
        description: toolName,
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId, toolName },
      },
    ]);
    const request = catalogApprovalRequest(
      "installed_execute_tool",
      { id: `${resourceId}:${toolName}`, arguments: {} },
      "__rakazoCatalogTool",
    );
    const queue = createApprovedEffectReplayQueue([{ kind: toolName, request }]);

    expect(tool!.name).toBe(toolName);
    expect(queue.take(tool!.name)).toEqual(request);
    expect(queue.assertDrained).not.toThrow();
  });

  it("uses a stable secondary key when approval timestamps match", () => {
    expect(APPROVED_EFFECT_REPLAY_ORDER).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
  });

  it("keeps the original approval effect key after collision uniquify", () => {
    const args = { target: "approved" };
    const original = approvalEffectKey("run", "delete_item", args);
    const uniquified = approvalEffectKey("run", "installed__install-A__delete_item", args);
    expect(original).not.toBe(uniquified);
    const replayName = approvalReplayEffectToolName(
      "installed__install-A__delete_item",
      "delete_item",
      true,
    );
    expect(approvalEffectKey("run", replayName, args)).toBe(original);
  });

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
