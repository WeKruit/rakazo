import type { AgentHarnessToolInvocation, Context } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { toolCompletionAuditPayload, toolResultError } from "../../src/runtime/run-projection.js";
import type {
  ConfirmationDecision,
  SendToolDefinition,
  ToolDefinition,
  ToolScope,
  ToolServices,
} from "./contract.js";
import { effectKey } from "@rakazo/domain/approvals";
import { buildOperations, dispatchApproved } from "./factory.js";
import { buildToolSet } from "../../src/runtime/pi-tool-set.js";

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

it("runs native calls with their own signal and memo and stops before an aborted retry", async () => {
  const controller = new AbortController();
  const input = {
    scope,
    toolCallId: "call",
    invocationId: invocation.invocationId,
    operationId: invocation.operationId,
    signal: controller.signal,
    progress: vi.fn(),
    memo: { getMemo: vi.fn(), setMemo: vi.fn() },
  };
  const run = vi.fn(readTool.run);
  const { tools } = buildOperations([{ ...readTool, run }], {
    services: services({ kind: "settled", result: {} }),
  });
  const tool = tools[0]!;
  await tool.execute({}, input);
  const call = run.mock.calls[0]![1];
  expect(call.signal).toBe(input.signal);
  expect(call.memo).toBe(input.memo);
  controller.abort(new Error("Stopped"));
  await expect(tool.execute({}, input)).rejects.toThrow("Stopped");
  expect(run).toHaveBeenCalledOnce();
});

describe("buildToolSet", () => {
  it("runs a read with the turn's scope and lets Pi replay it", async () => {
    const set = buildToolSet([readTool], { services: services({ kind: "settled", result: {} }) });
    const [tool] = set.tools;
    expect(tool!.replay).toBe("safe");
    const result = await tool!.execute("call", {}, () => undefined, scope, invocation, context);
    expect(result.details).toEqual({ roleId: "role" });
  });

  it("keeps a send tool's TypeBox schema for Pi while the native operation stays plain JSON", () => {
    const options = { services: services({ kind: "settled", result: {} }) };
    const [pi] = buildToolSet([sendTool(vi.fn())], options).tools;
    const [native] = buildOperations([sendTool(vi.fn())], options).tools;
    // TypeBox marks its schemas with non-enumerable metadata; Pi validates by it.
    expect(Object.getOwnPropertyNames(pi!.parameters)).toContain("~unsafe");
    expect(Object.getOwnPropertyNames(native!.parameters)).not.toContain("~unsafe");
    expect(JSON.parse(JSON.stringify(pi!.parameters))).toEqual(JSON.parse(JSON.stringify(native!.parameters)));
    expect(native!.parameters).toMatchObject({ properties: { confirmed_by: expect.any(Object) } });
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

  it("tells the agent what the recruiter changed on the card before sending", async () => {
    const dispatch = vi.fn<SendToolDefinition["dispatch"]>(async () => ({
      status: "sent",
      result: { sent: true },
    }));
    const edited = services({
      kind: "confirmed",
      effectId: "effect-1",
      request: { to: "b@example.com" },
    });
    const set = buildToolSet([sendTool(dispatch)], { services: edited });
    const result = await set.tools[0]!.execute(
      "call",
      { to: "a@example.com", confirmed_by: { card: "card-1" } },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(result.details).toEqual({
      sent: true,
      recruiterChangedBeforeSending: { to: { drafted: "a@example.com", sent: "b@example.com" } },
    });
  });

  it("records a send tool's call that sends nothing, with no card and no confirmation", async () => {
    const tool = sendTool(vi.fn());
    tool.prepareSend = async () => ({ settled: { plans: [] } });
    const ledger = services({ kind: "settled", result: {} });
    vi.mocked(ledger.effects.claim).mockResolvedValue({ effectId: "effect-1" });
    const set = buildToolSet([tool], { services: ledger });
    const result = await set.tools[0]!.execute(
      "call",
      { to: "a@example.com" },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(result.details).toEqual({ plans: [] });
    expect(ledger.confirmation.decide).not.toHaveBeenCalled();
    expect(ledger.effects.claim).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "send_email", idempotencyKey: effectKey("inv-1") }),
    );
    expect(ledger.effects.complete).toHaveBeenCalledWith("effect-1", "succeeded", { plans: [] });
  });

  it.each(["unknown", "queued"] as const)(
    "preserves a %s dispatch on both native reply paths",
    async (status) => {
      // A provider can return a message id before the send receipt is confirmed.
      const raw = { id: "provider-message", accepted: true };
      const dispatch = vi.fn<SendToolDefinition["dispatch"]>(async () => ({ status, result: raw }));
      const svc = services({
        kind: "confirmed",
        request: { to: "a@example.test" },
        effectId: "effect",
      });
      const set = buildToolSet([sendTool(dispatch)], { services: svc });
      const call = {
        scope,
        invocationId: "inv-1",
        operationId: "run-1",
        signal: new AbortController().signal,
        progress: () => undefined,
        memo: invocation,
        services: svc,
      };
      const direct = await set.tools[0]!.execute(
        "call",
        { to: "a@example.test" },
        () => {},
        scope,
        invocation,
        context,
      );
      const pressed = await dispatchApproved(
        set,
        { id: "effect", kind: "send_email", request: {} },
        call,
      );
      for (const result of [direct, pressed]) {
        expect(result.details).toMatchObject({ deliveryStatus: status, providerResult: raw });
        expect(result.content[0]).toMatchObject({
          type: "text",
          text: expect.stringContaining(status),
        });
        expect(Boolean(toolResultError(result))).toBe(status === "unknown");
        expect(
          toolCompletionAuditPayload({
            name: "send_email",
            executionId: "call",
            result,
            durationMs: 1,
          }),
        ).toMatchObject({
          deliveryStatus: status,
          outcome: status === "unknown" ? "error" : "succeeded",
        });
      }
    },
  );

  it("runs a pressed card stored under another kind through the tool that claims it", async () => {
    const plain = vi.fn<SendToolDefinition["dispatch"]>(async () => ({
      status: "sent",
      result: { by: "connector" },
    }));
    const owned = vi.fn<SendToolDefinition["dispatch"]>(async () => ({
      status: "sent",
      result: { by: "scheduling" },
    }));
    const connectorTool = { ...sendTool(plain), name: "create_event" };
    const schedulingTool: SendToolDefinition = {
      ...sendTool(owned),
      name: "recruiting_scheduling",
      dispatches: (effect) =>
        typeof effect.result === "object" &&
        effect.result !== null &&
        !Array.isArray(effect.result) &&
        "schedulingApprovalEvidence" in effect.result,
    };
    const set = buildToolSet([connectorTool, schedulingTool], {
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
    const booked = await dispatchApproved(
      set,
      {
        id: "effect-1",
        kind: "create_event",
        request: {},
        result: { schedulingApprovalEvidence: { planId: "plan-1" } },
      },
      call,
    );
    expect(booked.details).toEqual({ by: "scheduling" });
    const plainSend = await dispatchApproved(
      set,
      { id: "effect-2", kind: "create_event", request: {}, result: null },
      call,
    );
    expect(plainSend.details).toEqual({ by: "connector" });
    expect(owned).toHaveBeenCalledTimes(1);
  });

  it("runs a send tool's call that is not an outside send as an internal action", async () => {
    const dispatch = vi.fn();
    const tool: SendToolDefinition = {
      ...sendTool(dispatch),
      confirms: (args) => args.operation !== "read",
      run: async () => ({ senders: [] }),
    };
    const ledger = services({ kind: "settled", result: {} });
    const set = buildToolSet([tool], { services: ledger });
    const read = await set.tools[0]!.execute(
      "call",
      { operation: "read" },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(read.details).toEqual({ senders: [] });
    expect(ledger.confirmation.decide).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    await set.tools[0]!.execute(
      "call",
      { operation: "confirm", to: "a@example.com" },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(ledger.confirmation.decide).toHaveBeenCalledTimes(1);
  });

  it("holds a call an owner's rule asks about on its card, and runs it once when pressed", async () => {
    const run = vi.fn(async (args: Record<string, unknown>) => ({ saved: args.note }));
    const noteTool: ToolDefinition = {
      name: "save_note",
      description: "Saves a note.",
      parameters: Type.Object({ note: Type.String() }),
      family: "recruiting",
      effect: "internal",
      run,
    };
    const held = services({
      kind: "card",
      effectId: "effect-1",
      result: { content: [{ type: "text", text: "Card shown." }], details: {} },
    });
    const set = buildToolSet([noteTool], {
      services: held,
      heldByRule: (toolCallId) => toolCallId === "held-call",
    });
    const paused = await set.tools[0]!.execute(
      "held-call",
      { note: "hi" },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(paused.terminate).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(held.confirmation.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "save_note",
        send: expect.objectContaining({ request: { note: "hi" }, ownerRule: true }),
      }),
    );
    // Not held: the call runs as it is.
    await set.tools[0]!.execute(
      "free-call",
      { note: "a" },
      () => undefined,
      scope,
      invocation,
      context,
    );
    expect(run).toHaveBeenCalledTimes(1);

    const call = {
      scope,
      invocationId: "inv-1",
      operationId: "run-2",
      signal: new AbortController().signal,
      progress: () => undefined,
      memo: invocation,
      services: held,
    };
    const result = await dispatchApproved(
      set,
      { id: "effect-1", kind: "save_note", request: { note: "hi" }, result: { ownerRule: true } },
      call,
    );
    expect(result.details).toEqual({ saved: "hi" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(held.effects.complete).toHaveBeenCalledWith("effect-1", "succeeded", { saved: "hi" });
    // A card no rule held for this tool is never replayed.
    await expect(
      dispatchApproved(set, { id: "effect-2", kind: "save_note", request: { note: "x" } }, call),
    ).rejects.toThrow("No send tool");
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
    expect(result.details).toMatchObject({
      deliveryStatus: "unknown",
      providerResult: { outcome: "unknown" },
    });
    await expect(
      dispatchApproved(set, { id: "effect-2", kind: "read_role", request: {} }, call),
    ).rejects.toThrow("No send tool");
  });
});
