import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { setRecruitingRoleArchived } from "./recruiting.js";

/** The client company test, QA and internal check roles are filed under (user 12-19). */
export const TEST_ROLE_CLIENT = "WeKruit";
/** Archived once nothing happened in them for this long (user card 12-19: archive, 7 idle days). */
export const TEST_ROLE_IDLE_MS = 7 * 24 * 60 * 60_000;

/**
 * Archives test roles (filed under the WeKruit client) with no message, run or role change in
 * the idle window, through the role's own archive write, so the role list, chat list and agents
 * read one state and the recruiter can restore one from Archived.
 */
export async function archiveIdleTestRoles(
  prisma: PrismaClient,
  now: Date,
  limit = 50,
): Promise<{ archived: string[]; failed: string[] }> {
  const cutoff = new Date(now.getTime() - TEST_ROLE_IDLE_MS);
  const idle = await prisma.$queryRaw<
    { roleId: string; revision: number; userId: string; spaceId: string; email: string }[]
  >(Prisma.sql`
    SELECT r.id AS "roleId", r.revision, r."userId", r."spaceId", u.email
    FROM recruiting_roles r
    JOIN threads t ON t.id = r."sourceThreadId"
    JOIN chat_groups g ON g.id = t."groupId"
    JOIN bot_sections s ON s.id = g."sectionId"
    JOIN "user" u ON u.id = r."userId"
    WHERE r."archivedAt" IS NULL AND g."archivedAt" IS NULL
      AND lower(s.name) = lower(${TEST_ROLE_CLIENT})
      AND g."createdAt" < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM recruiting_role_revisions v WHERE v."roleId" = r.id AND v."createdAt" >= ${cutoff})
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m."threadId" = t.id AND m."createdAt" >= ${cutoff})
      AND NOT EXISTS (SELECT 1 FROM runs x WHERE x."threadId" = t.id AND x."createdAt" >= ${cutoff})
    ORDER BY g."createdAt"
    LIMIT ${limit}
  `);
  const archived: string[] = [];
  const failed: string[] = [];
  for (const role of idle) {
    const actor = {
      userId: role.userId,
      spaceId: role.spaceId,
      email: role.email,
      isDeploymentOwner: false,
    };
    await setRecruitingRoleArchived(prisma, actor, {
      operation: "archive",
      roleId: role.roleId,
      expectedRevision: role.revision,
    }).then(
      () => archived.push(role.roleId),
      () => failed.push(role.roleId),
    );
  }
  return { archived, failed };
}
