import type { AgentHarnessToolInvocation, Context } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type {
  ConfirmationDecision,
  SendToolDefinition,
  ToolDefinition,
  ToolScope,
  ToolServices,
} from "./contract.js";
import { buildToolSet, dispatchApproved } from "./factory.js";

const scope: ToolScope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  sessionId: "session",
  roleId: "role",
  hideVendors: true,
};

const invocation: AgentHarnessToolInvocation = {
  invocationId: "inv-1",
  operationId: "run-1",
  turnId: "turn-1",
  getMemo: async () => undefined,
  setMemo: async () => undefined,
};

function services(decision: ConfirmationDecision): ToolServices {
  return {
    effects: { claim: vi.fn(), complete: vi.fn() },
    confirmation: {
      parameter: { type: "object" },
      split: (args) => {
        const { confirmed_by, ...rest } = args;
        return confirmed_by ? { args: rest, confirmation: { card: "card-1" } } : { args: rest };
      },
      decide: vi.fn(async () => decision),
    },
  };
}

function sendTool(dispatch: SendToolDefinition["dispatch"]): SendToolDefinition {
  return {
    name: "send_email",
    description: "Sends one email.",
    parameters: Type.Object({ to: Type.String() }),
    family: "connector",
    effect: "send",
    prepareSend: async (args) => ({
      request: { to: String(args.to) },
      card: { title: "Email", recipients: [String(args.to)], content: "Hi" },
    }),
    dispatch,
  };
}

const readTool: ToolDefinition = {
  name: "read_role",
  description: "Reads the role.",
  parameters: Type.Object({}),
  family: "recruiting",
  effect: "read",
  run: async (_args, call) => ({ roleId: call.scope.roleId }),
};

const context: Context = withAbortSignal(new AbortController().signal, BACKGROUND_CONTEXT);

describe("buildToolSet", () => {
  it("runs a read with the turn's scope and lets Pi replay it", async () => {
    const set = buildToolSet([readTool], { services: services({ kind: "settled", result: {} }) });
    const [tool] = set.tools;
    expect(tool!.replay).toBe("safe");
    const result = await tool!.execute("call", {}, () => undefined, scope, invocation, context);
    expect(result.details).toEqual({ roleId: "role" });
  });

  it("pauses a send on its card without sending", async () => {
    const dispatch = vi.fn();
    const set = buildToolSet([sendTool(dispatch)], {
      services: services({
        kind: "card",
        effectId: "effect-1",
        result: { content: [{ type: "text", text: "Card shown." }], details: {} },
      }),
    });
    const [tool] = set.tools;
    expect(tool!.replay).toBe("never");
    const result = await tool!.execute(
      "call",
      { to: "a@example.com" },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(result.terminate).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("sends a confirmed request once, as that call's result", async () => {
    const dispatch = vi.fn<SendToolDefinition["dispatch"]>(async () => ({
      status: "sent",
      result: { sent: true },
    }));
    const confirmation = services({
      kind: "confirmed",
      effectId: "effect-1",
      request: { to: "a@example.com" },
    });
    const set = buildToolSet([sendTool(dispatch)], { services: confirmation });
    const result = await set.tools[0]!.execute(
      "call",
      { to: "a@example.com", confirmed_by: { card: "card-1" } },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(result.details).toEqual({ sent: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![2]).toBe("effect-1");
    expect(confirmation.confirmation.decide).toHaveBeenCalledWith(
      expect.objectContaining({ confirmation: { card: "card-1" }, toolName: "send_email" }),
    );
  });

  it("refuses a second definition under one stored name", () => {
    expect(() =>
      buildToolSet([readTool, readTool], { services: services({ kind: "settled", result: {} }) }),
    ).toThrow("defined twice");
  });

  it("runs a pressed card's approved request through its own tool", async () => {
    const dispatch = vi.fn<SendToolDefinition["dispatch"]>(async () => ({
      status: "unknown",
      result: { outcome: "unknown" },
    }));
    const set = buildToolSet([sendTool(dispatch), readTool], {
      services: services({ kind: "settled", result: {} }),
    });
    const call = {
      scope,
      invocationId: "inv-1",
      operationId: "run-2",
      signal: new AbortController().signal,
      progress: () => undefined,
      memo: invocation,
      services: services({ kind: "settled", result: {} }),
    };
    const result = await dispatchApproved(
      set,
      { id: "effect-1", kind: "send_email", request: { to: "a@example.com" } },
      call,
    );
    expect(result.details).toEqual({ outcome: "unknown" });
    await expect(
      dispatchApproved(set, { id: "effect-2", kind: "read_role", request: {} }, call),
    ).rejects.toThrow("No send tool");
  });
});
