import type { Actor, RecruitingClientHandoffOutput } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { listRecruitingCandidates } from "./recruiting.js";

/**
 * The client hand-off rows for selected people of a role, read through the role's one candidate
 * read (the same rows Results shows). "Why recommended" starts from the search's own reason in its
 * own words; "To confirm" lists the current hard requirements with no sourced confirmation, so an
 * unknown stays unknown. The recruiter edits both before export; nothing internal is included.
 * The page's Export for client and the agent's recruiting_export_people forClient read this.
 */
export async function recruitingClientHandoff(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string; candidateKeys: readonly string[] },
): Promise<RecruitingClientHandoffOutput> {
  const keys = [...new Set(input.candidateKeys)];
  const [page, role] = await Promise.all([
    listRecruitingCandidates(prisma, actor, { roleId: input.roleId, limit: keys.length }, keys),
    prisma.recruitingRole.findFirst({
      where: { id: input.roleId, spaceId: actor.spaceId, userId: actor.userId },
      select: { title: true },
    }),
  ]);
  const byKey = new Map(page.items.map((item) => [item.candidateKey, item]));
  const items = keys.flatMap((key) => {
    const person = byKey.get(key);
    if (!person) return [];
    const requirements = person.qualification?.requirements ?? [];
    return [
      {
        candidateKey: key,
        name: person.name,
        title: person.title,
        company: person.company,
        location: person.location,
        linkedinUrl: person.linkedinUrl,
        whyRecommended: person.ranking?.reason ?? null,
        confirmed: requirements
          .filter((item) => item.status === "met")
          .map((item) => item.statement),
        toConfirm: requirements
          .filter((item) => item.status === "open")
          .map((item) => item.statement),
        notMet: requirements
          .filter((item) => item.status === "not_met")
          .map((item) => item.statement),
        requirementsChecked: requirements.length > 0,
        evidenceDate: person.latestSource?.observedAt ?? person.lastDiscoveredAt ?? null,
      },
    ];
  });
  return {
    roleTitle: role?.title ?? "",
    items,
    missing: keys.filter((key) => !byKey.has(key)),
  };
}
