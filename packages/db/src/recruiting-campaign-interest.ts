import type { Actor } from "@rakazo/contracts";
import { Prisma, type PrismaClient } from "./client.js";
import { readSavedRecruitingSequences } from "./recruiting-sequences.js";

/**
 * Interested people per role from the Sequence page's saved campaign rows (each campaign's count of
 * its per-person records the mail service marks interested or further): the sum over the role's
 * campaigns and the oldest read behind it. A role with no campaign of its own and no CRM role has
 * emailed nobody through one, so it has none, as of now. Any other role is left out when it has no
 * saved campaign row or any of its campaigns has no saved number, so the caller reads those live.
 */
export async function readSavedRoleInterest(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Actor,
  roleIds: readonly string[],
): Promise<Map<string, { interested: number; observedAt: string }>> {
  const wanted = new Set(roleIds);
  const byRole = new Map<string, { interested: number; observedAt: string } | null>();
  let cursor: string | undefined;
  do {
    const page = await readSavedRecruitingSequences(prisma, actor, {
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    for (const item of page.items) {
      if (!wanted.has(item.roleId)) continue;
      for (const campaign of item.campaigns ?? []) {
        const seen = byRole.get(item.roleId);
        const interested = campaign.observations?.interested;
        const observedAt = campaign.observations?.interestObservedAt;
        if (seen === null) continue;
        if (interested == null || !observedAt) {
          byRole.set(item.roleId, null);
          continue;
        }
        byRole.set(item.roleId, {
          interested: (seen?.interested ?? 0) + interested,
          observedAt:
            seen && Date.parse(seen.observedAt) < Date.parse(observedAt) ? seen.observedAt : observedAt,
        });
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  const known = new Map<string, { interested: number; observedAt: string }>();
  for (const [roleId, value] of byRole) if (value) known.set(roleId, value);
  const unseen = roleIds.filter((roleId) => !byRole.has(roleId));
  if (!unseen.length) return known;
  // The live campaign read finds a role's campaign by its own row and a CRM role's campaigns
  // through its attachment; with neither, it answers "none".
  const observedAt = new Date().toISOString();
  const none = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT r.id FROM unnest(${unseen}::text[]) r(id)
    WHERE NOT EXISTS (SELECT 1 FROM recruiting_role_campaigns c WHERE c."roleId"=r.id)
      AND NOT EXISTS (SELECT 1 FROM recruiting_crm_workspace_attachments a WHERE a."roleId"=r.id)
  `);
  for (const { id } of none) known.set(id, { interested: 0, observedAt });
  return known;
}
