import { KRUIT_WATCH_ROUTINE } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type PrismaClient } from "../../db/src/client.js";
import { createThreadMessage } from "../../db/src/messages.js";
import { provisionMessagingIdentity } from "../conversations/messaging.js";
import { recruitingGlobalGroupId } from "./recruiting-bootstrap.js";
import { ensureKruitWatch, KRUIT_WATCH_SOURCE } from "./recruiting-kruit-watch.js";
import { removeStandingChoice } from "../approvals/standing-choices.js";

const url = process.env.DATABASE_URL;
const pg = process.env.VERIFY_DATABASE === "1" && url ? describe.sequential : describe.skip;
pg("Kruit's weekday watch (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const address = `+1667${Math.floor(Math.random() * 9000000 + 1000000)}`;
  beforeAll(async () => {
    const db = createDb(url!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    identity = await provisionMessagingIdentity(
      prisma,
      { provider: "sendblue", address },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
  });
  afterAll(async () => {
    try {
      if (identity) {
        await prisma.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await prisma.organization.deleteMany({ where: { id: identity.spaceId } });
        await prisma.user.deleteMany({ where: { id: identity.userId } });
      }
    } finally {
      await close?.();
    }
  });

  it("is given once, in the recruiter's time zone, and a removed watch stays removed", async () => {
    const actor = { spaceId: identity.spaceId, userId: identity.userId };
    expect(await ensureKruitWatch(prisma, actor)).toBe("not_ready");

    // A crew set up before the managed preset: Kruit is known by name, not by a recruiting spawn key.
    const kruit = await prisma.bot.create({
      data: { ...actor, name: "Main", color: "blue", spawnKey: "onboarding:first" },
    });
    const sourcer = await prisma.bot.create({
      data: { ...actor, name: "Sourcer", color: "green" },
    });
    const group = await prisma.chatGroup.create({
      data: {
        ...actor,
        id: recruitingGlobalGroupId(actor),
        name: "Kruit",
        members: { create: [{ botId: sourcer.id }, { botId: kruit.id }] },
      },
    });
    const thread = await prisma.thread.create({ data: { ...actor, groupId: group.id } });
    await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text: "hello", timeZone: "Asia/Shanghai" } as never],
    });

    const now = new Date("2026-12-16T22:00:00Z"); // Thu 06:00 in Shanghai
    expect(await ensureKruitWatch(prisma, actor, { now })).toBe("created");
    expect(await ensureKruitWatch(prisma, actor, { now })).toBe("exists");
    const routines = await prisma.routine.findMany({ where: { ...actor, botId: kruit.id } });
    expect(routines).toHaveLength(1);
    expect(routines[0]).toMatchObject({
      threadId: thread.id,
      name: KRUIT_WATCH_ROUTINE.name,
      crons: [KRUIT_WATCH_ROUTINE.cron],
      timezone: "Asia/Shanghai",
      active: true,
    });
    // 09:00 the same morning in Shanghai.
    expect(routines[0]!.nextRunAt?.toISOString()).toBe("2026-12-17T01:00:00.000Z");

    // The recruiter removes it in Settings; a later backfill or sign-in does not bring it back.
    expect(await removeStandingChoice(prisma, actor, routines[0]!.id, async () => {})).toBe(
      "schedule",
    );
    expect(await ensureKruitWatch(prisma, actor, { now })).toBe("exists");
    expect(await prisma.routine.count({ where: { ...actor, botId: kruit.id } })).toBe(0);
    expect(
      await prisma.capabilityInstall.count({ where: { ...actor, source: KRUIT_WATCH_SOURCE } }),
    ).toBe(1);
  });
});
