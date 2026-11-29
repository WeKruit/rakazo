import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { expect, it } from "vitest";
import { savedContactLookups } from "./recruiting-research.js";

const url = process.env.DATABASE_URL;
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !url)(
  "finds this person's own lookup receipts through the receipt indexes",
  async () => {
    const { prisma, pool } = createDb(url!);
    const id = `receipts-${randomUUID()}`;
    const server = {
      id: `${id}-server`,
      revision: 2,
      transport: "streamable_http",
      endpoint: "https://mcp.fullenrich.com/mcp",
    };
    const route = {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: 2,
      toolName: "native_find_emails",
    };
    const someone = "https://www.linkedin.com/in/someone";
    const people = { people: [{ name: "Someone", linkedin_url: someone }] };
    try {
      await prisma.organization.create({
        data: { id: `${id}-org`, name: "Synthetic", slug: `${id}-org`, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id: `${id}-space`, organizationId: `${id}-org`, name: "Space" },
      });
      const runFor = async (userId: string) => {
        await prisma.user.create({
          data: { id: userId, name: "Owner", email: `${userId}@x.test` },
        });
        const bot = await prisma.bot.create({
          data: { spaceId: `${id}-space`, userId, name: "Sourcer", color: "blue" },
        });
        const thread = await prisma.thread.create({
          data: { spaceId: `${id}-space`, userId, botId: bot.id },
        });
        const message = await prisma.message.create({
          data: { threadId: thread.id, seq: 0, role: "user", blocks: [] },
        });
        const task = await prisma.task.create({
          data: {
            spaceId: `${id}-space`,
            userId,
            botId: bot.id,
            threadId: thread.id,
            prompt: "Synthetic",
            status: "running",
          },
        });
        return prisma.run.create({
          data: {
            spaceId: `${id}-space`,
            userId,
            botId: bot.id,
            threadId: thread.id,
            taskId: task.id,
            status: "running",
            trigger: "user",
            sourceMessageId: message.id,
          },
        });
      };
      const mine = await runFor(`${id}-owner`);
      const theirs = await runFor(`${id}-other`);
      const receipt = (runId: string, n: number, catalog = false) =>
        prisma.externalEffect.create({
          data: {
            spaceId: `${id}-space`,
            runId,
            kind: "mcp__contacts__find_emails",
            idempotencyKey: `${id}-${runId}-${n}`,
            status: "completed",
            createdAt: new Date(Date.UTC(2026, 10, 1, 0, n)),
            request: catalog
              ? [
                  "__rakazoCatalogTool",
                  "connectors_execute_tool",
                  { id: `${server.id}:find_emails`, arguments: people },
                  route,
                ]
              : ["__rakazoCatalogTool", "direct", { route, args: people }],
            result: {
              structuredContent: {
                people: [
                  {
                    linkedin_url: someone,
                    emails: [],
                    lookups: [{ source: 1, outcome: "pending", job: `job-${n}` }],
                  },
                ],
              },
            },
          },
        });
      // Only the oldest lookup was made through the catalog; another person's is newest.
      await receipt(mine.id, 0, true);
      await receipt(theirs.id, 30);
      const owner = { userId: `${id}-owner`, spaceId: `${id}-space` };
      const read = async (actor = owner) =>
        (await savedContactLookups(prisma, actor, server, "native_find_emails")).jobs;
      await expect(read()).resolves.toEqual(new Map([["linkedin:/in/someone", "job-0"]]));
      await receipt(mine.id, 5);
      await expect(read()).resolves.toEqual(new Map([["linkedin:/in/someone", "job-5"]]));
      await expect(read({ ...owner, userId: `${id}-other` })).resolves.toEqual(
        new Map([["linkedin:/in/someone", "job-30"]]),
      );

      const indexes = await prisma.$queryRaw<Array<{ name: string; valid: boolean }>>`
        SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname IN ('external_effects_direct_tool_receipts_idx',
          'external_effects_catalog_tool_receipts_idx') ORDER BY 1`;
      expect(indexes).toEqual([
        { name: "external_effects_catalog_tool_receipts_idx", valid: true },
        { name: "external_effects_direct_tool_receipts_idx", valid: true },
      ]);
    } finally {
      await prisma.space.deleteMany({ where: { id: `${id}-space` } });
      await prisma.user.deleteMany({ where: { id: { startsWith: id } } });
      await prisma.organization.deleteMany({ where: { id: `${id}-org` } });
      await prisma.$disconnect();
      await pool.end();
    }
  },
);
