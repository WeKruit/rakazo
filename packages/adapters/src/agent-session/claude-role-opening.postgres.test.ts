import { randomInt } from "node:crypto";
import {
  createDb, createGroupRepos, createThreadMessage, nativeRecruiterDeliveryKey, type PrismaClient,
  provisionMessagingIdentity, recordOpeningRequest, recordTypedCardAnswers, roleSourceNonce, setRecruitingRoleArchived,
} from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { openRequestAtStop } from "../recruiting/search/open-request-at-stop.js";
import { copyRecruiterMessageToRole, openRoleGroup } from "../recruiting/roles/role-start.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../recruiting/search/people-search-runs.js";
import { recruitingCatalog } from "./tools/recruiting/catalog.js";
import { createEffectLedger } from "./tools/effects.js";
import type { ToolCall } from "./tools/contract.js";
import { selectRecruiterSource } from "./claude-peers.js";
import { typedRoleQuestion } from "./claude-role-opening.js";
import { archivedRecruitingRoles, openRecruitingRoles } from "../recruiting/roles/open-recruiting-roles.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "binds an ordinary composer reply to its resumed question across a steps-only message",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const key = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const { spaceId, userId, threadId, botId } = key;
    try {
      const message = (text: string) => createThreadMessage(p, {
        threadId, role: "user", blocks: [{ kind: "text", text }],
      });
      const brief = await message("Prepare an introduction for this position.");
      const run = await p.run.create({ data: {
        spaceId, userId, threadId, botId, sourceMessageId: brief.id, trigger: "user", status: "waiting_input",
      } });
      const checkpoint = { runId: run.id, toolCallId: "open-question" };
      const question = "Open this role to prepare the introduction?";
      const options = [{ id: "one", label: "Open" }, { id: "two", label: "Hold" }];
      await createThreadMessage(p, {
        threadId, role: "bot", botId, runId: run.id,
        blocks: [{ kind: "ask", text: question, status: "pending", toolCallId: checkpoint.toolCallId, actions: options }],
      });
      await createThreadMessage(p, {
        threadId, role: "bot", botId, runId: run.id, blocks: [{ kind: "steps", steps: [] }],
      });
      const reply = "Yes, only for the introduction.";
      const answer = await message(reply);
      expect(await typedRoleQuestion(p, key, answer.id, checkpoint)).toBeUndefined();
      await recordTypedCardAnswers(p, key, { text: reply, toolCallIds: [checkpoint.toolCallId] });
      const linked = await typedRoleQuestion(p, key, answer.id, checkpoint);
      expect(linked).toEqual({ originalRequestId: brief.id });
      const source = { messageId: answer.id, ...linked };
      expect(selectRecruiterSource(source, undefined, brief.id)).toBe(source);
      expect(await typedRoleQuestion(p, key, answer.id, { ...checkpoint, toolCallId: "other-call" })).toBeUndefined();
      expect(await typedRoleQuestion(p, { ...key, userId: "other-user" }, answer.id, checkpoint)).toBeUndefined();
      expect(await typedRoleQuestion(p, key, (await message("An unrelated request")).id, checkpoint)).toBeUndefined();
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);

// Stage 12-15 (chat-archive-role): archiving a role also archives its conversation, and Kruit's
// archived list and restore then found nothing because they read only roles whose chat was open.
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "lists and finds a role archived with its conversation for restore",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const key = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const { spaceId, userId, botId } = key;
    const owner = { spaceId, userId, email: "fixture@example.test", isDeploymentOwner: false };
    try {
      const second = (await p.bot.create({ data: { spaceId, userId, name: "Search", color: "green" } })).id;
      const role = await createGroupRepos(p).createGroup(owner, { name: "Archived role", botIds: [botId, second], role: true });
      const roleId = role.roleId!;
      const { revision } = await p.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
      await setRecruitingRoleArchived(p, owner, { operation: "archive", roleId, expectedRevision: revision });
      expect((await p.chatGroup.findUniqueOrThrow({ where: { id: role.id } })).archivedAt).not.toBeNull();
      expect(await p.recruitingRole.findFirst({ where: { ...openRecruitingRoles(key), id: roleId } })).toBeNull();
      // The old archived read: open-role scope with archivedAt flipped, which missed this role.
      expect(await p.recruitingRole.findFirst({ where: { ...openRecruitingRoles(key), archivedAt: { not: null }, id: roleId } })).toBeNull();
      expect(await p.recruitingRole.findFirst({ where: { ...archivedRecruitingRoles(key), id: roleId } })).toMatchObject({ id: roleId });
      expect(await p.recruitingRole.findFirst({ where: { ...archivedRecruitingRoles({ spaceId, userId: "other-user" }), id: roleId } })).toBeNull();
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);

// The model's structured quote is a fixture. The opening, handoff, requirements write and
// connector ledger use the same PostgreSQL paths as an ordinary Kruit conversation.
const requirement = "至少五年 Go 后端经验，做过支付系统";
const hold = "等我说开始再找人";
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL).each([
  { scenario: "starts the authorized first ten", ending: "帮我开个岗位，把要求存好。", allowed: true },
  { scenario: "honors a hold in the opening", ending: "先把这个岗位和要求存好，等我说开始再找人。", allowed: false, quote: hold },
  { scenario: "honors a hold while reading the opening brief", ending: "帮我开个岗位，把要求存好。", allowed: false, steer: "brief" },
  { scenario: "honors a hold while resolving the assigned connection", ending: "帮我开个岗位，把要求存好。", allowed: false, steer: "connection" },
])("opening search authorization: $scenario", async ({ ending, allowed, quote, steer }) => {
  const db = createDb(process.env.DATABASE_URL!);
  const p = db.prisma;
  const address = "+1666" + randomInt(1000000, 9999999);
  try {
    const { spaceId, userId, threadId: main, botId } = await provisionMessagingIdentity(
      p, { address, provider: "sendblue" }, { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    const account = { spaceId, userId };
    await p.bot.update({ where: { id: botId }, data: { name: "Kruit", spawnKey: `recruiting:${spaceId}:main` } });
    const text = `我们纽约团队要招个高级后端，${requirement}。${ending}`;
    const source = await createThreadMessage(p, { threadId: main, role: "user", blocks: [{ kind: "text", text }] });
    const helper = await p.bot.create({ data: { ...account, name: "Sourcer", color: "blue" } });
    const title = "高级后端工程师";
    const opened = await openRoleGroup(p, {
      ...account, threadId: main, title, askedMessageId: source.id, botIds: [botId, helper.id],
    });
    const threadId = opened.group.thread!.id;
    const roleId = opened.roleId!;
    const deliveryKey = nativeRecruiterDeliveryKey(source.id);
    const events = { notify: async () => undefined, append: vi.fn(), publishTransient: vi.fn(), pauseRunForInput: vi.fn() };
    await copyRecruiterMessageToRole({ prisma: p, events }, { spaceId, threadId: main },
      { threadId, botId, deliveryKey, title, askedMessageId: source.id });
    const clientNonce = roleSourceNonce(deliveryKey);
    const copy = await p.message.findUniqueOrThrow({ where: { threadId_clientNonce: { threadId, clientNonce } } });
    const scope = { ...account, threadId, botId, roleId, sessionId: copy.id, hideVendors: true };
    const request = await recordOpeningRequest(p, scope, clientNonce, 10, quote);
    if (quote) expect(request).toBeNull();
    else expect(request).toMatchObject({ requestId: source.id, remaining: 10 });
    const run = await p.run.create({ data: {
      ...account, threadId, botId, trigger: "user", sourceMessageId: copy.id, status: "running",
    } });

    if (steer) expect(await openRequestAtStop(p, scope, copy.id)).toContain(source.id);

    // Deliver new input after the save, with the run still pointing at the opening.
    let steered = false;
    const pause = async () => {
      const role = await p.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
      expect(role.revision).toBe(2);
      await createThreadMessage(p, { threadId, role: "user", blocks: [
        { kind: "text", text: "等一下，先别搜，我还要跟用人经理确认预算。" },
      ] });
      steered = true;
    };
    const prisma = p.$extends({ query: {
      message: { async findFirst({ args, query }) {
        const row = await query(args);
        if (steer === "brief" && !steered && args.where?.id === source.id && args.where.thread && args.select?.blocks)
          await pause();
        return row;
      } },
      mcpServer: { async findFirst({ args, query }) {
        const row = await query(args);
        if (steer === "connection" && !steered && args.where?.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT)
          await pause();
        return row;
      } },
    } }) as unknown as PrismaClient;
    const server = await p.mcpServer.create({ data: {
      ...account, name: "Offline search", slug: "offline-search", transport: "streamable_http",
      endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT, enabled: true,
    } });
    const search = "people_search__agent_run";
    const effects = createEffectLedger(p);
    const beforeRead = vi.fn(async (_call, _tool, args) => {
      if (!allowed) throw Error("A held search reached connector admission");
      return { args };
    });
    const execute = vi.fn(async function* () {
      if (!allowed) throw Error("A held search reached the fake provider");
      yield { type: "result" as const, data: { id: "offline-first-ten" } };
    });
    const signal = new AbortController().signal;
    const catalog = recruitingCatalog({ prisma, events, artifacts: {} as never }, {
      connector: {
        prisma, effects, beforeRead,
        connector: { execute, describe: vi.fn(), discoverTools: vi.fn() },
        context: async () => ({ ...account, botId, signal, operationId: run.id, traceId: run.id }),
      },
    });
    const tools = await catalog.load(scope, [{
      name: search, description: "Offline search", inputSchema: {},
      route: { connectorId: "mcp", resourceId: server.id, toolName: "agent_run" },
    }]);
    const tool = tools.find(t => t.name === "recruiting_role");
    if (!tool || tool.effect !== "internal") throw Error("Missing role tool");
    const call: ToolCall = {
      scope, signal, operationId: run.id, invocationId: `save-${run.id}`, progress: vi.fn(),
      memo: { getMemo: async () => undefined, setMemo: async () => undefined },
      services: { effects, confirmation: { parameter: {}, split: args => ({ args }), decide: vi.fn() } },
    };
    const saved = await tool.run({
      operation: "update", expectedRevision: 1, intent: { basis: "direct", quote: requirement },
      criteria: { upsert: [{ id: "experience", priority: "hard", statement: requirement }] },
    }, call);
    expect(saved).toMatchObject({ status: "saved", changed: true });
    const role = await p.recruitingRole.findUniqueOrThrow({ where: { id: roleId }, include: { currentRevision: true } });
    expect(role.currentRevision.criteria).toMatchObject([{ expression: { statement: requirement } }]);
    expect(steered).toBe(Boolean(steer));
    // The role tool catches dispatch errors after saving. Check attempts and durable facts
    // independently so that returning a successful save or swallowing a refusal cannot pass.
    expect(beforeRead).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
    const rows = await p.externalEffect.findMany({ where: { spaceId, kind: { not: "recruiting_role" } } });
    if (allowed) {
      expect(beforeRead.mock.calls[0]![2]).toMatchObject({ query: text, requestedPeople: 10 });
      expect(rows).toMatchObject([{ kind: search, status: "completed" }]);
    } else {
      expect(saved).not.toHaveProperty("firstSearch");
      expect(rows).toEqual([]);
      expect(await openRequestAtStop(p, scope, copy.id)).toBeNull();
      const requests = await p.recruitingSearchRequest.findMany({
        where: { roleId }, select: { sourceMessageId: true, activeSearchKey: true, providerRefusal: true },
      });
      expect(requests).toEqual(quote ? [] : [{ sourceMessageId: source.id, activeSearchKey: null, providerRefusal: null }]);
    }
    expect(await p.externalEffect.count({ where: { spaceId, recruitingReservedUsd: { not: null } } })).toBe(0);
    const usage = await p.usageRecord.findMany({
      where: { spaceId }, select: { provider: true, model: true, unit: true, costUsd: true, quantity: true },
    });
    expect(usage).toEqual(allowed
      ? [{ provider: "offline-search", model: "agent_run", unit: "calls", costUsd: null, quantity: 1 }]
      : []);
  } finally {
    await p.$disconnect();
    await db.pool.end();
  }
});
