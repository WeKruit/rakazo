import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncOutreachPeople } from "./outreach-people-sync.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

/**
 * Prod 12-13: every pass failed "MCP tool is not assigned to this bot" because it ran as whichever
 * bot carried the mail connection, including bots whose tool list lacks the mailbox reads.
 */
describePostgres("outreach people sync bot choice (PostgreSQL)", () => {
  const id = `outreach-sync-${process.pid}-${Date.now()}`;
  const scope = { userId: id, spaceId: id };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({ data: { id, name: "Test", email: `${id}@example.test` } });
    await prisma.organization.create({
      data: { id, slug: id, name: "Test", createdAt: new Date() },
    });
    await prisma.space.create({ data: { id, organizationId: id, name: "Test" } });
    for (const bot of ["a-narrow", "b-mail"])
      await prisma.bot.create({
        data: { ...scope, id: `${id}-${bot}`, name: bot, color: "blue" },
      });
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: `${id}-mail`,
        name: "mail",
        slug: "instantly",
        transport: "streamable_http",
        endpoint: "https://mcp.instantly.ai/mcp",
      },
    });
    await prisma.botMcpServer.create({
      data: {
        ...scope,
        botId: `${id}-a-narrow`,
        serverId: `${id}-mail`,
        allowAllTools: false,
        allowedTools: ["reply_to_email"],
      },
    });
    await prisma.botMcpServer.create({
      data: {
        ...scope,
        botId: `${id}-b-mail`,
        serverId: `${id}-mail`,
        allowAllTools: false,
        allowedTools: ["get_email", "list_emails", "reply_to_email"],
      },
    });
  });
  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.space.deleteMany({ where: { id } });
      await prisma.organization.deleteMany({ where: { id } });
      await prisma.user.deleteMany({ where: { id } });
    } finally {
      await close();
    }
  });

  it("reads as the bot whose assignment grants the mailbox reads", async () => {
    const bots: (string | undefined)[] = [];
    const connector = {
      async *execute(_call: unknown, context: { botId?: string }) {
        bots.push(context.botId);
        yield { type: "result" as const, data: { structuredContent: { result: {} } } };
      },
    };
    const bound = await prisma.recruitingRoleCampaign.create({
      data: {
        ...scope,
        key: `${id}:c1`,
        mcpServerId: `${id}-mail`,
        link: "test",
        campaignId: "c1",
        state: {},
      },
    });
    await syncOutreachPeople(
      { prisma, jobs: { enqueue: async () => {} }, connector: connector as never },
      { ...scope, roleCampaignId: bound.id },
    );
    expect(bots.length).toBeGreaterThan(0);
    expect(new Set(bots)).toEqual(new Set([`${id}-b-mail`]));
  });
});
