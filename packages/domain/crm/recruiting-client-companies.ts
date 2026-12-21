import type { Actor, RecruitingClientCompany } from "@rakazo/contracts";
import { EditRecruitingClientCompanyInput, RecruitingClientCompanySchema } from "@rakazo/contracts";
import { recruitingLinkedinCompanyUrl } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { createBotSectionInTransaction } from "../accounts/repos.js";

type Db = Pick<PrismaClient, "botSection" | "recruitingClientCompany" | "recruitingCompany">;

/** A web address without scheme, "www." or trailing slash, so one company's links compare equal. */
function siteKey(url: string | null) {
  if (!url) return null;
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
}

/** The shared company record with the same LinkedIn page or website as the account's context. */
async function knownCompany(
  db: Db,
  context: { linkedinUrl: string | null; website: string | null },
) {
  const page = recruitingLinkedinCompanyUrl(context.linkedinUrl);
  const key = siteKey(page ?? context.website);
  if (!key) return null;
  const variants = [
    `https://${key}`,
    `https://${key}/`,
    `https://www.${key}`,
    `https://www.${key}/`,
    `http://${key}`,
  ];
  const rows = await db.recruitingCompany.findMany({
    where: {
      OR: [
        { linkedinUrl: { in: variants } },
        { sourceId: { in: variants } },
        { website: { in: variants } },
      ],
    },
    select: { name: true, website: true, linkedinUrl: true, industry: true, description: true },
    orderBy: { readAt: { sort: "desc", nulls: "last" } },
    take: 1,
  });
  return rows[0] ?? null;
}

/**
 * Name search is due only when neither website nor industry is known. A supplied company page
 * can fill individual missing fields. The page and the worker use this same pending set.
 */
export const clientCompanyLookupDue = {
  groups: { some: {} },
  OR: [
    { recruitingClientCompany: null },
    {
      recruitingClientCompany: {
        linkedinUrl: null,
        website: null,
        industry: null,
        lookedUpAt: null,
      },
    },
    {
      recruitingClientCompany: {
        lookedUpAt: null,
        linkedinUrl: { contains: "linkedin.com/company/", mode: "insensitive" },
        OR: [{ website: null }, { industry: null }, { description: null }],
      },
    },
  ],
} satisfies Prisma.BotSectionWhereInput;

async function requireSection(db: Db, actor: Actor, sectionId: string) {
  const section = await db.botSection.findFirst({
    where: { id: sectionId, userId: actor.userId, spaceId: actor.spaceId },
    select: { id: true, name: true },
  });
  if (!section) throw new IsolationError();
  return section;
}

/** A client company's context as the page and the role agent read it. */
export async function readRecruitingClientCompany(
  prisma: PrismaClient,
  actor: Actor,
  sectionId: string,
): Promise<RecruitingClientCompany> {
  const section = await requireSection(prisma, actor, sectionId);
  const row = await prisma.recruitingClientCompany.findFirst({
    where: { sectionId, userId: actor.userId, spaceId: actor.spaceId },
  });
  const fields = {
    website: row?.website ?? null,
    linkedinUrl: row?.linkedinUrl ?? null,
    industry: row?.industry ?? null,
    description: row?.description ?? null,
    pitch: row?.pitch ?? null,
    hideName: row?.hideName ?? false,
    descriptor: row?.descriptor ?? null,
  };
  const lookingUp = await prisma.botSection.count({
    where: { id: sectionId, ...clientCompanyLookupDue },
  });
  return RecruitingClientCompanySchema.parse({
    sectionId,
    name: section.name,
    ...fields,
    lookingUp:
      lookingUp > 0 && (!fields.linkedinUrl || !!recruitingLinkedinCompanyUrl(fields.linkedinUrl)),
    known: await knownCompany(prisma, fields),
    updatedAt: row?.updatedAt.toISOString() ?? null,
  });
}

/**
 * Change a client company's context: only the supplied fields change, null clears one. The page
 * (recruiting.editClientCompany) and the role agent (recruiting_role client) both write here.
 */
export async function editRecruitingClientCompany(
  prisma: PrismaClient,
  actor: Actor,
  raw: unknown,
): Promise<RecruitingClientCompany> {
  const { sectionId, change } = EditRecruitingClientCompanyInput.parse(raw);
  await requireSection(prisma, actor, sectionId);
  const page = recruitingLinkedinCompanyUrl(change.linkedinUrl);
  const previous = page
    ? await prisma.recruitingClientCompany.findFirst({
        where: { sectionId, userId: actor.userId, spaceId: actor.spaceId },
        select: { linkedinUrl: true },
      })
    : null;
  await prisma.recruitingClientCompany.upsert({
    where: { sectionId },
    create: { sectionId, userId: actor.userId, spaceId: actor.spaceId, ...change },
    update:
      page && page !== recruitingLinkedinCompanyUrl(previous?.linkedinUrl)
        ? { ...change, lookedUpAt: null }
        : change,
  });
  return readRecruitingClientCompany(prisma, actor, sectionId);
}

/** The client a role's conversation is filed under, when the conversation is the actor's. */
export async function recruitingRoleClientSection(
  prisma: PrismaClient,
  actor: Actor,
  target: { threadId: string; roleId: string },
) {
  const thread = await prisma.thread.findFirst({
    where: { id: target.threadId, userId: actor.userId, spaceId: actor.spaceId },
    select: { activeRecruitingRoleId: true, group: { select: { sectionId: true } } },
  });
  if (!thread || thread.activeRecruitingRoleId !== target.roleId) throw new IsolationError();
  return thread.group?.sectionId ?? null;
}

/**
 * Files a role's conversation under a client company by name, the same write as the role menu's
 * Client and as opening a role for a named client (createBotSectionInTransaction): an existing
 * client with that name is reused, otherwise one is created.
 */
export async function fileRecruitingRoleUnderClient(
  prisma: PrismaClient,
  actor: Actor,
  target: { threadId: string; roleId: string; name: string },
) {
  const thread = await prisma.thread.findFirst({
    where: { id: target.threadId, userId: actor.userId, spaceId: actor.spaceId },
    select: { activeRecruitingRoleId: true, groupId: true },
  });
  if (!thread?.groupId || thread.activeRecruitingRoleId !== target.roleId) {
    throw new IsolationError();
  }
  const groupId = thread.groupId;
  const section = await prisma.$transaction((tx) =>
    createBotSectionInTransaction(tx, actor, { groupId, name: target.name }),
  );
  return section.id;
}
