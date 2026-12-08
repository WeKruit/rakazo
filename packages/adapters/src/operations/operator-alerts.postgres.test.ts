import type { TransactionalEmail } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkOperatorAlerts } from "./operator-alerts.js";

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
});
