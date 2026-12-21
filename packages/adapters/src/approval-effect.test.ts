import { beginExternalEffect } from "@rakazo/domain/approvals";
import { catalogApprovalDetails, catalogApprovalRequest } from "@rakazo/core";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { describe, expect, it, vi } from "vitest";
import {
  approvalPausedToolResult,
  catalogApprovalConnectorId,
  completeExternalEffect,
  deniedCardsSince,
  inputPausedToolResult,
  isApprovalPausedResult,
  isToolPauseResult,
  resolveDuplicateEffectGate,
} from "./approval-effect.js";

describe("approved effect replay", () => {
  it("still recognizes the full catalog envelope as a catalog replay", () => {
    const marker = "__rakazoCatalogTool";
    const approved = catalogApprovalRequest(
      "installed_execute_tool",
      { id: "install-A:notes.write", arguments: { text: "approved" } },
      marker,
    );
    expect(catalogApprovalDetails(approved, marker)).toEqual({
      toolName: "installed_execute_tool",
      args: { id: "install-A:notes.write", arguments: { text: "approved" } },
    });
  });
});

describe("approvalEffectKey", () => {
  it("is stable across arg key order", () => {
    const left = approvalEffectKey("run-1", "destination.write", {
      collection: "notes",
      title: "Result",
      body: "hello",
    });
    const right = approvalEffectKey("run-1", "destination.write", {
      body: "hello",
      collection: "notes",
      title: "Result",
    });
    expect(left).toBe(right);
  });

  it("differs when args change", () => {
    const first = approvalEffectKey("run-1", "destination.write", { body: "one" });
    const second = approvalEffectKey("run-1", "destination.write", { body: "two" });
    expect(first).not.toBe(second);
  });
});

describe("resolveDuplicateEffectGate", () => {
  it("executes only after approval", () => {
    expect(resolveDuplicateEffectGate({ status: "approved" }, "archive_bot")).toEqual({
      action: "execute",
    });
  });

  it("names a cancelled send card's subject and reads a new title as the email's", () => {
    const gate = resolveDuplicateEffectGate(
      {
        status: "denied",
        result: {
          instantlyActivationShown: {
            firstEmail: null,
            recipients: [{ firstEmail: { subject: "Old subject", body: "Hi" } }],
          },
        },
      },
      "connectors_execute_tool",
    );
    expect(gate).toMatchObject({
      action: "return",
      result: { error: expect.stringContaining('subject was "Old subject"') },
    });
  });

  it("tells a run about another run's cancelled card only before it has acted on it", () => {
    // deny 11-21: after the new card was approved, the resumed run was told again about the card
    // cancelled before it started, saved the email again and asked a needless question.
    const lastWord = new Date("2026-11-21T10:03:30Z");
    const started = new Date("2026-11-21T10:04:35Z");
    expect(deniedCardsSince(lastWord, started, false)).toEqual(lastWord);
    expect(deniedCardsSince(lastWord, started, true)).toEqual(started);
    expect(deniedCardsSince(undefined, started, true)).toEqual(started);
    expect(deniedCardsSince(undefined, undefined, false)).toEqual(new Date(0));
  });

  it("returns denial without executing", () => {
    expect(resolveDuplicateEffectGate({ status: "denied" }, "destination.write")).toEqual({
      action: "return",
      result: {
        error: "The user denied this action on its card; nothing was done.",
      },
    });
  });

  it("returns paused for intended effects instead of executing", () => {
    expect(resolveDuplicateEffectGate({ status: "intended" }, "archive_bot")).toEqual({
      action: "paused",
    });
    expect(resolveDuplicateEffectGate({ status: "intended" }, "delete_bot")).toEqual({
      action: "paused",
    });
  });

  it("fails closed for executing effects", () => {
    expect(resolveDuplicateEffectGate({ status: "executing" }, "destination.write")).toEqual({
      action: "uncertain",
      toolName: "destination.write",
    });
  });

  it("returns a previously reconciled uncertain result", () => {
    const result = { error: "outcome unknown", uncertain: true };
    expect(
      resolveDuplicateEffectGate({ status: "uncertain", result }, "destination.write"),
    ).toEqual({ action: "return", result });
  });
});

describe("beginExternalEffect", () => {
  it("claims intended effects exactly once", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
      },
    };

    await expect(beginExternalEffect(store, "effect-1", "intended")).resolves.toBe(true);
    await expect(beginExternalEffect(store, "effect-1", "intended")).resolves.toBe(false);
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "intended" },
      data: { status: "executing" },
    });
  });
});

describe("completeExternalEffect", () => {
  it("does not let a stale worker overwrite a reconciled effect", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const result = { written: true };

    await expect(completeExternalEffect(store, "effect-1", "executing", result)).resolves.toBe(
      false,
    );
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "executing" },
      data: { status: "completed", result },
    });
  });
});

describe("isToolPauseResult", () => {
  it("pauses for a native question without labelling it an approval", () => {
    const result = inputPausedToolResult();
    expect(isToolPauseResult(result)).toBe(true);
    expect(result).toMatchObject({ terminate: true, details: { input: "paused" } });
    expect(result.details).not.toHaveProperty("approval");
  });
  it("detects approval and secret pauses", () => {
    expect(isToolPauseResult(approvalPausedToolResult())).toBe(true);
    expect(
      isToolPauseResult({
        kind: "agent_tool_result",
        terminate: true,
        details: { secret: "paused" },
      }),
    ).toBe(true);
    expect(isToolPauseResult({ ok: true })).toBe(false);
  });
});

describe("approvalPausedToolResult", () => {
  it("returns a terminating agent tool result", () => {
    const paused = approvalPausedToolResult();
    expect(isApprovalPausedResult(paused)).toBe(true);
    expect(paused).toMatchObject({
      kind: "agent_tool_result",
      terminate: true,
      details: { approval: "paused" },
    });
    expect(isApprovalPausedResult({ ok: true })).toBe(false);
  });
});

describe("approvals stored in the catalog form", () => {
  it("names the connector a stored catalog wrapper stood for", () => {
    expect(catalogApprovalConnectorId("connectors_execute_tool")).toBe("mcp");
    expect(catalogApprovalConnectorId("mcp_execute_tool")).toBe("mcp");
    expect(catalogApprovalConnectorId("installed_execute_tool")).toBe("installed");
  });
});
