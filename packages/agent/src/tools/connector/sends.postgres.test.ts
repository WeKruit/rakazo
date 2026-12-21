import { gmailBatchDefinition } from "./gmail-batch.js";
import {
  reconcileApprovalVerifications,
  verifyDeferredApproval,
  type ApprovalDispatchBinding,
} from "@rakazo/adapters/modules/approval-verification";
import { stopThreadRuns } from "@rakazo/adapters/modules/thread-stop";
import { runApprovedCall } from "../../runtime/session-driver.js";
import { createHash, randomUUID } from "node:crypto";
import type { AgentHarnessToolInvocation, Context } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import type {
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { MessageBlock, type JsonValue } from "@rakazo/contracts";
import { boundDirectApprovalRequest, GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { createDb, createThreadMessage, conversationWork, createThreadMessageInTransaction, type Prisma, type PrismaClient } from "@rakazo/db"
import { getRecruitingWorkspace } from "@rakazo/domain/roles";
import { roleTool } from "../recruiting/role.js";
import { answerRunInput, createGroupRepos } from "@rakazo/domain/conversations"
import { ACCOUNT_PREFERENCES_FILE, listStandingChoices, removeStandingChoice, ROLE_PREFERENCES_FILE } from "@rakazo/domain/approvals";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { REVIEWED_EMAIL_BODIES } from "@rakazo/adapters/modules/approval-ask";
import { calendarEvidenceHash } from "@rakazo/adapters/modules/calendar-approval";
import { recordContactStop } from "@rakazo/adapters/modules/outreach-stops";
import {
  beginOwnMailboxDelivery,
  ownMailboxSendRefusal,
  settleUnknownOwnMailboxSends,
} from "@rakazo/adapters/modules/own-mailbox-sends";
import { offerCardConfirmation, sendRequestHash } from "@rakazo/adapters/modules/send-confirmation";
import { createSendConfirmation } from "../../../tools/_kit/confirmation.js";
import type { SendToolDefinition, ToolCall, ToolScope, ToolServices } from "../../../tools/_kit/contract.js";
import { approvedEffectRequest, createEffectLedger, effectKey } from "@rakazo/domain/approvals";
import { buildOperations, dispatchApproved } from "../../../tools/_kit/factory.js";
import { buildToolSet } from "../../runtime/pi-tool-set.js";
import { createReplySteps, type ReplyStepsDeps } from "../connector-reply.js";
import { fileLinkKey, openFileLink } from "@rakazo/adapters/modules/file-link";
import { activationCardChanged } from "@rakazo/adapters/modules/send-cards";
import { connectorDefinitions, createConnectorSend } from "./catalog.js";

// The send path of the runner on a real database (plan step 5, workstream C): a connector write
// no list classifies shows a card; one invocation sends once; a confirmation named in another run
// is refused and shows a new card; a send whose outcome is unknown is never sent again.

// Exercise a connected personal mailbox, which is optional in deployed configurations.
vi.mock("@rakazo/core", () =>
  import("@rakazo/adapters/modules/testing/gmail-user-connection").then((m) => m.coreWithGmail()),
);
const skip = process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL;
const REQUEST = { to: "ada@example.test", subject: "Backend role", body: "Hello Ada" };
const context: Context = withAbortSignal(new AbortController().signal, BACKGROUND_CONTEXT);

/** A tool no approval list names: its effect is unknown, so it is a send. */
const unknownWrite: ConnectorTool = {
  name: "frobnicate_widget",
  description: "Does something to a widget.",
  inputSchema: {
    type: "object",
    properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
  },
};

describe.skipIf(skip)("connector sends (Postgres)", () => {
  let db: ReturnType<typeof createDb>;
  let p: PrismaClient;
  // Short enough that the job queue names built from it (user + space, 128 characters at most)
  // fit: with "connector-sends-<uuid>" every Contacts rebuild an effect queues was refused.
  const id = `cs-${randomUUID()}`;
  const scope: ToolScope = {
    spaceId: id,
    userId: id,
    botId: `${id}-kruit`,
    threadId: `${id}-kruit`,
    sessionId: `${id}-session`,
    roleId: null,
    hideVendors: true,
  };

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    p = db.prisma;
    await p.user.create({ data: { id, name: "Synthetic recruiter", email: `${id}@test.invalid` } });
    await p.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
    await p.space.create({ data: { id, name: id, organizationId: id } });
    await p.bot.create({
      data: { id: scope.botId, spaceId: id, userId: id, name: "kruit", color: "purple" },
    });
    await p.thread.create({
      data: { id: scope.threadId, spaceId: id, userId: id, botId: scope.botId },
    });
  });
  afterAll(async () => {
    await p.thread.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
    await p.bot.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
    await p.space.deleteMany({ where: { id } }).catch(() => undefined);
    await p.organization.deleteMany({ where: { id } }).catch(() => undefined);
    await p.user.deleteMany({ where: { id } }).catch(() => undefined);
    await p.$disconnect();
  });

  async function run(status = "running") {
    await p.run.updateMany({
      where: { threadId: scope.threadId, status: { in: ["running", "waiting_input"] } },
      data: { status: "completed", completedAt: new Date() },
    });
    return p.run.create({
      data: {
        spaceId: id,
        botId: scope.botId,
        threadId: scope.threadId,
        userId: id,
        status,
        trigger: "user",
      },
    });
  }

  function harness(
    events: (call: ConnectorCall) => ConnectorEvent[],
    tool: ConnectorTool = unknownWrite,
    endpoints: ReadonlyMap<string, string> = new Map(),
    withReplies = false,
    files?: Pick<ReplyStepsDeps, "artifacts" | "fileLinks">,
  ) {
    const execute = vi.fn(async function* (call: ConnectorCall): AsyncIterable<ConnectorEvent> {
      yield* events(call);
    });
    const connector: ConnectorProvider = {
      describe: () => ({}) as never,
      discoverTools: async () => [tool],
      execute,
    };
    const effects = createEffectLedger(p);
    const services: ToolServices = {
      effects,
      confirmation: createSendConfirmation({ prisma: p, effects }),
    };
    const deps = {
      prisma: p,
      connector,
      effects,
      context: async () => ({
        operationId: "op",
        traceId: "trace",
        spaceId: id,
        userId: id,
        signal: new AbortController().signal,
      }),
    };
    const definitions = connectorDefinitions(
      withReplies ? { ...deps, replies: createReplySteps({ ...deps, ...files }) } : deps,
      [tool],
      endpoints,
    );
    const set = buildToolSet(definitions, { services });
    return { set, execute, services, definitions, connector };
  }

  const invocation = (operationId: string, invocationId = randomUUID()) =>
    ({
      invocationId,
      operationId,
      turnId: "turn",
      getMemo: async () => undefined,
      setMemo: async () => undefined,
    }) satisfies AgentHarnessToolInvocation;

  const call = (services: ToolServices, operationId: string): ToolCall => ({
    scope,
    invocationId: randomUUID(),
    operationId,
    signal: new AbortController().signal,
    progress: () => undefined,
    memo: invocation(operationId),
    services,
  });

  it("keeps the correction cited by an owner-held role edit across approval restart", async () => {
    const actor = { spaceId: id, userId: id, email: "", isDeploymentOwner: false };
    const member = { id, organizationId: id, userId: id, createdAt: new Date(), role: "owner" };
    await p.member.create({ data: member });
    await p.spaceMember.create({ data: { ...member, spaceId: id } });
    const peer = await p.bot.create({ data: { spaceId: id, userId: id, name: "Search", color: "green" } });
    const group = await createGroupRepos(p).createGroup(actor, {
      name: "Engineer", botIds: [scope.botId, peer.id], role: true,
    });
    const target = { ...scope, threadId: group.threadId, roleId: group.roleId! };
    const message = (text: string) => createThreadMessage(p, {
      threadId: target.threadId, role: "user", blocks: [{ kind: "text", text }],
    });
    const first = await message("Remote is fine.");
    const origin = { spaceId: id, userId: id, botId: scope.botId, threadId: target.threadId,
      sourceMessageId: first.id, status: "running", trigger: "user" };
    const current = await p.run.create({ data: origin });
    const quote = "Actually Rust is a must.";
    const correction = await message(quote);
    const tool = () => roleTool({ prisma: p, events: {} as never, artifacts: {} as never });
    const edit = tool();
    const args = edit.prepareArguments!({
      operation: "update", roleId: target.roleId,
      expectedRevision: (await getRecruitingWorkspace(p, actor, target))!.role.revision,
      intent: { basis: "direct", quote },
      brief: { fields: [], questions: [], searchFilters: [], rules: [] },
      criteria: { upsert: [{ id: "rust", priority: "hard", statement: "Rust experience",
        sourceRefs: [{ kind: "recruiter_verified", anchor: { kind: "message" } }] }] },
    });
    const { services } = harness(() => []);
    const held = buildOperations([edit], { services, heldByRule: () => true });
    const input = { ...call(services, current.id), scope: target, toolCallId: "edit" };
    await held.tools[0]!.execute(args, { ...input, promptMessageId: correction.id });
    const card = await p.message.findFirstOrThrow({ where: { runId: current.id, role: "bot" } });
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    expect(card.blocks).toMatchObject([{ approvalEvidenceHash: sendRequestHash(args) }]);
    expect(await answerRunInput(p, { spaceId: id, threadId: target.threadId, runId: current.id,
      messageId: card.id, answeredByUserId: id, answer: "allow" })).toBe(true);
    await expect(held.tools[0]!.execute(args, { ...input, promptMessageId: first.id }))
      .rejects.toThrow("The approved action belongs to a different prompt.");
    await p.run.update({ where: { id: current.id }, data: { status: "completed" } });
    const resumed = await p.run.create({ data: { ...origin, trigger: "card_answer" } });
    const fresh = harness(() => []).services;
    const result = await runApprovedCall({
      prisma: p, services: fresh, scope: target, signal: new AbortController().signal,
      config: { toolSet: buildToolSet([tool()], { services: fresh }) },
    }, resumed.id, null, effect.id);
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    const saved = (await getRecruitingWorkspace(p, actor, target))!.revision;
    expect(saved.criteria).toMatchObject([{ sourceRefs: [{ anchor: { messageId: correction.id }, quote }] }]);
    expect((await p.run.findUniqueOrThrow({ where: { id: resumed.id } })).sourceMessageId).toBe(first.id);
  });

  it("reserves the last Gmail delivery once across simultaneous approvals", async () => {
    const operation = await run();
    const base = { spaceId: id, runId: operation.id, kind: "mcp__gmail__send_message" };
    const message = (status: string) => ({
      ...base,
      id: randomUUID(),
      idempotencyKey: randomUUID(),
      status,
      request: { to: ["riley@example.test"] },
    });
    const pending = [message("intended"), message("intended")];
    try {
      await p.externalEffect.createMany({
        data: [
          ...Array.from({ length: 49 }, () => message("completed")),
          { ...message("completed"), request: { emails: [{ to: ["riley@example.test"] }] } },
          message("denied"),
          ...pending,
        ],
      });
      const decisions = await Promise.all(
        pending.map((row) => beginOwnMailboxDelivery(p, scope, row.id, "intended")),
      );
      expect(decisions.sort()).toEqual([false, true]);
      const rows = await p.externalEffect.findMany({
        where: { id: { in: pending.map((row) => row.id) } },
      });
      expect(rows.map((row) => row.status).sort()).toEqual(["executing", "failed"]);
    } finally {
      await p.externalEffect.deleteMany({ where: { runId: operation.id } });
    }
  });

  it("an unknown connector write shows a card and sends nothing", async () => {
    const { set, execute } = harness(() => [{ type: "result", data: { ok: true } }]);
    expect(set.byName.get(unknownWrite.name)?.effect).toBe("send");
    const current = await run();
    const result = await set.tools[0]!.execute(
      "call",
      REQUEST,
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    expect(result.terminate).toBe(true);
    expect(result.details).toMatchObject({ approval: "paused" });
    expect(execute).not.toHaveBeenCalled();
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    expect(effect).toMatchObject({ status: "intended", kind: unknownWrite.name });
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    expect(card.blocks).toEqual([
      expect.objectContaining({
        kind: "ask",
        status: "pending",
        toolCallId: "call",
        approvalEffectId: effect.id,
        approvalEvidenceHash: sendRequestHash(REQUEST),
      }),
    ]);
    const decline = {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      runId: current.id,
      messageId: card.id,
      answeredByUserId: scope.userId,
      answer: "deny",
    };
    expect(await answerRunInput(p, decline)).toBe(true);
    expect(await answerRunInput(p, decline)).toBe(false);
    const responses = await p.sessionInput.findMany({
      where: { session: { threadId: scope.threadId }, kind: "cardAnswer" },
    });
    expect(responses).toHaveLength(1);
    expect(responses[0]?.payload).toMatchObject({
      toolCallId: "call",
      effectId: effect.id,
      approved: false,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("the same invocation id sends once", async () => {
    const { set, execute, services } = harness(() => [{ type: "result", data: { sent: 1 } }]);
    const current = await run();
    const pressed = invocation(current.id);
    await set.tools[0]!.execute("call", REQUEST, () => undefined, scope, pressed, context);
    const effect = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "approved" } });
    const approved = { id: effect.id, kind: effect.kind, request: REQUEST };
    const first = await dispatchApproved(set, approved, call(services, current.id));
    const second = await dispatchApproved(set, approved, call(services, current.id));
    // The repeat of the same call finds the stored outcome as well.
    const repeat = await set.tools[0]!.execute(
      "call",
      REQUEST,
      () => undefined,
      scope,
      pressed,
      context,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0].executionId).toBe(effectKey(pressed.invocationId));
    expect(first.details).toEqual({ sent: 1 });
    expect(second.details).toEqual({ sent: 1 });
    expect(repeat.details).toEqual({ sent: 1 });
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "completed",
    });
  });

  it("a confirmation named in another run is refused and shows a new card", async () => {
    const { set, execute } = harness(() => [{ type: "result", data: { sent: 1 } }]);
    const shownBy = await run();
    const first = invocation(shownBy.id);
    await set.tools[0]!.execute("call", REQUEST, () => undefined, scope, first, context);
    const card = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(first.invocationId) },
    });
    const yes = await p.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: scope.threadId,
        role: "user",
        blocks: [{ kind: "text", text: "yes send it" }],
      }),
    );
    // Offered to the run the typed yes started, not to the one that names it below.
    const offeredTo = await run();
    await offerCardConfirmation(p, scope, {
      runId: offeredTo.id,
      effectIds: [card.id],
      messageId: yes.id,
    });
    const other = await run();
    const result = await set.tools[0]!.execute(
      "call",
      { ...REQUEST, confirmed_by: { card: card.id, message: yes.id } },
      () => undefined,
      scope,
      invocation(other.id),
      context,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(result.terminate).toBe(true);
    expect(await p.externalEffect.findUnique({ where: { id: card.id } })).toMatchObject({
      status: "intended",
    });
    const fresh = await p.externalEffect.findFirstOrThrow({ where: { runId: other.id } });
    expect(fresh).toMatchObject({ status: "intended", kind: unknownWrite.name });
    expect(fresh.id).not.toBe(card.id);
  });

  it("keeps an MCP tool rejection in the SDK response and the Postgres effect, including on replay", async () => {
    const { set, execute, services } = harness(() => [
      {
        type: "result",
        data: {
          isError: true,
          content: [{ type: "text", text: "Provider refused the recipient." }],
        },
      },
    ]);
    const current = await run();
    const pressed = invocation(current.id);
    await set.tools[0]!.execute("call", REQUEST, () => undefined, scope, pressed, context);
    const effect = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "approved" } });
    const approved = { id: effect.id, kind: effect.kind, request: REQUEST };
    await expect(dispatchApproved(set, approved, call(services, current.id))).rejects.toThrow(
      "refused the recipient",
    );
    expect(await p.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).toMatchObject({
      status: "failed",
      result: { isError: true },
    });
    await expect(dispatchApproved(set, approved, call(services, current.id))).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([402, 503])("keeps a partial send receipt without replay after HTTP %i", async (status) => {
    const uncertain = status === 503;
    const result = {
      error: `Step 1 accepted, step 2 returned HTTP ${status}`,
      ...(uncertain ? { uncertain: true } : {}),
      structuredContent: { source: "local_native_instantly_rest", result: {
        sent: [{ step: 1 }], unknown: uncertain ? [{ step: 2 }] : [], notSent: uncertain ? [] : [{ step: 2 }],
      } },
    };
    let invoked = false;
    const { set, execute, services } = harness(() => {
      if (invoked) return [{ type: "result", data: { error: "duplicate" } }];
      invoked = true;
      return [{ type: "result", data: result }];
    });
    const current = await run();
    const pressed = invocation(current.id);
    await set.tools[0]!.execute("call", REQUEST, () => undefined, scope, pressed, context);
    const effect = await p.externalEffect.update({
      where: { idempotencyKey: effectKey(pressed.invocationId) }, data: { status: "approved" },
    });
    const approved = { id: effect.id, kind: effect.kind, request: REQUEST };
    const dispatch = () => dispatchApproved(set, approved, call(services, current.id));
    if (uncertain) {
      for (let i = 0; i < 2; i++) expect((await dispatch()).details).toMatchObject({
        uncertain: true, deliveryStatus: "unknown", providerResult: result,
      });
    } else {
      await expect(dispatch()).rejects.toThrow(result.error);
      await expect(dispatch()).rejects.toThrow();
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await p.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).toMatchObject({
      status: uncertain ? "uncertain" : "failed", result,
    });
  }, 30_000);

  it("a send whose outcome is unknown is not sent again", async () => {
    const { set, execute, services } = harness(() => [
      {
        type: "error",
        message: "connection reset after the request was sent",
        outcome: "uncertain",
      },
    ]);
    const current = await run();
    const pressed = invocation(current.id);
    await set.tools[0]!.execute("call", REQUEST, () => undefined, scope, pressed, context);
    const effect = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "approved" } });
    const approved = { id: effect.id, kind: effect.kind, request: REQUEST };
    const first = await dispatchApproved(set, approved, call(services, current.id));
    expect(first.details).toMatchObject({ uncertain: true, deliveryStatus: "unknown" });
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "uncertain",
    });
    const again = await dispatchApproved(set, approved, call(services, current.id));
    expect(again.details).toMatchObject({ uncertain: true });
    await expect(
      set.tools[0]!.execute("call", REQUEST, () => undefined, scope, pressed, context),
    ).rejects.toThrow("outcome is unknown");
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("a send's evidence is saved with its card, under the send's own kind", async () => {
    const { services } = harness(() => []);
    const evidence = { schedulingApprovalEvidence: { requestHash: sendRequestHash(REQUEST) } };
    const booking: SendToolDefinition = {
      name: "recruiting_scheduling",
      description: "Books an interview.",
      parameters: Type.Object({}),
      family: "recruiting",
      effect: "send",
      prepareSend: async () => ({
        request: REQUEST,
        card: { title: "Book this interview?", recipients: [REQUEST.to], content: "Tue 10:00" },
        kind: "create_event",
        evidence,
      }),
      dispatch: vi.fn(),
    };
    const current = await run();
    const set = buildToolSet([booking], { services });
    const result = await set.tools[0]!.execute(
      "call",
      {},
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    expect(result.terminate).toBe(true);
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    expect(effect).toMatchObject({ kind: "create_event", status: "intended", result: evidence });
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    expect(card.blocks).toEqual([
      expect.objectContaining({
        approvalEffectId: effect.id,
        approvalEvidenceHash: calendarEvidenceHash(evidence.schedulingApprovalEvidence),
      }),
    ]);
  });
  it("choosing a sending address shows a card naming it; setting one up runs with none", async () => {
    const sender: ConnectorTool = {
      name: "native_instantly_ensure_sender",
      description: "Sets up or chooses the sending address.",
      inputSchema: { type: "object", properties: { operation: { type: "string" } } },
      route: { connectorId: "mcp", toolName: "native_instantly_ensure_sender", resourceId: "s" },
    };
    const { set, execute } = harness(() => [{ type: "result", data: { ready: true } }], sender);
    const current = await run();
    const setup = await set.tools[0]!.execute(
      "call",
      { operation: "status" },
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    expect(setup.details).toEqual({ ready: true });
    expect(execute).toHaveBeenCalledTimes(1);
    const choose = await set.tools[0]!.execute(
      "call",
      { operation: "confirm", email: "jo@send.example.test", display_name: "Acme" },
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    expect(choose.terminate).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    expect(card.blocks).toEqual([
      expect.objectContaining({
        text: "Use this sending address?",
        detail: "Acme <jo@send.example.test>",
        actions: [
          expect.objectContaining({ label: "Use this address" }),
          expect.objectContaining({ label: "Change the address" }),
        ],
      }),
    ]);
  });
  it("shows a person another role already emailed on the one send card, and its approval covers them", async () => {
    // Prod 12-13: approving a first email to someone another role had emailed was refused at
    // send time, then the recruiter was asked again and shown a second card (three confirmations).
    const serverId = `${id}-mail`;
    await p.mcpServer.create({
      data: {
        id: serverId,
        spaceId: id,
        userId: id,
        name: "mail",
        slug: "instantly",
        transport: "streamable_http",
        endpoint: "https://mail.test/mcp",
      },
    });
    const otherCampaign = randomUUID();
    await p.recruitingRoleCampaign.create({
      data: {
        key: `${id}:other`,
        spaceId: id,
        userId: id,
        mcpServerId: serverId,
        link: "test",
        campaignId: otherCampaign,
        state: { leads: { ada: { leadId: "other-ada", email: "ada@example.test" } } },
      },
    });
    const activate: ConnectorTool = {
      name: "native_instantly_activate_campaign",
      description: "Sends the campaign's first email.",
      inputSchema: { type: "object", properties: { campaign_id: { type: "string" } } },
      route: {
        connectorId: "mcp",
        toolName: "native_instantly_activate_campaign",
        resourceId: serverId,
      },
    };
    const campaignId = randomUUID();
    const leads = [
      { id: randomUUID(), email: "ada@example.test", first_name: "Ada" },
      { id: randomUUID(), email: "bo@example.test", first_name: "Bo" },
    ];
    const read = (data: unknown): ConnectorEvent[] => [
      { type: "result", data: { structuredContent: { result: data } } },
    ];
    const { set, connector } = harness(
      (connectorCall) =>
        connectorCall.tool === "native_instantly_get_campaign"
          ? read(
              connectorCall.args.campaign_id === otherCampaign
                ? { id: otherCampaign, name: "Data Engineer Seattle [role r2]", status: 1 }
                : {
                    id: campaignId,
                    name: "Backend role",
                    status: 0,
                    email_list: ["sender@send.example.test"],
                    sequences: [{ steps: [{ variants: [{ subject: "Hi", body: "<p>Hello</p>" }] }] }],
                  },
            )
          : read({ items: leads }),
      activate,
    );
    const current = await run();
    const shown = await set.tools[0]!.execute(
      "call",
      { campaign_id: campaignId },
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    expect(shown.terminate).toBe(true);
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    expect(effect.request).toMatchObject({ resend: true });
    expect(effect.result).toMatchObject({ instantlyActivationRepeats: ["ada@example.test"] });
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    const [block] = card.blocks as { text: string; detail: string }[];
    expect(block!.text).toBe("Confirm sending the first email");
    expect(block!.detail).toContain("Already gets a first email from: Data Engineer Seattle");
    expect(block!.detail).not.toContain("[role");
    // Confirming that card covers Ada; someone emailed by another role after it was shown is not.
    const recheck = () =>
      activationCardChanged(
        {
          prisma: p,
          connector,
          context: { operationId: "op", traceId: "t", spaceId: id, userId: id, signal: new AbortController().signal } as never,
          route: activate.route,
          args: effect.request as Record<string, unknown>,
          threadId: scope.threadId,
          roleId: null,
          executionId: "recheck",
        },
        effect.result,
      );
    await expect(recheck()).resolves.toBeUndefined();
    await p.recruitingRoleCampaign.update({
      where: { key: `${id}:other` },
      data: {
        state: {
          leads: {
            ada: { leadId: "other-ada", email: "ada@example.test" },
            bo: { leadId: "other-bo", email: "bo@example.test" },
          },
        },
      },
    });
    await expect(recheck()).resolves.toBe(
      "Nothing was sent: bo@example.test got a first email from another send after this card was shown.",
    );
    await p.recruitingRoleCampaign.deleteMany({ where: { spaceId: id } });
    await p.mcpServer.deleteMany({ where: { id: serverId } });
  });
  it.each([
    "recovered",
    "edited",
    "stopped",
    "expired",
    "unknown",
    "opt-out",
    "wrong-route",
    "active",
    "sender-change",
  ])("resumes the original approval across a long outage (%s)", async (scenario) => {
    const recipient = `ada-${scenario}@example.test`;
    let unavailableReads = 0;
    let campaignStatus = 0;
    let sender = "sender@send.example.test";
    const activate: ConnectorTool = {
      name: "native_instantly_activate_campaign",
      description: "Sends the campaign's first email.",
      inputSchema: { type: "object", properties: { campaign_id: { type: "string" } } },
      route: {
        connectorId: "mcp",
        toolName: "native_instantly_activate_campaign",
        resourceId: "s",
      },
    };
    const campaignId = randomUUID();
    let subject = "Backend role at Acme";
    const read = (data: unknown): ConnectorEvent[] => [
      { type: "result", data: { structuredContent: { result: data } } },
    ];
    const { set, execute, services, definitions } = harness(
      (connectorCall) =>
        connectorCall.tool === "native_instantly_get_campaign"
          ? unavailableReads-- > 0
            ? [{ type: "error", message: "Could not connect" }]
            : read({
                id: campaignId,
                name: "Backend role",
                status: campaignStatus,
                email_list: [sender],
                sequences: [{ steps: [{ variants: [{ subject, body: "<p>Hello Ada</p>" }] }] }],
              })
          : connectorCall.tool === "native_instantly_list_leads"
            ? read({ items: [{ id: randomUUID(), email: recipient, first_name: "Ada" }] })
            : scenario === "unknown"
              ? [{ type: "error", message: "Acknowledgement lost", outcome: "uncertain" }]
              : read({ emailed: [recipient], notEmailedYet: [], unconfirmed: [] }),
      activate,
    );
    const current = await run();
    const shown = await set.tools[0]!.execute(
      "call",
      { campaign_id: campaignId },
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    expect(shown.terminate).toBe(true);
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    expect(effect.result).toMatchObject({ instantlyActivationCard: expect.any(String) });
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    const [block] = card.blocks as { text: string; detail: string }[];
    expect(block!.text).toBe("Confirm sending the first email");
    expect(block!.detail).toContain(recipient);
    expect(block!.detail).toContain("Subject: Backend role at Acme");
    // The email changes after the card: the confirmed send no longer shows what would go out.
    unavailableReads = 2;
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "approved" } });
    const dispatch = (binding?: ApprovalDispatchBinding) =>
      (definitions[0] as SendToolDefinition).dispatch(
        effect.request as never,
        { ...call(services, current.id), approvalVerification: binding },
        effect.id,
      );
    await expect(dispatch()).resolves.toMatchObject({
      status: "queued",
      result: { dispatched: false, effectId: effect.id },
    });
    const notices = () =>
      p.message.findMany({
        where: {
          threadId: scope.threadId,
          clientNonce: { startsWith: "approved_send_verification:" + effect.id },
        },
        orderBy: { seq: "asc" },
      });
    expect((await notices())[0]).toMatchObject({ replyToMessageId: card.id });
    const resumed = (operationId: string, binding: ApprovalDispatchBinding) =>
      runApprovedCall(
        {
          prisma: p,
          config: { toolSet: set },
          scope,
          services,
          signal: new AbortController().signal,
          approvalVerification: binding,
        },
        operationId,
        null,
        effect.id,
      );
    const jobs = { enqueue: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
    const sig = new AbortController().signal;
    const recover = (at: number) =>
      verifyDeferredApproval(
        { prisma: p, jobs },
        scope,
        effect.id,
        sig,
        resumed,
        new Date(Date.now() + at),
      );
    await reconcileApprovalVerifications(p, jobs, new Date(Date.now() + 5_000), 100);
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "session.drive",
        payload: { sessionId: scope.sessionId, approvalEffectId: effect.id },
      }),
    );
    await recover(125_000);
    expect(execute.mock.calls.filter(([c]) => c.tool === activate.name)).toHaveLength(0);
    if (scenario === "edited") subject = "A different offer";
    if (scenario === "stopped") {
      await p.run.update({
        where: { id: current.id },
        data: { status: "completed", completedAt: new Date() },
      });
      expect((await conversationWork(p, scope.threadId)).approvalVerificationActive).toBe(true);
      await stopThreadRuns(
        {
          prisma: p,
          sandbox: {} as never,
          events: { notify: vi.fn(), wakeSessions: vi.fn() } as never,
        },
        scope,
        scope,
      );
      expect((await conversationWork(p, scope.threadId)).approvalVerificationActive).toBeFalsy();
    }
    if (scenario === "opt-out")
      await recordContactStop(p, { ...scope, runId: current.id }, recipient, null);
    if (scenario === "active") campaignStatus = 1;
    if (scenario === "sender-change") sender = "other@send.example.test";
    if (scenario === "wrong-route") activate.route!.resourceRevision = 22;
    const time = scenario === "expired" ? 31 * 60_000 : 140_000;
    await Promise.all([recover(time), recover(time)]);
    await recover(time + 120_000);
    const wrote = scenario === "recovered" || scenario === "unknown";
    expect(execute.mock.calls.filter(([c]) => c.tool === activate.name)).toHaveLength(
      wrote ? 1 : 0,
    );
    expect((await p.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).status).toBe(
      scenario === "recovered"
        ? "completed"
        : scenario === "unknown"
          ? "uncertain"
          : scenario === "stopped"
            ? "cancelled"
            : "failed",
    );
    const messages = await notices();
    expect(messages).toHaveLength(2);
    expect(messages[1]?.replyToMessageId).toBe(messages[0]?.id);
    if (scenario === "recovered") expect(JSON.stringify(messages[1]?.blocks)).toContain(recipient);
    if (scenario === "unknown") {
      await services.effects.complete(effect.id, "succeeded", {
        structuredContent: { result: { emailed: [recipient] } },
      });
      await reconcileApprovalVerifications(p, jobs, new Date(Date.now() + 300_000), 100);
      await recover(300_000);
      const updated = await notices();
      expect(updated).toHaveLength(3);
      expect(JSON.stringify(updated[2]?.blocks)).toContain(recipient);
      expect(execute.mock.calls.filter(([c]) => c.tool === activate.name)).toHaveLength(1);
    }
  });
  it("holds a send approved for a time the recruiter named, then sends exactly it", async () => {
    // Stage 12-19 operation-requests-set: "send Leo his first email tomorrow at 10am" had no way
    // to happen; the card now shows the time and the approved send waits for it.
    const recipient = "leo-timed@example.test";
    const campaignId = randomUUID();
    const activate: ConnectorTool = {
      name: "native_instantly_activate_campaign",
      description: "Sends the campaign's first email.",
      inputSchema: { type: "object", properties: { campaign_id: { type: "string" } } },
      route: { connectorId: "mcp", toolName: "native_instantly_activate_campaign", resourceId: "s" },
    };
    const read = (data: unknown): ConnectorEvent[] => [
      { type: "result", data: { structuredContent: { result: data } } },
    ];
    const { set, execute, services, definitions } = harness(
      (connectorCall) =>
        connectorCall.tool === "native_instantly_get_campaign"
          ? read({
              id: campaignId,
              name: "Backend role",
              status: 0,
              email_list: ["sender@send.example.test"],
              sequences: [{ steps: [{ variants: [{ subject: "Backend role", body: "<p>Hi Leo</p>" }] }] }],
            })
          : connectorCall.tool === "native_instantly_list_leads"
            ? read({ items: [{ id: randomUUID(), email: recipient, first_name: "Leo" }] })
            : read({ emailed: [recipient], notEmailedYet: [], unconfirmed: [] }),
      activate,
    );
    const sendAt = new Date(Date.now() + 2 * 3_600_000);
    const at = sendAt.toISOString().replace("Z", "+00:00");
    const current = await run();
    await set.tools[0]!.execute(
      "call",
      { campaign_id: campaignId, recipients: [recipient], send_at: at },
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    expect((card.blocks as { detail: string }[])[0]!.detail).toContain(at.slice(0, 16).replace("T", " "));
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "approved" } });
    await expect(
      (definitions[0] as SendToolDefinition).dispatch(effect.request as never, call(services, current.id), effect.id),
    ).resolves.toMatchObject({ status: "queued", result: { dispatched: false, scheduledFor: sendAt.toISOString() } });
    const jobs = { enqueue: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
    const recover = (now: Date) =>
      verifyDeferredApproval(
        { prisma: p, jobs },
        scope,
        effect.id,
        new AbortController().signal,
        (operationId, binding) =>
          runApprovedCall(
            {
              prisma: p,
              config: { toolSet: set },
              scope,
              services,
              signal: new AbortController().signal,
              approvalVerification: binding,
            },
            operationId,
            null,
            effect.id,
          ),
        now,
      );
    await recover(new Date(sendAt.getTime() - 60_000));
    expect(execute.mock.calls.filter(([c]) => c.tool === activate.name)).toHaveLength(0);
    await recover(new Date(sendAt.getTime() + 1_000));
    expect(execute.mock.calls.filter(([c]) => c.tool === activate.name)).toHaveLength(1);
    expect((await p.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).status).toBe("completed");
  });
  it("a Gmail reply's card preserves its approved thread and rechecks an opt-out before dispatch", async () => {
    const gmail: ConnectorTool = {
      name: "mcp__gmail__send_message",
      description: "Sends one email.",
      inputSchema: { type: "object", properties: { to: { type: "array" } } },
      route: { connectorId: "mcp", toolName: "send_message", resourceId: "g" },
    };
    const headers = {
      subject: "Re: Backend role",
      inReplyTo: "<m1@mail.test>",
      references: ["<m1@mail.test>"],
    };
    const { set, execute, services } = harness(
      (connectorCall) =>
        connectorCall.tool === "native_gmail_reply_headers"
          ? [{ type: "result", data: headers }]
          : [{ type: "result", data: { sent: true } }],
      gmail,
    );
    const current = await run();
    const draft = {
      to: ["gmail-stop@example.test"],
      body: "Tuesday works.",
      replyThreadId: "18c2f0a1b2",
    };
    await set.tools[0]!.execute(
      "call",
      draft,
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    const effect = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    const approved = { ...draft, subject: headers.subject };
    expect(effect.request).toEqual(approved);
    expect(effect.result).toEqual({
      gmailReplyHeaders: { replyThreadId: "18c2f0a1b2", headers },
    });
    const card = await p.message.findFirstOrThrow({
      where: { threadId: scope.threadId, runId: current.id, role: "bot" },
    });
    expect(JSON.stringify(card.blocks)).toContain("Re: Backend role");
    const receipt = await recordContactStop(p, { ...scope, runId: current.id }, "gmail-stop@example.test", null);
    expect(receipt.cancelledApprovalIds).toEqual([effect.id]);
    expect(await p.message.findUnique({ where: { id: card.id } })).toMatchObject({
      blocks: expect.arrayContaining([expect.objectContaining({ approvalEffectId: effect.id, status: "expired" })]),
    });
    expect(await answerRunInput(p, {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      runId: current.id,
      messageId: card.id,
      answeredByUserId: scope.userId,
      answer: "allow",
    })).toBe(false);
    await expect(
      dispatchApproved(
        set,
        {
          id: effect.id,
          kind: effect.kind,
          request: approved,
        },
        call(services, current.id),
      ),
    ).rejects.toThrow(/cancelled/);
    expect(execute.mock.calls.map(([command]) => command.tool)).not.toContain(gmail.name);
  });
  async function activateRole() {
    const selectedRole = randomUUID();
    await p.$transaction(async (tx) => {
      await tx.recruitingRole.create({ data: { id: selectedRole, spaceId: id, userId: id, title: "Portfolio role", currentRevisionId: selectedRole, revision: 1, sourceThreadId: scope.threadId } });
      await tx.recruitingRoleRevision.create({ data: { id: selectedRole, roleId: selectedRole, revision: 1, sourceRefs: [], criteria: [], preferences: [], definitionQuestions: [] } });
      await tx.thread.update({ where: { id: scope.threadId }, data: { activeRecruitingRoleId: selectedRole } });
    });
    return selectedRole;
  }

  it.each([true, false])("checks portfolio withdrawal at Gmail card creation and dispatch, separate filing: %s", async (filed) => {
    const gmail: ConnectorTool = {
      name:"mcp__gmail__send_message", description:"Send",inputSchema:{type:"object"},
      route:{connectorId:"mcp",toolName:"send_message",resourceId:"g"},
    };
    const { execute, services }=harness(()=>[{type:"result",data:{sent:true}}],gmail);
    const current=await run();
    const selectedRole = await activateRole();
    const effect=await p.externalEffect.create({data:{
      runId:current.id,spaceId:id,kind:gmail.name,status:"approved",idempotencyKey:randomUUID(),
      request:{},result:{gmailSend:true},
    }});
    const url="https://work.example.test/original";
    const draft={to:["client@example.test"],subject:"Submission",body:"The portfolio is "+url};
    const material={candidateKey:"sourced:one",receivedAt:new Date().toISOString(),inboxId:randomUUID(),
      sourceId:"sender",providerMessageId:"message",subject:"Work",currentResume:false};
    if (filed) await p.recruitingInboxMessage.create({ data: {
      id: material.inboxId, userId: id, spaceId: id, roleId: selectedRole,
      originKey: selectedRole, dedupeKey: material.inboxId, threadKey: "original-thread",
      sourceId: material.sourceId, sourceKind: "observed", observedAt: new Date(),
      direction: "received", searchText: "Work", email: { providerMessageId: material.providerMessageId },
    } });
    for (const result of [
      ...(filed ? [{...material,category:"portfolio",source:{kind:"url",url}}] : []),
      {...material,category:"sharing_permission",source:{kind:"text",text:"Do not send my portfolio ("+url+") to this client."},
        sharing:{decision:"withdraw",target:{category:"portfolio"},recipients:["client@example.test"]}},
    ]) await p.externalEffect.create({data:{runId:current.id,spaceId:id,kind:"recruiting_mail_material",
      status:"completed",idempotencyKey:randomUUID(),request:{ownerEmail:"candidate@example.test"},result}});
    const send=createConnectorSend({prisma:p,connector:{describe:()=>({}) as never,discoverTools:async()=>[],execute},
      effects:createEffectLedger(p),context:async()=>({operationId:"op",traceId:"trace",...scope,runId:current.id,signal:new AbortController().signal})});
    const original=call(services,current.id);
    const scoped = {...original,scope:{...original.scope,roleId:selectedRole}};
    const batch = gmailBatchDefinition({
      prisma: p, context: async () => ({ ...scope, runId: current.id, signal: scoped.signal }),
      connector: { async *execute() { yield { type: "result", data: { mailbox: "recruiter@example.test" } }; } },
    } as never, gmail, "gmail_send", vi.fn(), vi.fn());
    await expect(batch.prepareSend({ emails: [draft] }, scoped)).rejects.toThrow("save_contact");
    await expect(batch.prepareSend({ emails: [{ ...draft, recipientKind: "candidate" }] }, scoped)).rejects.toThrow("save_contact");
    await expect(batch.prepareSend({ emails: [{ ...draft, recipientKind: "other" }] }, scoped)).rejects.toThrow("withdrew permission");
    await expect(batch.prepareSend({ emails: [{ ...draft, recipientKind: "other" }] }, scoped)).rejects.toThrow("withdrew permission");
    await expect(send(scoped,{tool:gmail,args:draft},effect.id)).rejects.toThrow("withdrew permission");
    const receipts = await p.message.findMany({ where: { threadId: scope.threadId, runId: current.id, clientNonce: { startsWith: "material-sharing-review:" } }, orderBy: { seq: "asc" } });
    expect(receipts).toHaveLength(2);
    const links = filed ? [expect.objectContaining({ kind: "text", text: expect.stringContaining("original-thread") })] : [];
    expect(receipts.map((row) => row.blocks)).toEqual([
      [expect.objectContaining({ kind: "view", title: "Sharing blocked before send approval", rows: [{ recipient: draft.to[0], reason: expect.stringContaining("withdrew permission") }] }), ...links],
      [expect.objectContaining({ kind: "view", title: "Sharing blocked before delivery" }), ...links],
    ]);
    expect(JSON.stringify(receipts.map((row) => row.blocks))).not.toContain(url);
    const candidate = await p.recruitingCandidate.create({ data: {
      roleId: selectedRole, candidateKey: "contact:person@example.test", contactEmail: "person@example.test",
    } });
    const prepared = await batch.prepareSend({ emails: [{
      to: [candidate.contactEmail], subject: "Opening", body: "Are you interested?",
      candidateKey: candidate.candidateKey, recipientKind: "candidate",
    }] }, scoped);
    expect(prepared).toMatchObject({ request: { candidateBindings: {
      "person@example.test": { candidateKey: candidate.candidateKey, roleId: selectedRole },
    } } });
    expect(execute).not.toHaveBeenCalled();
    await p.thread.update({ where: { id: scope.threadId }, data: { activeRecruitingRoleId: null } });
    await p.recruitingRole.delete({ where: { id: selectedRole } });
  });
  it("a write its domain service already took is sent once, under that effect", async () => {
    const { execute, services } = harness(() => [{ type: "result", data: { imported: 1 } }]);
    const current = await run();
    const effect = await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: current.id,
        kind: "crm_import_candidate",
        idempotencyKey: `${id}:${randomUUID()}`,
        status: "executing",
        request: REQUEST,
      },
    });
    const send = createConnectorSend({
      prisma: p,
      connector: { describe: () => ({}) as never, discoverTools: async () => [], execute },
      effects: createEffectLedger(p),
      context: async () => ({
        operationId: "op",
        traceId: "trace",
        spaceId: id,
        userId: id,
        signal: new AbortController().signal,
      }),
    });
    const target = { tool: { name: "crm_import_candidate" }, args: REQUEST };
    const first = await send(call(services, current.id), target, effect.id, {}, { begun: true });
    const again = await send(call(services, current.id), target, effect.id, {}, { begun: true });
    expect(first).toEqual({ status: "sent", result: { imported: 1 } });
    expect(again).toEqual({ status: "sent", result: { imported: 1 } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  const gmail: ConnectorTool = {
    name: "mcp__gmail__send_message",
    description: "Send one email from the recruiter's Gmail.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "body"],
    },
    readOnly: false,
    route: { connectorId: "mcp", toolName: "send_message", resourceId: "gmail-server" },
  };
  const gmailSent = (call: ConnectorCall): ConnectorEvent[] =>
    call.tool === "native_gmail_sender"
      ? [{ type: "result", data: { mailbox: "recruiter@example.test" } }]
      : [
          {
            type: "result",
            data: {
              structuredContent: {
                sent: true,
                to: (call.args.to as string[])[0],
                messageId: `m-${(call.args.to as string[])[0]}`,
              },
            },
          },
        ];
  const email = (to: string) => ({ to: [to], subject: "Backend role", body: `Hello ${to}` });

  it.each([1, 10])(
    "opens one Gmail approval with all %i literal drafts before any send",
    async (count) => {
      const { set, execute } = harness(
        gmailSent,
        gmail,
        new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]),
      );
      const current = await run();
      const drafts = Array.from({ length: count }, (_, i) => ({
        to: [`recipient-${i}@example.test`],
        subject: `Subject ${i}`,
        body: `Hello recipient ${i},\n\nThis is draft ${i}.\n\nRecruiter`,
      }));
      const result = await set.tools[0]!.execute(
        "review",
        { emails: drafts },
        () => undefined,
        scope,
        invocation(current.id),
        context,
      );
      expect(result.details).toMatchObject({ approval: "paused" });
      const cards = await p.message.findMany({ where: { runId: current.id, role: "bot" } });
      expect(cards).toHaveLength(1);
      const effects = await p.externalEffect.findMany({ where: { runId: current.id } });
      expect(effects).toHaveLength(1);
      expect(effects[0]!.request).toMatchObject({ emails: drafts });
      const [card] = MessageBlock.array().parse(cards[0]!.blocks);
      if (card?.kind !== "ask") throw new Error("Expected an approval card");
      expect(card).toMatchObject({ status: "pending", approvalEffectId: effects[0]!.id });
      // The card quotes the first few emails exactly as they will be sent.
      expect(card.reviewedEmails).toEqual(
        drafts.map(({ to, subject, body }, index) =>
          index < REVIEWED_EMAIL_BODIES ? { to, subject, body } : { to, subject },
        ),
      );
      for (const draft of drafts)
        expect(card.detail).toContain(
          `To: ${draft.to[0]}\nSubject: ${draft.subject}\n\n${draft.body}`,
        );
      expect(execute.mock.calls.map(([call]) => call.tool)).toEqual(["native_gmail_sender"]);
    },
  );

  it("advances two independent recipient approvals after a decision and sends only the approved email", async () => {
    const { set, services, execute } = harness(gmailSent, gmail, new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]));
    const current = await run();
    const recipients = ["first", "second"].map(label => label + "-" + randomUUID() + "@example.test");
    const calls = recipients.map(() => invocation(current.id));
    const prepare = (i: number) => set.tools[0]!.execute("call-" + i, { emails: [email(recipients[i]!)] },
      () => undefined, scope, calls[i]!, context);
    const results = await Promise.all([prepare(0), prepare(1)]);
    const nextIndex = results.findIndex((result) => !result.terminate);
    expect(nextIndex).toBeGreaterThanOrEqual(0);
    expect(results[1 - nextIndex]?.details).toMatchObject({ approval: "paused" });
    const queued = { status: "queued_for_individual_approval", sent: false };
    expect(results[nextIndex]?.details).toMatchObject(queued);
    expect((await prepare(nextIndex)).details).toMatchObject(queued);
    const cards = () => p.message.findMany({ where: { runId: current.id, role: "bot" }, orderBy: { seq: "asc" } });
    const before = await cards();
    expect(before).toHaveLength(1);
    const press = (messageId: string, answer: string) => answerRunInput(p, {
      spaceId: scope.spaceId, threadId: scope.threadId, runId: current.id, answeredByUserId: scope.userId, messageId, answer,
    });
    expect(await press(before[0]!.id, "deny")).toBe(true);
    const after = await cards();
    expect(after).toHaveLength(2);
    expect(JSON.stringify(after[1]!.blocks)).toContain(recipients[nextIndex]!);
    expect(JSON.stringify(after[1]!.blocks)).not.toContain(recipients[1 - nextIndex]!);
    expect(await press(before[0]!.id, "allow")).toBe(false);
    expect(await press(after[1]!.id, "allow")).toBe(true);
    const second = await p.externalEffect.findUniqueOrThrow({ where: { idempotencyKey: effectKey(calls[nextIndex]!.invocationId) } });
    expect(second.result).toMatchObject({ gmailSend: true });
    expect(second.status).toBe("approved");
    expect(execute.mock.calls.every(([call]) => call.tool === "native_gmail_sender")).toBe(true);
    execute.mockClear();
    const approved = { id: second.id, kind: second.kind, request: second.request as never };
    await dispatchApproved(set, approved, call(services, current.id));
    await dispatchApproved(set, approved, call(services, current.id));
    expect(execute.mock.calls.map(([sent]) => sent.args.to)).toEqual([[recipients[nextIndex]]]);
  });

  it("a Gmail list shows one card for every person, then sends once to each", async () => {
    const { set, execute, services } = harness(
      gmailSent,
      gmail,
      new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]),
    );
    const [ada, bo] = [`ada-${randomUUID()}@example.test`, `bo-${randomUUID()}@example.test`];
    const current = await run();
    const pressed = invocation(current.id);
    const args = { emails: [email(ada), email(bo)] };
    const shown = await set.tools[0]!.execute(
      "call",
      args,
      () => undefined,
      scope,
      pressed,
      context,
    );
    expect(shown.details).toMatchObject({ approval: "paused" });
    const cards = await p.message.findMany({ where: { runId: current.id, role: "bot" } });
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0]!.blocks)).toContain(ada);
    expect(JSON.stringify(cards[0]!.blocks)).toContain(bo);
    expect(JSON.stringify(cards[0]!.blocks)).toContain("From: recruiter@example.test");
    expect(execute.mock.calls.map(([c]) => c.tool)).toEqual(["native_gmail_sender"]);
    execute.mockClear();
    const batch = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    await p.externalEffect.update({ where: { id: batch.id }, data: { status: "approved" } });
    const approved = { id: batch.id, kind: batch.kind, request: batch.request as never };
    const first = await dispatchApproved(set, approved, call(services, current.id));
    await dispatchApproved(set, approved, call(services, current.id));
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.map(([sent]) => sent.args.to)).toEqual([[ada], [bo]]);
    expect(first.details).toMatchObject({
      emails: [
        { to: ada, status: "sent" },
        { to: bo, status: "sent" },
      ],
    });
    // Each person has an effect of their own under the Gmail tool's kind, which the own-mailbox
    // records (duplicate check, Sent-folder settling, daily limit) read.
    const people = await p.externalEffect.findMany({
      where: { spaceId: id, kind: gmail.name, id: { not: batch.id }, runId: current.id },
      orderBy: { createdAt: "asc" },
    });
    expect(people.map((row) => [row.status, (row.request as { to: string[] }).to])).toEqual([
      ["completed", [ada]],
      ["completed", [bo]],
    ]);
    expect(people.map((row) => row.idempotencyKey)).toEqual(
      execute.mock.calls.map(([sent]) => sent.executionId),
    );
  });

  // Maintainer 12-10: a follow-up to several people already emailed (who answered or not) is one
  // card, each message in that person's own thread, each sent once.
  it("an outreach-mailbox list continues each person's thread on one card, then sends once to each", async () => {
    const mailbox = "sender@example.test";
    const [ethan, mia] = [`ethan-${randomUUID()}@example.test`, `mia-${randomUUID()}@example.test`];
    const emails: Record<string, Record<string, unknown>> = {
      "0193a5f0-0000-7000-8000-00000000000e": {
        id: "0193a5f0-0000-7000-8000-00000000000e", thread_id: "t-ethan", subject: "Re: Data role",
        eaccount: mailbox, ue_type: 2, from_address_email: ethan, to_address_email_list: mailbox,
        replySenderCheck: { ready: true },
      },
      "0193a5f0-0000-7000-8000-00000000000a": {
        id: "0193a5f0-0000-7000-8000-00000000000a", thread_id: "t-mia", subject: "Data role",
        eaccount: mailbox, ue_type: 1, from_address_email: mailbox, to_address_email_list: mia,
        replySenderCheck: { ready: true },
      },
    };
    const reply: ConnectorTool = {
      name: "instantly__mail__reply_to_email",
      description: "Sends a message in one person's thread.",
      inputSchema: { type: "object", properties: { reply_to_uuid: { type: "string" }, body: { type: "object" }, open_questions: { type: "array" } } },
      readOnly: false,
      route: { connectorId: "mcp", toolName: "native_instantly_reply_to_email", resourceId: "mail" },
    };
    const { set, execute, services } = harness(
      (connectorCall) =>
        connectorCall.tool === "native_instantly_get_email"
          ? [{ type: "result", data: { structuredContent: { result: emails[String(connectorCall.args.id)] } } }]
          : [{ type: "result", data: { id: randomUUID(), sent: true } }],
      reply,
      new Map(),
      true,
    );
    const current = await run();
    const pressed = invocation(current.id);
    const message = (id: string) => ({ reply_to_uuid: id, body: { text: "Add me on WeChat: sam-hunts-data" }, open_questions: [] });
    const shown = await set.tools[0]!.execute(
      "call",
      { messages: Object.keys(emails).map(message) },
      () => undefined,
      scope,
      pressed,
      context,
    );
    expect(shown.details).toMatchObject({ approval: "paused" });
    const cards = await p.message.findMany({ where: { runId: current.id, role: "bot" } });
    expect(cards).toHaveLength(1);
    for (const person of [ethan, mia]) expect(JSON.stringify(cards[0]!.blocks)).toContain(person);
    execute.mockClear();
    const batch = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    await p.externalEffect.update({ where: { id: batch.id }, data: { status: "approved" } });
    const approved = { id: batch.id, kind: batch.kind, request: batch.request as never };
    const first = await dispatchApproved(set, approved, call(services, current.id));
    await dispatchApproved(set, approved, call(services, current.id));
    const sends = execute.mock.calls.filter(([c]) => c.tool === reply.name);
    expect(sends.map(([c]) => c.args.reply_to_uuid)).toEqual(Object.keys(emails));
    expect(first.details).toMatchObject({
      messages: [
        { to: ethan, status: "sent" },
        { to: mia, status: "sent" },
      ],
    });
    const people = await p.externalEffect.findMany({
      where: { spaceId: id, kind: reply.name, id: { not: batch.id }, runId: current.id },
    });
    expect(people.map((row) => row.status)).toEqual(["completed", "completed"]);
  });

  it("sends a file from this conversation as an expiring link at the end of the reply the card shows", async () => {
    const mailbox = "sender@example.test";
    const candidate = `nora-${randomUUID()}@example.test`;
    const emailId = "0193a5f0-0000-7000-8000-0000000000f1";
    const email = {
      id: emailId, thread_id: "t-nora", subject: "Re: Data role", eaccount: mailbox, ue_type: 2,
      from_address_email: candidate, to_address_email_list: mailbox, replySenderCheck: { ready: true },
    };
    const reply: ConnectorTool = {
      name: "instantly__mail__reply_to_email",
      description: "Sends a message in one person's thread.",
      inputSchema: { type: "object", properties: { reply_to_uuid: { type: "string" }, body: { type: "object" }, open_questions: { type: "array" }, attachmentArtifactId: { type: "string" } } },
      readOnly: false,
      route: { connectorId: "mcp", toolName: "native_instantly_reply_to_email", resourceId: "mail" },
    };
    const current = await run();
    const bytes = Buffer.from("%PDF-1.4 the role description");
    const file = await p.artifact.create({
      data: {
        spaceId: id, userId: id, runId: current.id, name: "Data role.pdf", mimeType: "application/pdf",
        size: bytes.byteLength, hash: createHash("sha256").update(bytes).digest("hex"),
        storageKey: `${id}/jd`,
      },
    });
    const key = fileLinkKey("test-deployment-key");
    const { set, execute, services } = harness(
      (connectorCall) =>
        connectorCall.tool === "native_instantly_get_email"
          ? [{ type: "result", data: { structuredContent: { result: email } } }]
          : [{ type: "result", data: { id: randomUUID(), sent: true } }],
      reply,
      new Map(),
      true,
      {
        artifacts: { get: async () => new Uint8Array(bytes) } as never,
        fileLinks: { key, origin: "https://app.example.test" },
      },
    );
    const pressed = invocation(current.id);
    const shown = await set.tools[0]!.execute(
      "call",
      { messages: [{ reply_to_uuid: emailId, body: { text: "Here is the role.", html: "<p>Here is the role.</p>" }, open_questions: [], attachmentArtifactId: file.id }] },
      () => undefined,
      scope,
      pressed,
      context,
    );
    expect(shown.details).toMatchObject({ approval: "paused" });
    const effect = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    const body = (effect.result as { mailReplyApproval: { body: string } }).mailReplyApproval.body;
    const [, url] = body.match(/^Data role\.pdf: (\S+)$/m) ?? [];
    expect(body.startsWith("Here is the role.\n\nData role.pdf: https://app.example.test/api/files/")).toBe(true);
    expect(openFileLink(new URL(url!).pathname.split("/").pop()!, key)).toEqual({
      artifactId: file.id, spaceId: id, hash: file.hash,
    });
    expect(effect.result).toMatchObject({ fileLink: { artifactId: file.id, name: "Data role.pdf", hash: file.hash } });
    execute.mockClear();
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "approved" } });
    await dispatchApproved(set, { id: effect.id, kind: effect.kind, request: effect.request as never }, call(services, current.id));
    const sent = execute.mock.calls.filter(([c]) => c.tool === reply.name).map(([c]) => c.args);
    expect(sent).toEqual([{ reply_to_uuid: emailId, body: { text: body } }]);

    // A file from another conversation is not this reply's to send.
    const other = await p.artifact.create({
      data: { ...file, id: undefined, runId: null, storageKey: `${id}/other` } as never,
    });
    await expect(
      set.tools[0]!.execute(
        "call",
        { messages: [{ reply_to_uuid: emailId, body: { text: "Here." }, open_questions: [], attachmentArtifactId: other.id }] },
        () => undefined,
        scope,
        invocation(current.id),
        context,
      ),
    ).rejects.toThrow("Resource not found");
  });

  it("keeps each person's Gmail thread snapshot with their approved body across a resumed batch", async () => {
    const first = "snapshot-a@example.test";
    const second = "snapshot-b@example.test";
    const thread = "abcdef01";
    const headers = (to: string) => ({
      mailbox: "recruiter@example.test",
      subject: "Re: Backend role",
      inReplyTo: `<${to}>`,
      references: [`<${to}>`],
      threadFingerprint: to === first ? "a".repeat(64) : "b".repeat(64),
    });
    const endpoints = new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]);
    const { set } = harness(
      (call) => {
        expect(call.tool).toBe("native_gmail_reply_headers");
        return [{ type: "result", data: headers((call.args.to as string[])[0]!) }];
      },
      gmail,
      endpoints,
    );
    const current = await run();
    const args = { emails: [first, second].map((to) => ({ ...email(to), replyThreadId: thread })) };
    await set.tools[0]!.execute(
      "call",
      args,
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    const card = await p.message.findFirstOrThrow({ where: { runId: current.id, role: "bot" } });
    const batch = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    const expected = {
      mailbox: "recruiter@example.test",
      emails: args.emails.map((entry) => ({ ...entry, subject: "Re: Backend role" })),
      notSent: [],
      replyHeaders: { [first]: headers(first), [second]: headers(second) },
    };
    expect(batch.request).toEqual(expected);
    for (const recipient of [first, second])
      expect(JSON.stringify(card.blocks)).toContain(`In reply to: <${recipient}>`);
    await answerRunInput(p, {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      runId: current.id,
      messageId: card.id,
      answeredByUserId: scope.userId,
      answer: "allow",
    });
    const resumed = harness(gmailSent, gmail, endpoints);
    resumed.execute.mockImplementation(async function* (command) {
      const to = (command.args.to as string[])[0]!;
      const child = await p.externalEffect.findUniqueOrThrow({
        where: { idempotencyKey: command.executionId },
      });
      expect(child.request).toEqual({
        ...email(to),
        replyThreadId: thread,
        subject: "Re: Backend role",
      });
      expect(child.result).toEqual({
        gmailReplyHeaders: { replyThreadId: thread, headers: headers(to) },
      });
      yield* gmailSent(command);
    });
    await dispatchApproved(
      resumed.set,
      { id: batch.id, kind: batch.kind, request: expected },
      call(resumed.services, current.id),
    );
    expect(resumed.execute).toHaveBeenCalledTimes(2);
  });

  it("rechecks the approved Gmail candidate after removal even on a first private address", async () => {
    const { set, execute, services } = harness(gmailSent, gmail, new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]));
    const roleId = await activateRole();
    const target = { ...scope, roleId };
    // A CRM member can disappear from the role directory after the card was approved.
    const owner = { spaceId: id, userId: id };
    const server = await p.mcpServer.create({ data: {
      ...owner, name: "CRM", slug: "crm", transport: "streamable_http", endpoint: "https://crm.example.test/mcp",
    } });
    await p.botMcpServer.create({ data: { ...owner, botId: scope.botId, serverId: server.id, allowAllTools: true } });
    const crm = { mcpServerId: server.id, organizationId: randomUUID(), crmRoleId: randomUUID() };
    const labels = { clientLabel: "Client", roleLabel: "Engineer" };
    const syncedAt = new Date();
    const crmRole = await p.recruitingCrmRole.create({ data: { ...owner, ...crm, ...labels, clientId: randomUUID(), syncedAt } });
    await p.recruitingCrmWorkspaceAttachment.create({ data: {
      roleId, ...owner, ...crm, serverRevision: server.revision, observedAt: syncedAt, sourceMaterial: "test",
      target: { ...crm, ...labels, serverRevision: server.revision, crmClientId: crmRole.clientId },
    } });
    const contact = await p.recruitingCrmContact.create({ data: {
      ...owner, ...crm, ...labels, syncedAt, name: "Bo", crmCandidateId: randomUUID(), contactStatus: "active", outreachStatus: "",
    } });
    const membership = { roleId: crmRole.id, contactId: contact.id };
    await p.recruitingCrmRoleContact.create({ data: { ...membership, syncedAt } });
    const crmKey = `crm-contact:${contact.id}`;
    const recipients = ["Ada", "Lin"].map(name => ({
      ...email(`${name.toLowerCase()}-private@example.test`), candidateKey: `profile-${name}`,
    }));
    recipients.push({ ...email("bo-private@example.test"), candidateKey: crmKey });
    await p.recruitingCandidate.createMany({ data: recipients.map(({ candidateKey }) => ({
      roleId, candidateKey, contactName: candidateKey,
    })) });
    async function approve(emails: typeof recipients) {
      const current = await run();
      await set.tools[0]!.execute("call", { emails }, () => undefined, target, invocation(current.id), context);
      const card = await p.message.findFirstOrThrow({ where: { runId: current.id, role: "bot" } });
      const batch = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
      await answerRunInput(p, {
        spaceId: id, threadId: scope.threadId, runId: current.id, messageId: card.id, answeredByUserId: id, answer: "allow",
      });
      const approved = { id: batch.id, kind: batch.kind, request: batch.request as JsonValue };
      const dispatch = () => dispatchApproved(set, approved, { ...call(services, current.id), scope: target });
      return { batch, dispatch };
    }
    const { batch, dispatch } = await approve(recipients);
    expect(batch.request).toMatchObject({ candidateBindings: { "bo-private@example.test": { roleId, candidateKey: crmKey } } });
    await p.recruitingCandidate.updateMany({
      where: { roleId, candidateKey: { in: ["profile-Ada", crmKey] } },
      data: { removedAt: new Date(), revision: { increment: 1 }, consideration: {
        operation: "pass", source: { messageId: randomUUID(), threadId: target.threadId, seq: 2,
          createdAt: new Date().toISOString(), quote: "Remove Ada and Bo", actor: { userId: id, spaceId: id } },
      } },
    });
    await p.recruitingCrmRoleContact.update({ where: { roleId_contactId: membership }, data: { archivedAt: new Date() } });
    execute.mockClear();
    const first = await dispatch();
    const replay = await dispatch();
    expect(replay.details).toEqual(first.details);
    expect(await p.externalEffect.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({
      request: batch.request, status: "completed", result: first.details,
    });
    expect(execute.mock.calls.map(([sent]) => sent.args.to)).toEqual([["lin-private@example.test"]]);
    expect(first.details).toMatchObject({ emails: [
      { to: "ada-private@example.test", status: expect.stringMatching(/^(not_sent|failed)$/), reason: expect.stringMatching(/removed/) },
      { to: "lin-private@example.test", status: "sent" },
      { to: "bo-private@example.test", status: "failed", reason: expect.stringMatching(/verify/) },
    ] });
    // A separate single-recipient approval binds that same private address to Lin.
    const single = await approve([{ ...email("ada-private@example.test"), candidateKey: "profile-Lin" }]);
    execute.mockClear();
    await single.dispatch();
    expect(execute.mock.calls.map(([sent]) => sent.args.to)).toEqual([["ada-private@example.test"]]);
    await p.thread.update({ where: { id: scope.threadId }, data: { activeRecruitingRoleId: null } });
    await p.recruitingRole.delete({ where: { id: roleId } });
  });

  it("a stop after a Gmail batch card preserves the other person's approved send across a repeated press", async () => {
    const { set, execute, services } = harness(
      gmailSent,
      gmail,
      new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]),
    );
    const stopped = `stopped-${randomUUID()}@example.test`;
    const eligible = `eligible-${randomUUID()}@example.test`;
    const current = await run();
    const args = { emails: [email(stopped), email(eligible)] };
    await set.tools[0]!.execute(
      "call",
      args,
      () => undefined,
      scope,
      invocation(current.id),
      context,
    );
    const card = await p.message.findFirstOrThrow({ where: { runId: current.id, role: "bot" } });
    const batch = await p.externalEffect.findFirstOrThrow({ where: { runId: current.id } });
    const request = { ...args, mailbox: "recruiter@example.test", notSent: [] };
    expect(batch.request).toEqual(request);
    expect(batch.result).toMatchObject({ gmailSend: true });
    await recordContactStop(p, { ...scope, runId: current.id }, stopped, null);
    await answerRunInput(p, {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      runId: current.id,
      messageId: card.id,
      answeredByUserId: scope.userId,
      answer: "allow",
    });
    const approved = { id: batch.id, kind: batch.kind, request };
    expect(execute.mock.calls.map(([c]) => c.tool)).toEqual(["native_gmail_sender"]);
    execute.mockClear();
    const first = await dispatchApproved(set, approved, call(services, current.id));
    await dispatchApproved(set, approved, call(services, current.id));
    expect(execute.mock.calls.map(([sent]) => sent.args.to)).toEqual([[eligible]]);
    expect(first.details).toMatchObject({
      emails: [
        { to: stopped, status: expect.stringMatching(/^(not_sent|failed)$/) },
        { to: eligible, status: "sent" },
      ],
    });
  });

  it("keys a first introduction by role while keeping an uncertain send with its originating role", async () => {
    const address = `candidate-${randomUUID()}@example.test`;
    async function roleRun() {
      const role = randomUUID();
      const bot = await p.bot.create({
        data: { spaceId: id, userId: id, color: "blue", name: "Synthetic hiring team" },
      });
      const thread = await p.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
      await p.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: {
            id: role,
            spaceId: id,
            userId: id,
            sourceThreadId: thread.id,
            title: "Synthetic opening",
            revision: 1,
            currentRevisionId: role,
          },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id: role,
            roleId: role,
            revision: 1,
            sourceRefs: [],
            criteria: [],
            preferences: [],
            definitionQuestions: [],
          },
        });
        await tx.thread.update({
          where: { id: thread.id },
          data: { activeRecruitingRoleId: role },
        });
      });
      const run = await p.run.create({
        data: {
          spaceId: id,
          userId: id,
          botId: scope.botId,
          threadId: thread.id,
          status: "completed",
          trigger: "user",
          initialRecruitingRoleRevisionId: role,
        },
      });
      return { runId: run.id, spaceId: id, userId: id };
    }
    const infra = await roleRun();
    const security = await roleRun();
    const effect = await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: infra.runId,
        kind: gmail.name,
        status: "completed",
        idempotencyKey: randomUUID(),
        request: email(address),
        result: {
          structuredContent: { sent: true, to: address, messageId: "infrastructure-email" },
        },
      },
    });
    await expect(ownMailboxSendRefusal(p, infra, { to: address })).resolves.toMatch(
      /this role already emailed/,
    );
    await expect(ownMailboxSendRefusal(p, security, { to: address })).resolves.toBeUndefined();
    const fromCampaign = `campaign-${address}`;
    await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: infra.runId,
        kind: "native_instantly_activate_campaign",
        status: "completed",
        idempotencyKey: randomUUID(),
        request: {},
        result: { campaignId: "other-campaign", recipients: [fromCampaign] },
      },
    });
    await expect(ownMailboxSendRefusal(p, infra, { to: fromCampaign })).resolves.toMatch(
      /this role already emailed/,
    );
    await expect(ownMailboxSendRefusal(p, security, { to: fromCampaign })).resolves.toBeUndefined();
    await p.externalEffect.update({ where: { id: effect.id }, data: { status: "uncertain" } });
    const lookup = vi.fn(async () => undefined);
    await expect(
      settleUnknownOwnMailboxSends(p, security, address, lookup),
    ).resolves.toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    await expect(ownMailboxSendRefusal(p, infra, { to: address })).resolves.toMatch(
      /unknown outcome/,
    );
  });

  it("a person this mailbox already emailed is left off the card", async () => {
    const { set, execute } = harness(
      gmailSent,
      gmail,
      new Map([["gmail-server", GMAIL_MCP_ENDPOINT]]),
    );
    const [ada, bo] = [`ada-${randomUUID()}@example.test`, `bo-${randomUUID()}@example.test`];
    const earlier = await run();
    await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: earlier.id,
        kind: gmail.name,
        idempotencyKey: `${id}:${randomUUID()}`,
        status: "completed",
        request: email(ada),
        result: { structuredContent: { sent: true, to: ada, messageId: "m-1" } },
      },
    });
    const current = await run();
    const pressed = invocation(current.id);
    await set.tools[0]!.execute(
      "call",
      { emails: [email(ada), email(bo)] },
      () => undefined,
      scope,
      pressed,
      context,
    );
    const batch = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(pressed.invocationId) },
    });
    const request = batch.request as { emails: { to: string[] }[]; notSent: { to: string }[] };
    expect(request.emails.map((sent) => sent.to)).toEqual([[bo]]);
    expect(request.notSent.map((person) => person.to)).toEqual([ada]);
    await expect(
      set.tools[0]!.execute(
        "call",
        { emails: [email(ada)] },
        () => undefined,
        scope,
        invocation(current.id),
        context,
      ),
    ).rejects.toThrow("no card was shown");
    expect(execute.mock.calls.map(([c]) => c.tool)).toEqual(["native_gmail_sender"]);
  });

  it.each([
    ["sent_recorded", "sent", "sent"],
    ["scheduled", "sent", "unknown"],
    [null, "unknown", "unknown"],
  ])("settles a reply with stored receipt %s without another send", async (status, outcome, card) => {
    const current = await run();
    const { connector, services, execute } = harness(() => []);
    const route = { connectorId: "mcp", resourceId: "mail", resourceRevision: 1, toolName: "reply_to_email" };
    const draft = {
      from: "sender@example.test", to: ["candidate@example.test"], cc: [], bcc: [],
      subject: "Reply", body: "Approved", status: "sending", sentAt: null,
      inReplyTo: { emailId: "original", sourceId: "mail", threadId: "thread", subject: null, sender: null },
    };
    const providerResult = { content: [] };
    const result = status ? {
      status, providerResult, receipt: { emailId: "sent", replyToEmailId: "original", threadId: "thread" },
    } : providerResult;
    const effect = await p.externalEffect.create({ data: {
      spaceId: id, runId: current.id, kind: "reply_to_email", idempotencyKey: randomUUID(),
      request: boundDirectApprovalRequest(route, { body_text: draft.body }, "__rakazoCatalogTool") as Prisma.InputJsonValue,
      status: "completed", result,
    } });
    const replies = createReplySteps({ prisma: p, connector, context: async () => ({
      spaceId: id, userId: id, operationId: current.id, traceId: id, signal: new AbortController().signal,
    }) });
    expect(await replies.sent(call(services, current.id), { name: effect.kind, route }, effect.id,
      { mailReplyApproval: draft }, { status: "sent", result })).toMatchObject({
      status: outcome, result: { replyCard: { status: card } },
    });
    expect(await p.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).toMatchObject(
      status ? { status: "completed", result } : { status: "uncertain", result: { providerResult } },
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("claims a shared effect once across retries and never exposes a different workspace's receipt", async () => {
    const effects = createEffectLedger(p);
    const input = {
      scope, runId: (await run()).id, kind: "send_message",
      idempotencyKey: effectKey(randomUUID()), request: { body: "pending" },
    };
    const claims = await Promise.all([effects.claim(input), effects.claim(input)]);
    expect(claims.filter(c => !c.duplicate)).toHaveLength(1);
    const effectId = claims[0]!.effectId;
    expect(claims[1]!.effectId).toBe(effectId);
    expect((await Promise.all(claims.map(c => effects.begin(c.effectId, "intended")))).filter(Boolean)).toHaveLength(1);
    await effects.complete(effectId, "succeeded", { sent: true });
    await expect(effects.claim({ ...input, scope: { ...scope, spaceId: randomUUID() } })).rejects.toThrow("space");
    await expect(effects.claim(input)).resolves.toMatchObject({ duplicate: { status: "completed", result: { sent: true } } });
  });

  it("reads the edited approval in its conversation and accepts a concurrent winner's receipt", async () => {
    const ledger = createEffectLedger(p);
    const current = await run();
    const invocationId = randomUUID();
    const { effectId } = await ledger.claim({
      scope, runId: current.id, kind: "send_message",
      idempotencyKey: effectKey(invocationId), request: { body: "draft" },
    });
    await expect(approvedEffectRequest(p, scope, effectId)).resolves.toBeUndefined();
    await p.externalEffect.update({
      where: { id: effectId }, data: { status: "approved", request: { body: "edited" } },
    });
    await expect(approvedEffectRequest(p, scope, effectId)).resolves.toEqual({ body: "edited" });
    await expect(approvedEffectRequest(p, { ...scope, threadId: randomUUID() }, effectId)).rejects.toThrow();
    const effects: typeof ledger = {
      ...ledger,
      async claim(input) {
        const row = await ledger.claim(input);
        expect(row.duplicate?.status).toBe("approved");
        await ledger.begin(effectId, "approved");
        await ledger.complete(effectId, "succeeded", { sent: true });
        return row;
      },
    };
    const confirmation = createSendConfirmation({ prisma: p, effects });
    await expect(confirmation.decide({
      call: { ...call({ effects, confirmation }, current.id), invocationId }, toolName: "send_message",
      send: { request: REQUEST, card: { title: "Confirm", recipients: [REQUEST.to], content: REQUEST.body } },
    })).resolves.toEqual({ kind: "settled", result: { sent: true } });
  });

  it("a provider answer that arrives after another caller stored unknown is kept", async () => {
    const effects = createEffectLedger(p);
    const current = await run();
    const effect = await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: current.id,
        kind: "send_message",
        idempotencyKey: `${id}:${randomUUID()}`,
        status: "executing",
        request: REQUEST,
      },
    });
    expect(await effects.outcome(effect.id, "send_message")).toMatchObject({ status: "uncertain" });
    await effects.complete(effect.id, "succeeded", { sent: 1 });
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "completed",
      result: { sent: 1 },
    });
  });

  it("a recruiter's don't-ask-again choice covers this role's same kind of email only", async () => {
    const effects = createEffectLedger(p);
    const services: ToolServices = { effects, confirmation: createSendConfirmation({ prisma: p, effects }) };
    const firstEmail = {
      request: REQUEST,
      card: { title: "Confirm sending the first email", recipients: [REQUEST.to], content: REQUEST.body },
      standing: "first_email" as const,
    };
    const first = await run();
    const asked = await services.confirmation.decide({ call: call(services, first.id), toolName: "send", send: firstEmail });
    expect(asked.kind).toBe("card");
    const card = await p.message.findFirstOrThrow({ where: { threadId: scope.threadId, runId: first.id, role: "bot" } });
    const block = MessageBlock.array().parse(card.blocks)[0]!;
    expect(block).toMatchObject({ kind: "ask", standingSend: "first_email" });
    expect(block.kind === "ask" && block.actions?.map((action) => action.id)).toEqual(["allow", "always", "deny"]);
    expect(
      await answerRunInput(p, {
        spaceId: scope.spaceId,
        threadId: scope.threadId,
        runId: first.id,
        messageId: card.id,
        answeredByUserId: scope.userId,
        answer: "always",
      }),
    ).toBe(true);
    const rules = await p.actionApprovalRule.findMany({ where: { spaceId: id } });
    expect(rules).toEqual([
      expect.objectContaining({ matchKind: "role_send", matchValue: `${scope.threadId}:first_email` }),
    ]);

    const second = await run();
    const decided = await services.confirmation.decide({ call: call(services, second.id), toolName: "send", send: firstEmail });
    expect(decided.kind).toBe("confirmed");
    const approved = await p.externalEffect.findFirstOrThrow({ where: { runId: second.id } });
    expect(approved).toMatchObject({
      status: "approved",
      result: { standingApproval: { ruleId: rules[0]!.id } },
    });
    // No card waits; the send stays visible in the role chat as an answered card.
    const record = await p.message.findFirstOrThrow({ where: { runId: second.id, role: "bot" } });
    expect(MessageBlock.array().parse(record.blocks)[0]).toMatchObject({
      kind: "ask",
      status: "answered",
      answer: "always",
      approvalEffectId: approved.id,
    });

    // A send with no standing kind (a reply to a candidate) still shows its card.
    const { standing: _firstEmailKind, ...noStandingKind } = firstEmail;
    const reply = await services.confirmation.decide({
      call: call(services, second.id),
      toolName: "send",
      send: noStandingKind,
    });
    expect(reply.kind).toBe("card");

    // A reply card stored before replies stopped taking a standing choice sends once on "always":
    // no rule, neither for replies nor for the whole tool.
    const old = await run();
    await services.confirmation.decide({
      call: call(services, old.id),
      toolName: "send",
      send: { ...firstEmail, standing: "reply" as never },
    });
    const oldCard = await p.message.findFirstOrThrow({ where: { threadId: scope.threadId, runId: old.id, role: "bot" } });
    expect(MessageBlock.array().parse(oldCard.blocks)[0]).toMatchObject({ standingSend: "reply" });
    await answerRunInput(p, {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      runId: old.id,
      messageId: oldCard.id,
      answeredByUserId: scope.userId,
      answer: "always",
    });
    expect(await p.actionApprovalRule.count({ where: { spaceId: id } })).toBe(1);

    // The recruiter takes it back in chat or Settings: only their own choice goes, never a site
    // block, a routine goes with its queued wake, and the card returns.
    const standing = await listStandingChoices(p, scope);
    expect(standing.approvals).toEqual([expect.objectContaining({ id: rules[0]!.id, kind: "first_email" })]);
    // The account's preferences file is listed for every role; a conversation file that is not an
    // open role's is not in force.
    await p.memoryDocument.createMany({
      data: [
        { spaceId: id, userId: id, scope: "user", path: ACCOUNT_PREFERENCES_FILE, content: "- Sign as Sam." },
        { spaceId: id, userId: id, scope: "group:not-a-role", path: ROLE_PREFERENCES_FILE, content: "- cc Mia." },
      ],
    });
    expect((await listStandingChoices(p, scope)).preferences).toEqual([
      expect.objectContaining({ roleTitle: null, groupId: null, content: "- Sign as Sam." }),
    ]);
    const wakes: string[] = [];
    const cancel = async (routineId: string) => wakes.push(routineId);
    const other = { spaceId: scope.spaceId, userId: "someone-else" };
    expect(await removeStandingChoice(p, other, rules[0]!.id, cancel)).toBeNull();
    const siteBlock = await p.actionApprovalRule.create({
      data: { spaceId: scope.spaceId, createdByUserId: scope.userId, effect: "block", matchKind: "egress", matchValue: "example.test" },
    });
    expect(await removeStandingChoice(p, scope, siteBlock.id, cancel)).toBeNull();
    expect(await removeStandingChoice(p, scope, rules[0]!.id, cancel)).toBe("approval");
    const routine = await p.routine.create({
      data: { spaceId: id, userId: id, botId: scope.botId, name: "Friday status", prompt: "Send the weekly status", crons: ["0 9 * * 5"], timezone: "America/New_York" },
    });
    expect(await removeStandingChoice(p, other, routine.id, cancel)).toBeNull();
    expect(await removeStandingChoice(p, scope, routine.id, cancel)).toBe("schedule");
    expect(wakes).toEqual([routine.id]);
    const third = await run();
    const again = await services.confirmation.decide({ call: call(services, third.id), toolName: "send", send: firstEmail });
    expect(again.kind).toBe("card");
    await p.actionApprovalRule.deleteMany({ where: { spaceId: id } });
  });
});
