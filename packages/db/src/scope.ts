import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

export class IsolationError extends Error {
  constructor(message = "Resource not found") {
    super(message);
    this.name = "IsolationError";
  }
}

/** Obtain only the current account’s display name without access to authentication records. */
export async function ownAccountDisplayName(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId">,
): Promise<string> {
  const [account] = await db.$queryRaw<{ name: string }[]>`SELECT name FROM public.rakazo_account_display_name(${actor.userId})`;
  if (!account) throw new IsolationError();
  return account.name;
}

/** Unique (spaceId, userId, name) collision when renaming a bot section. */
export class BotSectionNameConflictError extends Error {
  constructor(message = "Section name already used") {
    super(message);
    this.name = "BotSectionNameConflictError";
  }
}

const membershipTables = Prisma.sql`FROM space_members sm
  JOIN spaces s ON s.id = sm."spaceId" AND s."organizationId" = sm."organizationId"
  JOIN member m ON m."organizationId" = sm."organizationId" AND m."userId" = sm."userId"`;

/** Recheck an established identity without reading the authentication or deployment tables. */
export async function assertSpaceMembership(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
) {
  const [membership] = await prisma.$queryRaw<{ userId: string }[]>(Prisma.sql`
    SELECT sm."userId" ${membershipTables}
    WHERE sm."userId" = ${actor.userId} AND sm."spaceId" = ${actor.spaceId}
  `);
  if (!membership) throw new IsolationError("No personal space");
}

const SLOW_MEMBERSHIP_MS = 250;

export async function requireMembership(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
  requestedSpaceId?: string | null,
): Promise<Actor> {
  const started = performance.now();
  let queryMs: number | undefined;
  let outcome = "error";
  try {
    const [actor] = await prisma
      .$queryRaw<Actor[]>(Prisma.sql`
        SELECT sm."userId", sm."spaceId", u.email,
          COALESCE(settings."ownerUserId" = sm."userId", false) AS "isDeploymentOwner"
        ${membershipTables}
        JOIN "user" u ON u.id = m."userId"
        LEFT JOIN deployment_settings settings ON settings.id = ${"default"}
        WHERE sm."userId" = ${userId}
          ${requestedSpaceId ? Prisma.sql`AND sm."spaceId" = ${requestedSpaceId}` : Prisma.empty}
        ORDER BY s."isDefault" DESC, sm."createdAt" ASC, sm.id ASC
        LIMIT 1
      `)
      .finally(() => {
        queryMs = Math.round(performance.now() - started);
      });
    if (!actor) {
      outcome = "missing";
      throw new IsolationError("No personal space");
    }
    outcome = "ok";
    return actor;
  } finally {
    // Every request does this lookup (two thirds of all log lines on stage); the request log
    // already carries its time (rpc.auth.duration_ms), so only a slow or failed one is logged.
    const totalMs = Math.round(performance.now() - started);
    if (outcome !== "ok" || totalMs >= SLOW_MEMBERSHIP_MS)
      getLogger().info("membership.lookup.timing", { queryMs, totalMs, outcome });
  }
}

export function scoped<T extends { spaceId: string; userId?: string }>(
  actor: Actor,
  record: T | null,
): T {
  if (!record || record.spaceId !== actor.spaceId) {
    throw new IsolationError();
  }
  if (record.userId && record.userId !== actor.userId) {
    throw new IsolationError();
  }
  return record;
}

/** Whether this user owns the deployment (deployment_settings.ownerUserId). */
export async function isDeploymentOwnerUser(
  prisma: Pick<PrismaClient, "deploymentSettings">,
  userId: string,
): Promise<boolean> {
  const settings = await prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { ownerUserId: true },
  });
  return settings?.ownerUserId === userId;
}
