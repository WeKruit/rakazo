import type { JobPublisher } from "@rakazo/adapter-kit";
import { mailboxOrderJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { FREE_ADDRESS_PACK, openingAddressStates, requestFreeAddress } from "./mailbox-orders.js";

/**
 * An account that holds no sending address after the ready pool gave it none gets a new address
 * opened under its own name (maintainer 2026-12-20 18:48: addresses stay bound to their account;
 * when the pool is empty, open new ones within the spend caps). The order runs as the existing
 * `mailbox.order` job; this only records the request. True when this call recorded it.
 */
export async function openAddressWhenPoolEmpty(
  prisma: Pick<PrismaClient, "sendingMailboxAssignment" | "user" | "accountMailboxOrder">,
  userId: string,
): Promise<boolean> {
  if (await prisma.sendingMailboxAssignment.count({ where: { userId } })) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  const [firstName = "", ...rest] = (user?.name ?? "").trim().split(/\s+/);
  return requestFreeAddress(prisma, userId, { firstName, lastName: rest.join(" ") });
}

/** Every account whose new address is still being opened has its order job queued again. */
export async function queueOpeningAddresses(
  prisma: Pick<PrismaClient, "accountMailboxOrder">,
  jobs: Pick<JobPublisher, "enqueue">,
): Promise<number> {
  const opening = await prisma.accountMailboxOrder.findMany({
    where: { pack: FREE_ADDRESS_PACK, status: { in: openingAddressStates } },
    select: { userId: true },
  });
  await Promise.all(opening.map(({ userId }) => jobs.enqueue(mailboxOrderJob(userId, new Date()))));
  return opening.length;
}
