import type { Actor, RecruitingClientHandoffInput, RecruitingClientHandoffOutput } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { listRecruitingCandidates } from "../roles/recruiting.js";
import { requestPeople } from "../search/recruiting-request-count.js";
import { roleRequestFacts } from "../search/recruiting-request-progress.js";

/** listRecruitingCandidates reads at most this many exact people at once. */
const READ_CHUNK = 200;

/**
 * The client hand-off rows for selected people of a role, read through the role's one candidate
 * read (the same rows Results shows). "Why recommended" starts from the search's own reason in its
 * own words; "To confirm" lists the current hard requirements with no sourced confirmation, so an
 * unknown stays unknown. The recruiter edits both before export; nothing internal is included.
 * The page's Export for client and the agent's recruiting_export_people read this; `counted` takes
 * the people the one count (requestPeople) credits to the role's current request (prod Creatify
 * 12-18: asked for the 326 counted people, the only export wrote all 631 saved, with no grade).
 */
export async function recruitingClientHandoff(
  prisma: PrismaClient,
  actor: Actor,
  input: RecruitingClientHandoffInput,
): Promise<RecruitingClientHandoffOutput> {
  const keys = [
    ...new Set(
      "counted" in input
        ? await countedKeys(prisma, actor, input.roleId)
        : input.candidateKeys,
    ),
  ];
  const role = await prisma.recruitingRole.findFirst({
    where: { id: input.roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { title: true },
  });
  const byKey = new Map<string, Awaited<ReturnType<typeof listRecruitingCandidates>>["items"][number]>();
  for (let start = 0; start < keys.length; start += READ_CHUNK) {
    const chunk = keys.slice(start, start + READ_CHUNK);
    const page = await listRecruitingCandidates(prisma, actor, { roleId: input.roleId, limit: chunk.length }, chunk);
    for (const item of page.items) byKey.set(item.candidateKey, item);
  }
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
        grade: person.ranking?.grade ?? null,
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

async function countedKeys(prisma: PrismaClient, actor: Actor, roleId: string) {
  const facts = (await roleRequestFacts(prisma, actor, [roleId])).get(roleId);
  return facts ? requestPeople(facts).counted : [];
}
