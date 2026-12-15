import type { TransactionalEmail } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkOperatorAlerts, OPERATOR_ALERT_RULES } from "./operator-alerts.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;
const MINUTE = 60_000;

/** The site probe walked through pending, firing and resolved against the real state table. */
describePostgres("operator alerts (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    await prisma.operatorAlert.deleteMany();
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", operatorAlertEmail: "ops@example.test" },
      update: { operatorAlertEmail: "ops@example.test" },
    });
  });
  afterAll(async () => {
    await prisma.operatorAlert.deleteMany();
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { operatorAlertEmail: null },
    });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("mails once after the hold, keeps quiet while it holds, and mails when it clears", async () => {
    const send = vi.fn(async (_mail: TransactionalEmail): Promise<void> => undefined);
    const email = { describe: () => ({ id: "test", transactional: true }), send } as never;
    let status = 503;
    const fetch = vi.fn(
      async () => new Response(null, { status }),
    ) as unknown as typeof globalThis.fetch;
    const start = Date.now();
    const pass = (minutes: number) =>
      checkOperatorAlerts({
        prisma,
        email,
        apiUrl: "https://kruit.example.test",
        fetch,
        now: new Date(start + minutes * MINUTE),
      });

    await pass(0);
    const siteMails = () =>
      send.mock.calls.filter(([mail]) => mail.subject.includes("not answering"));
    expect(siteMails()).toHaveLength(0);
    expect(
      await prisma.operatorAlert.findUnique({ where: { key: "site_not_ready" } }),
    ).toMatchObject({ firingSince: null });
    await pass(7);
    await pass(8);
    expect(siteMails()).toHaveLength(1);
    expect(siteMails()[0]?.[0]).toMatchObject({
      to: "ops@example.test",
      subject: "[kruit.example.test] Alert: the site is not answering",
    });
    status = 200;
    await pass(9);
    expect(siteMails()).toHaveLength(2);
    expect(siteMails()[1]?.[0].subject).toContain("Resolved");
    expect(await prisma.operatorAlert.findUnique({ where: { key: "site_not_ready" } })).toBeNull();
  });

  it("keeps the alert pending when the email fails, so the next pass sends it", async () => {
    await prisma.operatorAlert.deleteMany();
    const send = vi.fn(async (_mail: TransactionalEmail): Promise<void> => {
      throw new Error("mail down");
    });
    const email = { describe: () => ({ id: "test", transactional: true }), send } as never;
    const fetch = vi.fn(
      async () => new Response(null, { status: 503 }),
    ) as unknown as typeof globalThis.fetch;
    const start = Date.now();
    const pass = (minutes: number) =>
      checkOperatorAlerts({
        prisma,
        email,
        apiUrl: "https://kruit.example.test",
        fetch,
        now: new Date(start + minutes * MINUTE),
      });
    await pass(0);
    await pass(7);
    expect(
      await prisma.operatorAlert.findUnique({ where: { key: "site_not_ready" } }),
    ).toMatchObject({ firingSince: null });
    send.mockImplementation(async () => undefined);
    await pass(8);
    expect(
      await prisma.operatorAlert.findUnique({ where: { key: "site_not_ready" } }),
    ).toMatchObject({ firingSince: new Date(start + 8 * MINUTE) });
  });
  it("names a write that waits on another transaction's lock and the transaction left open", async () => {
    const rule = (key: string) => OPERATOR_ALERT_RULES.find((candidate) => candidate.key === key)!;
    await prisma.$executeRawUnsafe("CREATE TABLE IF NOT EXISTS alert_lock_probe (id int PRIMARY KEY)");
    const holder = await db.pool.connect();
    const waiter = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("INSERT INTO alert_lock_probe VALUES (1)");
      const waiting = waiter.query("INSERT INTO alert_lock_probe VALUES (1) ON CONFLICT DO NOTHING");
      await vi.waitFor(async () => {
        const [row] = await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
        expect(row?.n).toBeGreaterThan(0);
      });
      const soon = { prisma, now: new Date() };
      const later = { prisma, now: new Date(Date.now() + 2 * MINUTE) };
      expect(await rule("lock_waits").check(soon)).toBeNull();
      expect(await rule("lock_waits").check(later)).toMatch(/^1 statement has waited .* on a lock held by: INSERT INTO alert_lock_probe/);
      expect(await rule("idle_transactions").check(soon)).toBeNull();
      expect(await rule("idle_transactions").check(later)).toMatch(/^1 transaction has stayed open/);
      await holder.query("ROLLBACK");
      await waiting;
      expect(await rule("lock_waits").check(later)).toBeNull();
      expect(await rule("idle_transactions").check(later)).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      waiter.release();
      await prisma.$executeRawUnsafe("DROP TABLE IF EXISTS alert_lock_probe");
    }
  });

  it("warns before the sending address pool runs short for new accounts", async () => {
    const rule = OPERATOR_ALERT_RULES.find((candidate) => candidate.key === "mailbox_pool_low")!;
    const id = `alert-pool-${process.pid}-${Date.now()}`;
    const now = { prisma, now: new Date() };
    const free = await prisma.sendingMailboxAssignment.count({
      where: { userId: null, pooledAt: { not: null } },
    });
    const perAccount = (await prisma.accountPlan.findUniqueOrThrow({ where: { id: "free" } }))
      .mailboxLimit!;
    await prisma.user.create({ data: { id, name: "A", email: `${id}@example.test` } });
    const enough = Math.max(0, 3 * perAccount - free);
    await prisma.sendingMailboxAssignment.createMany({
      data: Array.from({ length: enough }, (_, i) => ({
        email: `${id}-${i}@pool.example.test`,
        userId: null,
        assignedByUserId: id,
        pooledAt: new Date(),
      })),
    });
    try {
      expect(await rule.check(now)).toBeNull();
      // One new account takes its addresses: fewer than three accounts' worth are left.
      const left = free + enough - perAccount;
      const taken = await prisma.sendingMailboxAssignment.findMany({
        where: { userId: null, pooledAt: { not: null } },
        select: { email: true },
        take: perAccount,
      });
      await prisma.sendingMailboxAssignment.updateMany({
        where: { email: { in: taken.map((row) => row.email) } },
        data: { userId: id },
      });
      expect(await rule.check(now)).toBe(
        `${left} free sending addresses left in the pool, enough for ${Math.floor(left / perAccount)} more new accounts (each takes ${perAccount}). Add more with deployment.addPoolMailboxes (docs/deploy/README.md).`,
      );
    } finally {
      await prisma.sendingMailboxAssignment.updateMany({
        where: { userId: id },
        data: { userId: null },
      });
      await prisma.sendingMailboxAssignment.deleteMany({ where: { assignedByUserId: id } });
      await prisma.user.delete({ where: { id } });
    }
  });

  it("names open people-search requests the search service refused until they stop", async () => {
    const rule = OPERATOR_ALERT_RULES.find((candidate) => candidate.key === "people_search_refused")!;
    const id = `alert-refusal-${process.pid}-${Date.now()}`;
    const scope = { userId: id, spaceId: id };
    await prisma.user.create({ data: { id, name: "A", email: `${id}@example.test` } });
    await prisma.organization.create({ data: { id, slug: id, name: "A", createdAt: new Date() } });
    await prisma.space.create({ data: { id, organizationId: id, name: "A" } });
    await prisma.chatGroup.create({ data: { id, ...scope, name: id } });
    await prisma.thread.create({ data: { id, ...scope, groupId: id } });
    try {
      await prisma.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: { id, ...scope, title: "R", sourceThreadId: id, currentRevisionId: id, revision: 1 },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id,
            roleId: id,
            revision: 1,
            sourceRefs: [],
            criteria: [],
            preferences: [],
            definitionQuestions: [],
          },
        });
      });
      const request = { roleId: id, sourceMessageId: id, sourceSeq: 1, target: 10, afterRound: 0 };
      await prisma.recruitingSearchRequest.create({ data: request });
      const now = { prisma, now: new Date() };
      expect(await rule.check(now)).toBeNull();
      await prisma.recruitingSearchRequest.update({
        where: { roleId_sourceMessageId: { roleId: id, sourceMessageId: id } },
        data: { providerRefusal: "credits exhausted" },
      });
      expect(await rule.check(now)).toBe(
        "1 open people-search requests refused in the last day: credits exhausted.",
      );
      await prisma.recruitingSearchRequest.update({
        where: { roleId_sourceMessageId: { roleId: id, sourceMessageId: id } },
        data: { stoppedAt: new Date() },
      });
      expect(await rule.check(now)).toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id } });
      await prisma.user.deleteMany({ where: { id } });
    }
  });
});
