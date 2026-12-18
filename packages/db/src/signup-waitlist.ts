import type {
  AdminWaitlistEntry,
  AdminWaitlistInput,
  AdminWaitlistOutput,
} from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";

type Db = Pick<PrismaClient, "signupWaitlistEntry">;

const entry = (row: {
  email: string;
  requestedAt: Date;
  approvedAt: Date | null;
}): AdminWaitlistEntry => ({
  email: row.email,
  requestedAt: row.requestedAt.toISOString(),
  approvedAt: row.approvedAt?.toISOString() ?? null,
});

const select = { email: true, requestedAt: true, approvedAt: true } as const;

/** Waiting people oldest first (first come, first served); approved ones newest approval first. */
export async function listSignupWaitlist(
  prisma: Db,
  input: AdminWaitlistInput,
): Promise<AdminWaitlistOutput> {
  const offset = input.cursor ? Number(input.cursor) : 0;
  const limit = input.limit ?? 50;
  const waiting = input.status === "waiting";
  const where = { approvedAt: waiting ? null : { not: null } };
  const [rows, total] = await Promise.all([
    prisma.signupWaitlistEntry.findMany({
      where,
      select,
      orderBy: waiting
        ? [{ requestedAt: "asc" }, { email: "asc" }]
        : [{ approvedAt: "desc" }, { email: "asc" }],
      skip: offset,
      take: limit,
    }),
    prisma.signupWaitlistEntry.count({ where }),
  ]);
  return {
    items: rows.map(entry),
    total,
    nextCursor: offset + rows.length < total ? String(offset + rows.length) : null,
  };
}

/**
 * Approve an address, adding it when it never joined. `approved` says whether this call made the
 * approval; approving again keeps the first approval and its approver.
 */
export async function approveSignupWaitlist(
  prisma: Db,
  email: string,
  approvedByUserId: string,
): Promise<{ entry: AdminWaitlistEntry; approved: boolean }> {
  const normalized = email.trim().toLowerCase();
  const now = new Date();
  const updated = await prisma.signupWaitlistEntry.updateMany({
    where: { email: normalized, approvedAt: null },
    data: { approvedAt: now, approvedByUserId },
  });
  if (updated.count > 0) {
    const row = await prisma.signupWaitlistEntry.findUniqueOrThrow({
      where: { email: normalized },
      select,
    });
    return { entry: entry(row), approved: true };
  }
  // Already approved, or not on the list yet: an overlapping approval of a new address
  // creates it once, and the later one reads it.
  const row = await prisma.signupWaitlistEntry.upsert({
    where: { email: normalized },
    create: { email: normalized, requestedAt: now, approvedAt: now, approvedByUserId },
    update: {},
    select: { ...select, approvedByUserId: true },
  });
  return {
    entry: entry(row),
    approved:
      row.approvedAt?.getTime() === now.getTime() && row.approvedByUserId === approvedByUserId,
  };
}
