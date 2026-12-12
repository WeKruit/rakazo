import type { PrismaClient } from "./client.js";
import { Prisma } from "./generated/prisma/client.js";
import { candidateIndexQuery } from "./recruiting.js";

export type RoleReferent = {
  candidateKey: string;
  name: string | null;
  linkedinUrl: string | null;
};

const profileUrl = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(www\.)?/, "")
    .replace(/\/+$/, "");

/**
 * The saved people of a role that a hand-off refers to, by saved candidateKey or LinkedIn URL.
 * Anything that is neither is returned as unknown, so a hand-off carries only real people.
 */
export async function roleReferents(
  prisma: Pick<PrismaClient, "$queryRaw">,
  roleId: string,
  refs: readonly string[],
): Promise<{ people: RoleReferent[]; unknown: string[] }> {
  const wanted = [...new Set(refs.map((ref) => ref.trim()).filter(Boolean))];
  if (!wanted.length) return { people: [], unknown: [] };
  const urls = wanted.map(profileUrl);
  const rows = await prisma.$queryRaw<RoleReferent[]>(
    Prisma.sql`${candidateIndexQuery(roleId)} SELECT "candidateKey", "name", "linkedinUrl" FROM base WHERE "candidateKey" IN (${Prisma.join(wanted)}) OR lower(regexp_replace(regexp_replace(coalesce("linkedinUrl", ''), '^https?://(www\\.)?', ''), '/+$', '')) IN (${Prisma.join(urls)})`,
  );
  const unknown = wanted.filter(
    (ref) =>
      !rows.some(
        (row) =>
          row.candidateKey === ref ||
          (row.linkedinUrl && profileUrl(row.linkedinUrl) === profileUrl(ref)),
      ),
  );
  return { people: rows, unknown };
}

export type OtherRoleReferent = {
  candidateKey: string;
  name: string | null;
  email: string | null;
  linkedinUrl: string | null;
  roleTitle: string;
};

/**
 * People a hand-off names who are saved in another of the recruiter's open roles (a candidate
 * who answered one role and is moved to another): who they are there, so the receiving role can
 * save the same person without asking the recruiter again.
 */
export async function otherRoleReferents(
  prisma: Pick<PrismaClient, "recruitingCandidate">,
  actor: { userId: string; spaceId: string },
  exceptRoleId: string,
  refs: readonly string[],
): Promise<{ people: OtherRoleReferent[]; unknown: string[] }> {
  const wanted = [...new Set(refs.map((ref) => ref.trim()).filter(Boolean))];
  if (!wanted.length) return { people: [], unknown: [] };
  const linkedinKey = (ref: string) => `linkedin:/${profileUrl(ref).replace(/^linkedin\.com\//, "")}`;
  const keys = [...new Set([...wanted, ...wanted.filter((ref) => /linkedin\.com\//i.test(ref)).map(linkedinKey)])];
  const rows = await prisma.recruitingCandidate.findMany({
    where: {
      candidateKey: { in: keys },
      role: { id: { not: exceptRoleId }, userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
    },
    select: {
      candidateKey: true, contactName: true, contactEmail: true, sourcingName: true,
      role: { select: { title: true } },
    },
    orderBy: { roleId: "asc" },
  });
  const people = rows.map((row) => ({
    candidateKey: row.candidateKey,
    name: row.contactName ?? row.sourcingName,
    email: row.contactEmail,
    linkedinUrl: row.candidateKey.startsWith("linkedin:")
      ? `https://www.linkedin.com${row.candidateKey.slice("linkedin:".length)}`
      : null,
    roleTitle: row.role.title,
  }));
  const unknown = wanted.filter(
    (ref) => !people.some((person) => person.candidateKey === ref || person.candidateKey === linkedinKey(ref)),
  );
  return { people, unknown };
}
