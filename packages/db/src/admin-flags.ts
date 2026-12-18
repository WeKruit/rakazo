import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/** A flag as its raiser and readers see it. */
export type AdminFlagRecord = {
  id: string;
  kind: string;
  labels: string[];
  status: "open" | "answered";
  text: string;
  roleId: string | null;
  answer: string | null;
  answeredAt: Date | null;
  createdAt: Date;
};
const flagSelect = {
  id: true,
  kind: true,
  labels: true,
  status: true,
  text: true,
  roleId: true,
  answer: true,
  answeredAt: true,
  createdAt: true,
} as const;
const flagRecord = (
  row: Omit<AdminFlagRecord, "status"> & { status: string },
): AdminFlagRecord => ({
  ...row,
  status: row.status === "answered" ? "answered" : "open",
});

/**
 * Keep a flag for the team. `created` is false when a flag with the same dedupeKey already exists
 * (a retried job, the same question asked again): the existing row comes back and nobody is
 * notified twice.
 */
export async function recordAdminFlag(
  prisma: Pick<PrismaClient, "adminFlag">,
  input: {
    kind: string;
    labels?: string[];
    dedupeKey: string;
    spaceId: string;
    userId: string;
    threadId?: string;
    messageId?: string;
    roleId?: string;
    text: string;
  },
): Promise<{ flag: AdminFlagRecord; created: boolean }> {
  const existing = await prisma.adminFlag.findUnique({
    where: { dedupeKey: input.dedupeKey },
    select: flagSelect,
  });
  if (existing) return { flag: flagRecord(existing), created: false };
  try {
    const row = await prisma.adminFlag.create({ data: input, select: flagSelect });
    return { flag: flagRecord(row), created: true };
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"))
      throw error;
    const row = await prisma.adminFlag.findUniqueOrThrow({
      where: { dedupeKey: input.dedupeKey },
      select: flagSelect,
    });
    return { flag: flagRecord(row), created: false };
  }
}

/** The team was told about this flag. */
export async function markAdminFlagNotified(
  prisma: Pick<PrismaClient, "adminFlag">,
  id: string,
): Promise<void> {
  await prisma.adminFlag.update({ where: { id }, data: { notifiedAt: new Date() } });
}

/** An admin's answer closes the flag. False when it was already answered or does not exist. */
export async function answerAdminFlag(
  prisma: Pick<PrismaClient, "adminFlag">,
  input: { id: string; answer: string; answeredBy: string },
): Promise<boolean> {
  const updated = await prisma.adminFlag.updateMany({
    where: { id: input.id, status: "open" },
    data: {
      status: "answered",
      answer: input.answer,
      answeredBy: input.answeredBy,
      answeredAt: new Date(),
    },
  });
  return updated.count === 1;
}

/** An account's flags in one Space, newest first: open ones, and answered ones with their answer. */
export async function readAdminFlags(
  prisma: Pick<PrismaClient, "adminFlag">,
  filter: { spaceId: string; roleId?: string; kind?: string; status?: "open" | "answered" },
  limit = 50,
): Promise<AdminFlagRecord[]> {
  const rows = await prisma.adminFlag.findMany({
    where: {
      spaceId: filter.spaceId,
      ...(filter.roleId ? { roleId: filter.roleId } : {}),
      ...(filter.kind ? { kind: filter.kind } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
    select: flagSelect,
  });
  return rows.map(flagRecord);
}

/**
 * Every verified account at the operators' own email domain, e.g. the whole team: one address per
 * mailbox, so plus aliases (name+test@) collapse into the mailbox they deliver to.
 */
export async function operatorEmails(
  prisma: Pick<PrismaClient, "$queryRaw">,
  domain: string,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ email: string }[]>`
    SELECT DISTINCT regexp_replace(lower(btrim(email)), '[+][^@]*@', '@') AS "email" FROM "user"
    WHERE "emailVerified" IS TRUE AND right(lower(btrim(email)), ${domain.length + 1}) = ${`@${domain}`}
    ORDER BY 1`;
  return rows.map((row) => row.email);
}
