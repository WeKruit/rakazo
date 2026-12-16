import type { Actor } from "@rakazo/contracts";
import { KRUIT_WATCH_ROUTINE, nextCronDate, recruitingBotKey } from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./generated/prisma/client.js";
import { recruitingGlobalGroupId } from "./recruiting-bootstrap.js";

/** Marks that the product gave this account its watch, so one the recruiter removed stays removed. */
export const KRUIT_WATCH_SOURCE = "recruiting:kruit-watch";
/** The time zone a watch starts in when the recruiter's own is not known yet. */
const FALLBACK_TIME_ZONE = "America/Los_Angeles";

const validTimeZone = (zone: string | null | undefined): string | undefined => {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
};

/** The time zone the recruiter's newest message carried (the device zone the client sends). */
async function recruiterTimeZone(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
): Promise<string | undefined> {
  const rows = await prisma.$queryRaw<{ tz: string | null }[]>(Prisma.sql`
    SELECT b->>'timeZone' AS tz
    FROM messages m JOIN threads t ON t.id=m."threadId", jsonb_array_elements(m.blocks) b
    WHERE t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND m.role='user'
      AND jsonb_typeof(m.blocks)='array' AND b ? 'timeZone'
    ORDER BY m."createdAt" DESC LIMIT 1`);
  return validTimeZone(rows[0]?.tz);
}

/**
 * Give the account Kruit's weekday watch once (user decision 12-16): an ordinary routine in Kruit's
 * conversation at 9:00 in the recruiter's time zone, listed and removable with their other
 * standing choices. Nothing happens before Kruit's conversation exists; a later call retries.
 */
export async function ensureKruitWatch(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  options: { timeZone?: string; now?: Date } = {},
): Promise<"created" | "exists" | "not_ready"> {
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  const marker = { ...scope, kind: "routine", source: KRUIT_WATCH_SOURCE };
  if (await prisma.capabilityInstall.findFirst({ where: marker, select: { id: true } }))
    return "exists";
  const groupId = recruitingGlobalGroupId(actor);
  const [thread, members] = await Promise.all([
    prisma.thread.findFirst({
      where: { ...scope, groupId },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    }),
    // Kruit is the main role in its own conversation: a managed crew knows it by spawn key, a
    // crew set up before the managed preset by name (recruitingBotKey covers both).
    prisma.bot.findMany({
      where: { ...scope, archivedAt: null, groupMembers: { some: { groupId } } },
      select: { id: true, name: true, spawnKey: true },
    }),
  ]);
  const kruit = members.find((bot) => recruitingBotKey(bot) === "main");
  if (!thread || !kruit) return "not_ready";
  const timezone =
    validTimeZone(options.timeZone) ??
    (await recruiterTimeZone(prisma, actor)) ??
    FALLBACK_TIME_ZONE;
  const nextRunAt = nextCronDate(KRUIT_WATCH_ROUTINE.cron, options.now ?? new Date(), timezone);
  return prisma.$transaction(async (tx) => {
    // Two first calls at once give one watch.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${KRUIT_WATCH_SOURCE}:${actor.userId}:${actor.spaceId}`}))`;
    if (await tx.capabilityInstall.findFirst({ where: marker, select: { id: true } }))
      return "exists" as const;
    const routine = await tx.routine.create({
      data: {
        ...scope,
        botId: kruit.id,
        threadId: thread.id,
        name: KRUIT_WATCH_ROUTINE.name,
        prompt: KRUIT_WATCH_ROUTINE.prompt,
        crons: [KRUIT_WATCH_ROUTINE.cron],
        timezone,
        notify: true,
        active: true,
        sessionMode: "reuse",
        nextRunAt,
      },
      select: { id: true },
    });
    await tx.capabilityInstall.create({
      data: { ...marker, name: KRUIT_WATCH_ROUTINE.name, config: { routineId: routine.id } },
    });
    return "created" as const;
  });
}
