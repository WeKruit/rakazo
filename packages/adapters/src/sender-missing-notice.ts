import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/** A sender read whose result asks support to add a mailbox for this account. */
export function needsSenderNotice(result: unknown): boolean {
  try {
    return JSON.stringify(result ?? null).includes('"missingSender":true');
  } catch {
    return false;
  }
}

/**
 * Tells the deployment's support address, once per account, that an account we set up asked to
 * email candidates without a sending mailbox, so the recruiter is not the one who has to ask.
 */
export async function notifyMissingSender(
  deps: {
    prisma: Pick<PrismaClient, "deploymentSettings" | "externalEffect" | "user">;
    email?: TransactionalEmailProvider;
  },
  run: { id: string; userId: string; spaceId: string },
): Promise<boolean> {
  if (!deps.email) return false;
  try {
    const settings = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { supportEmail: true },
    });
    const to = settings?.supportEmail?.trim();
    if (!to) return false;
    try {
      await deps.prisma.externalEffect.create({
        data: {
          spaceId: run.spaceId,
          runId: run.id,
          kind: "sender_missing_notice",
          status: "completed",
          idempotencyKey: `sender-missing-notice:${run.userId}`,
          request: {},
          result: { to },
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
        return false;
      throw error;
    }
    const user = await deps.prisma.user.findUnique({
      where: { id: run.userId },
      select: { email: true },
    });
    await deps.email.send({
      to,
      subject: "An account needs a sending mailbox",
      text: [
        `${user?.email ?? "An account"} asked to email candidates, but no sending mailbox is assigned to it yet.`,
        "Add ready mailboxes to the pool with deployment.addPoolMailboxes, or assign one with deployment.assignSendingMailbox (docs/deploy/README.md). Its next conversation picks it up.",
      ].join("\n\n"),
    });
    return true;
  } catch (error) {
    getLogger().error("sender missing notice", error);
    return false;
  }
}

/** Below this many unclaimed mailboxes the pool is low: new accounts take one each. */
export const MAILBOX_POOL_LOW = 3;

/**
 * Tells the deployment's support address, at most once a day, that the pool of ready sending
 * mailboxes is running low, so it is refilled before a new account finds it empty. Silent for a
 * deployment that has never pooled a mailbox.
 */
export async function notifyLowMailboxPool(
  deps: {
    prisma: Pick<
      PrismaClient,
      "deploymentSettings" | "externalEffect" | "sendingMailboxAssignment"
    >;
    email?: TransactionalEmailProvider;
  },
  run: { id: string; spaceId: string },
  now = new Date(),
): Promise<boolean> {
  if (!deps.email) return false;
  try {
    const [left, pooled] = await Promise.all([
      deps.prisma.sendingMailboxAssignment.count({ where: { userId: null } }),
      deps.prisma.sendingMailboxAssignment.findFirst({
        where: { pooledAt: { not: null } },
        select: { email: true },
      }),
    ]);
    if (!pooled || left >= MAILBOX_POOL_LOW) return false;
    const settings = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { supportEmail: true },
    });
    const to = settings?.supportEmail?.trim();
    if (!to) return false;
    try {
      await deps.prisma.externalEffect.create({
        data: {
          spaceId: run.spaceId,
          runId: run.id,
          kind: "mailbox_pool_low_notice",
          status: "completed",
          idempotencyKey: `mailbox-pool-low:${now.toISOString().slice(0, 10)}`,
          request: { left },
          result: { to },
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
        return false;
      throw error;
    }
    await deps.email.send({
      to,
      subject: `Sending mailbox pool: ${left} left`,
      text: [
        `${left} ready sending mailbox${left === 1 ? " is" : "es are"} left in the pool. Each new account takes one the first time it emails candidates.`,
        "Buy more ready (pre-warmed) mailboxes in the mail service, then add them with deployment.addPoolMailboxes (docs/deploy/README.md).",
      ].join("\n\n"),
    });
    return true;
  } catch (error) {
    getLogger().error("mailbox pool low notice", error);
    return false;
  }
}
