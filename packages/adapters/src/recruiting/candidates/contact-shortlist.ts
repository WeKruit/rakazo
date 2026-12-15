import type { PrismaClient } from "@rakazo/db";
import type { FindEmailsInput } from "./contact-lookup.js";
import { linkedinPersonKey } from "./profiles.js";

/**
 * Email lookups are for shortlisted people only (decided 2026-12-15): the recruiter shortlists,
 * then looks up. Every caller of find_emails (the role agent, the person's Find email and the
 * table's bulk Find email) passes through here, so the rule holds the same way for all of them.
 * Returns the people to look up and the names of those on no shortlist of this account.
 */
export async function shortlistedOnly(
  prisma: Pick<PrismaClient, "recruitingCandidate">,
  actor: { spaceId: string; userId: string },
  input: FindEmailsInput,
): Promise<{ input: FindEmailsInput; notShortlisted: string[] }> {
  const asked = input.people ?? [];
  if (!asked.length) return { input, notShortlisted: [] };
  const keys = [
    ...new Set(asked.flatMap((person) => linkedinPersonKey(person.linkedin_url) ?? [])),
  ];
  const shortlisted = keys.length
    ? await prisma.recruitingCandidate.findMany({
        where: {
          candidateKey: { in: keys },
          shortlisted: true,
          role: { spaceId: actor.spaceId, userId: actor.userId },
        },
        select: { candidateKey: true },
      })
    : [];
  const allowed = new Set(shortlisted.map((row) => row.candidateKey));
  const people = asked.filter((person) =>
    allowed.has(linkedinPersonKey(person.linkedin_url) ?? ""),
  );
  return {
    input: { ...input, people },
    notShortlisted: asked.filter((person) => !people.includes(person)).map((person) => person.name),
  };
}
