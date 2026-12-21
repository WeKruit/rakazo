import { randomUUID } from "node:crypto";
import { listAgentSkillRecords, skillFileFromTool } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { createDb, type PrismaClient } from "@rakazo/db"
import { createRecruitingRole } from "@rakazo/domain/roles";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolCall } from "@rakazo/agent/tools/contract";
import { recruitingCatalog } from "@rakazo/agent/tools/recruiting/catalog";
import { createAgentSkillsService } from "./agent-skills.js";

const url = process.env.DATABASE_URL;
const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
const suite = process.env.VERIFY_DATABASE === "1" && local ? describe.sequential : describe.skip;

suite("personal skill publication in the recruiter's role conversations", () => {
  const spaceId = randomUUID();
  const actor = (): Actor => {
    const userId = randomUUID();
    return { spaceId, userId, email: `${userId}@example.test`, isDeploymentOwner: false };
  };
  const owner = actor(),
    colleague = actor();
  const name = `Intake ${randomUUID()}`;
  let prisma: PrismaClient, stop: () => Promise<void>;
  let service: ReturnType<typeof createAgentSkillsService>;

  async function conversation(user: Actor, groupId = randomUUID() as string) {
    const scope = { spaceId, userId: user.userId };
    await prisma.chatGroup.create({ data: { ...scope, id: groupId, name: groupId } });
    return prisma.thread.create({ data: { ...scope, groupId } });
  }

  async function role(user: Actor) {
    const thread = await conversation(user);
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "user",
        blocks: [{ kind: "text", text: "Create this role." }],
      },
    });
    const { role } = await createRecruitingRole(prisma, user, {
      sourceThreadId: thread.id,
      expectedRevision: 0,
      title: thread.id,
      criteria: [],
      preferences: [],
      definitionQuestions: [],
      sourceRefs: [
        {
          id: "source",
          kind: "original_material",
          anchor: { kind: "message", messageId: message.id, locator: "text:0" },
          readState: "read",
          readAt: new Date().toISOString(),
        },
      ],
    });
    return { id: role.id, threadId: thread.id };
  }

  beforeAll(async () => {
    const db = createDb(url!);
    prisma = db.prisma;
    stop = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.organization.create({
      data: { id: spaceId, name: spaceId, slug: spaceId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId: spaceId, name: spaceId } });
    for (const user of [owner, colleague]) {
      await prisma.user.create({ data: { id: user.userId, name: "Recruiter", email: user.email } });
      await prisma.member.create({
        data: {
          id: randomUUID(),
          userId: user.userId,
          organizationId: spaceId,
          role: "member",
          createdAt: new Date(),
        },
      });
    }
    service = createAgentSkillsService(prisma);
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: spaceId } });
    await prisma.user.deleteMany({ where: { id: { in: [owner.userId, colleague.userId] } } });
    await stop();
  });

  it("resolves the published revision on each read and isolates the library even in a shared space", async () => {
    const a = await role(owner),
      b = await role(owner),
      other = await role(colleague);
    const global = await conversation(owner, `recruiting-global-${randomUUID()}`);
    const ordinary = await conversation(owner);
    const globalSkills = () => listAgentSkillRecords(prisma, { ...owner, threadId: global.id });
    const builtins = await globalSkills();
    expect(builtins.length).toBeGreaterThan(0);
    for (const record of builtins)
      expect(record).toMatchObject({ source: "builtin", readOnly: true });
    const create = { name, description: "Review the intake", body: "First publication" };
    const selected = { kind: "selected" as const, roleIds: [a.id] };
    await expect(
      service.create(owner, { ...create, roleScope: { kind: "selected", roleIds: [other.id] } }),
    ).rejects.toThrow();
    const skill = await service.create(owner, { ...create, roleScope: selected });
    let revision = skill.revision;
    const get = (threadId: string, user = owner) =>
      skillFileFromTool(prisma, { ...user, threadId }, `skills/personal/${skill.id}/${revision}/SKILL.md`);
    const menu = async (threadId: string) =>
      (await service.list(owner, 0, threadId)).some((item) => item.id === skill.id);
    expect(await menu(a.threadId)).toBe(true);
    expect(await menu(b.threadId)).toBe(false);
    expect((await get(a.threadId))?.content).toContain(create.body);
    for (const id of [b.threadId, global.id, ordinary.id]) expect(await get(id)).toBeUndefined();
    expect(await globalSkills()).toEqual(builtins);
    expect(await get(other.threadId, colleague)).toBeUndefined();
    await expect(service.list(owner, 0, other.threadId)).rejects.toThrow();
    await expect(service.get(colleague, { skillId: skill.id })).rejects.toThrow();
    await expect(
      service.update(colleague, { skillId: skill.id, enabled: false }),
    ).rejects.toThrow();
    await expect(service.remove(colleague, skill.id)).rejects.toThrow();
    const updated = await service.update(owner, {
      skillId: skill.id,
      expectedRevision: 1,
      body: "Second publication",
      roleScope: { kind: "all" },
    });
    expect(updated.revision).toBe(2);
    expect(await get(a.threadId)).toBeUndefined();
    revision = updated.revision;
    const future = await role(owner);
    for (const threadId of [a.threadId, b.threadId, future.threadId, ordinary.id]) {
      expect((await get(threadId))?.content).toContain("Second publication");
      expect(await menu(threadId)).toBe(true);
    }
    expect(await menu(global.id)).toBe(false);
    expect(await globalSkills()).toEqual(builtins);
    await expect(
      service.update(owner, { skillId: skill.id, expectedRevision: 1, enabled: false }),
    ).rejects.toThrow();
    revision = (await service.update(owner, { skillId: skill.id, roleScope: selected, enabled: false })).revision;
    expect(await get(a.threadId)).toBeUndefined();
    expect(await menu(a.threadId)).toBe(false);
    expect((await service.list(owner)).find((item) => item.id === skill.id)?.enabled).toBe(false);
    expect((await service.get(owner, { skillId: skill.id, revision: 1 })).content).toContain(
      create.body,
    );
    await expect(service.get(colleague, { skillId: skill.id, revision: 1 })).rejects.toThrow();
    const restored = await service.update(owner, {
      skillId: skill.id,
      restoreRevision: 1,
      expectedRevision: 3,
    });
    expect(restored).toMatchObject({ revision: 4, roleScope: selected, enabled: false });
    revision = (await service.update(owner, { skillId: skill.id, enabled: true })).revision;
    expect((await get(a.threadId))?.content).toContain(create.body);
    expect(await get(b.threadId)).toBeUndefined();
    await service.remove(owner, skill.id);
    expect(await get(a.threadId)).toBeUndefined();
    expect(await prisma.agentSkillRevision.count({ where: { skillId: skill.id } })).toBe(0);
  });

  it("lets the role lead teach from an exact human request and rejects background and candidate sources", async () => {
    const { id: roleId, threadId } = await role(owner);
    const group = await prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
    const home = await conversation(owner, `recruiting-global-${randomUUID()}`);
    const bot = await prisma.bot.create({
      data: {
        spaceId,
        userId: owner.userId,
        name: "Main",
        color: "ink",
        spawnKey: `recruiting:${spaceId}:main`,
      },
    });
    await prisma.chatGroupMember.create({ data: { botId: bot.id, groupId: group.groupId! } });
    const scope = {
      spaceId,
      userId: owner.userId,
      threadId,
      botId: bot.id,
      roleId,
      sessionId: randomUUID(),
      hideVendors: true,
    };
    const catalog = recruitingCatalog({ prisma, events: {} as never });
    const tool = (await catalog.load(scope, [])).find(
      (entry) => entry.name === "recruiting_personal_skills",
    );
    expect(tool?.effect).toBe("internal");
    if (tool?.effect !== "internal") throw new Error("Missing role skill manager.");
    const procedure = "List evidence first. Close with open questions.";
    const sourceQuote = "Publish this for this role: " + procedure;
    const blocks = [{ kind: "text", text: sourceQuote }];
    const original = await prisma.message.create({
      data: { threadId, seq: 2, role: "user", blocks },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId: owner.userId,
        threadId,
        botId: bot.id,
        trigger: "user",
        status: "running",
        sourceMessageId: original.id,
      },
    });
    const call = {
      scope,
      operationId: run.id,
      invocationId: randomUUID(),
      signal: new AbortController().signal,
    } as ToolCall;
    const args = {
      operation: "publish",
      procedureSource: "currentRequest",
      procedureQuote: procedure,
      sourceQuote,
      name: "Chat intake",
      description: "Prepare intake",
      roleScope: { kind: "selected", roleIds: [roleId] },
    };
    await expect(tool.run({ ...args, sourceQuote: "A different request" }, call)).rejects.toThrow();
    const result = (await tool.run(args, call)) as { id: string; revision: number };
    expect(result.revision).toBe(1);
    expect(result).not.toHaveProperty("content");
    const stored = (await service.get(owner, { skillId: result.id })).content;
    expect(stored.trimEnd().endsWith(procedure)).toBe(true);
    expect(stored).toContain(original.id);
    await expect(
      tool.run({ ...args, procedureQuote: procedure + " Also start sourcing." }, call),
    ).rejects.toThrow();
    const proposed = await prisma.message.create({
      data: {
        threadId,
        seq: 3,
        role: "bot",
        botId: bot.id,
        blocks: [{ kind: "text", text: "I can save this procedure for all roles:\n" + procedure }],
      },
    });
    const yes = await prisma.message.create({
      data: {
        threadId,
        seq: 4,
        role: "user",
        blocks: [{ kind: "text", text: "Yes, save it." }],
      },
    });
    await prisma.run.update({ where: { id: run.id }, data: { sourceMessageId: yes.id } });
    const approved = (await tool.run(
      {
        ...args,
        name: "Accepted offer",
        sourceQuote: "Yes, save it.",
        roleScope: { kind: "all" },
        procedureSource: "approvedProposal",
      },
      call,
    )) as { id: string };
    const skill = await service.get(owner, { skillId: approved.id });
    expect(skill.content.trimEnd().endsWith(procedure)).toBe(true);
    expect(skill.content).toContain(yes.id);
    expect(skill.content).toContain(proposed.id);
    expect(skill.roleScope).toEqual({ kind: "all" });
    await prisma.run.update({ where: { id: run.id }, data: { sourceMessageId: original.id } });
    // The agent saves a procedure it worked out itself; its words need not be the recruiter's
    // (user 12-19 16:27), while a routine or candidate-mail run below is still refused.
    const authored = {
      operation: "author",
      sourceQuote: "Email the Seattle ones now.",
      name: "Sourcing map",
      description: "Email a subset the recruiter names",
      body: "Resolve the people, then one send card.",
      roleScope: { kind: "all" },
    };
    const mine = (await tool.run(authored, call)) as { id: string };
    await service.create(colleague, { name: authored.name, description: authored.description });
    const unassigned = await role(owner);
    await service.create(owner, {
      ...authored,
      name: "Other subset",
      roleScope: { kind: "selected", roleIds: [unassigned.id] },
    });
    const listed = await tool.run({ operation: "list", sourceQuote, query: "SUBSET" }, call);
    expect(listed).toMatchObject({
      skills: [expect.objectContaining({ id: mine.id })],
    });
    expect(await tool.run({ operation: "list", sourceQuote, query: "%" }, call)).toMatchObject({ skills: [] });
    await expect(
      tool.run({ ...authored, name: "sourcing map" }, call),
    ).rejects.toThrow();
    for (const offset of [undefined, 0]) {
      const matches = (await service.list(owner, offset)).filter(
        (row) => row.name === authored.name,
      );
      expect(matches.map((row) => row.id)).toEqual([
        "builtin:Sourcing map",
        mine.id,
      ]);
    }
    expect((await service.get(owner, { name: authored.name })).id).toBe(
      mine.id,
    );
    const current = () =>
      skillFileFromTool(
        prisma,
        { ...owner, threadId },
        `skills/personal/${mine.id}/1/SKILL.md`,
      );
    expect((await current())?.content).toContain(authored.body);
    await expect(
      service.remove(owner, "builtin:Sourcing map"),
    ).rejects.toThrow();
    const changed = await service.update(owner, {
      skillId: mine.id,
      name: "Role documents",
      expectedRevision: 1,
    });
    expect(await current()).toBeUndefined();
    await expect(service.remove(owner, mine.id, 1)).rejects.toThrow();
    await service.remove(owner, mine.id, changed.revision);
    await expect(service.get(owner, { skillId: mine.id })).rejects.toThrow();
    expect(
      (await service.get(owner, { skillId: "builtin:Sourcing map" })).readOnly,
    ).toBe(true);
    const mutate = {
      operation: "update",
      sourceQuote,
      skillId: result.id,
      expectedRevision: 1,
      enabled: false,
    };
    await prisma.run.update({ where: { id: run.id }, data: { trigger: "routine" } });
    await expect(tool.run(mutate, call)).rejects.toThrow();
    await prisma.run.update({ where: { id: run.id }, data: { trigger: "user" } });
    await prisma.message.update({
      where: { id: original.id },
      data: { clientNonce: `start-role:candidate-mail:${randomUUID()}` },
    });
    await expect(tool.run(mutate, call)).rejects.toThrow();
    const human = await prisma.message.create({
      data: { threadId: home.id, seq: 1, role: "user", blocks },
    });
    await prisma.message.update({
      where: { id: original.id },
      data: { clientNonce: `start-role:sdk-source:${human.id}` },
    });
    await prisma.run.update({ where: { id: run.id }, data: { trigger: "bot_message" } });
    expect(await tool.run(mutate, call)).toMatchObject({ enabled: false, revision: 2 });
    expect(
      await skillFileFromTool(prisma, { ...owner, threadId }, `skills/personal/${result.id}/2/SKILL.md`),
    ).toBeUndefined();
    // Kruit's account-wide conversation saves a skill for every role (stage 12-20 open journey).
    const kruitScope = { ...scope, threadId: home.id, roleId: undefined };
    const kruit = (await catalog.load(kruitScope, [])).find((entry) => entry.name === tool.name);
    if (kruit?.effect !== "internal") throw new Error("Missing Kruit skill manager.");
    const ask = await prisma.message.create({
      data: {
        threadId: home.id,
        seq: 2,
        role: "user",
        blocks: [{ kind: "text", text: "Save this as a skill." }],
      },
    });
    const kruitRun = await prisma.run.create({
      data: {
        spaceId,
        userId: owner.userId,
        threadId: home.id,
        botId: bot.id,
        trigger: "user",
        status: "running",
        sourceMessageId: ask.id,
      },
    });
    const saved = (await kruit.run(
      { ...authored, name: "Screening order", sourceQuote: "Save this as a skill." },
      { ...call, scope: kruitScope, operationId: kruitRun.id },
    )) as { roleScope: unknown };
    expect(saved.roleScope).toEqual({ kind: "all" });
  });
});
