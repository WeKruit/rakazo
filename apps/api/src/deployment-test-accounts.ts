import type { Auth } from "@rakazo/auth";
import type { PrismaClient } from "@rakazo/db";

/** RFC 2606 reserves example.com, so an address there can never belong to a real person. */
const TEST_DOMAIN = "@example.com";
const BATCH = 25;

export interface IdleTestAccountSweep {
  idleHours: number;
  keepPrefixes: string[];
  dryRun?: boolean;
}

/**
 * The deployment owner removes test accounts that runs left behind, also when the run lost the
 * account's password. Only example.com accounts that are older than the idle window and have had
 * no run or sign-in inside it qualify; the owner's account and accounts holding a sending mailbox
 * never do. Each account goes through the same deletion as a user deleting their own account: the
 * configured `beforeDelete` cleanup, then better-auth's internal adapter (as better-auth's admin
 * `removeUser` does).
 */
export async function removeIdleTestAccounts(
  prisma: PrismaClient,
  auth: Auth,
  ownerUserId: string,
  input: IdleTestAccountSweep,
): Promise<{ removed: string[]; failed: { email: string; error: string }[]; more: boolean }> {
  const cutoff = new Date(Date.now() - input.idleHours * 3_600_000);
  const [owners, mailboxes] = await Promise.all([
    prisma.deploymentSettings.findMany({ select: { ownerUserId: true } }),
    // An account holding a sending mailbox is a fixture the send checks reuse.
    prisma.sendingMailboxAssignment.findMany({
      where: { userId: { not: null } },
      select: { userId: true },
    }),
  ]);
  const protectedIds = [
    ownerUserId,
    ...owners.flatMap((row) => row.ownerUserId ?? []),
    ...mailboxes.flatMap((row) => row.userId ?? []),
  ];
  const candidates = await prisma.user.findMany({
    where: {
      email: { endsWith: TEST_DOMAIN, mode: "insensitive" },
      createdAt: { lt: cutoff },
      id: { notIn: protectedIds },
      NOT: input.keepPrefixes.map((prefix) => ({
        email: { startsWith: prefix, mode: "insensitive" as const },
      })),
    },
    select: {
      id: true,
      email: true,
      name: true,
      emailVerified: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: { createdAt: "asc" },
    take: BATCH * 4,
  });
  const ids = candidates.map((user) => user.id);
  const [runs, sessions] = await Promise.all([
    prisma.run.findMany({
      where: { userId: { in: ids }, updatedAt: { gte: cutoff } },
      select: { userId: true },
      distinct: ["userId"],
    }),
    prisma.session.findMany({
      where: { userId: { in: ids }, updatedAt: { gte: cutoff } },
      select: { userId: true },
      distinct: ["userId"],
    }),
  ]);
  const active = new Set([...runs, ...sessions].map((row) => row.userId));
  const idle = candidates.filter((user) => !active.has(user.id));
  const batch = idle.slice(0, BATCH);
  if (input.dryRun)
    return { removed: batch.map((user) => user.email), failed: [], more: idle.length > BATCH };

  const context = await auth.$context;
  const beforeDelete = context.options.user?.deleteUser?.beforeDelete;
  const removed: string[] = [];
  const failed: { email: string; error: string }[] = [];
  for (const user of batch) {
    try {
      await beforeDelete?.({ ...user, image: null });
      await context.internalAdapter.deleteUser(user.id);
      removed.push(user.email);
    } catch (error) {
      failed.push({
        email: user.email,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { removed, failed, more: idle.length > BATCH || candidates.length === BATCH * 4 };
}
