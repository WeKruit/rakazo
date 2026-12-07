import type { PrismaClient } from "@rakazo/db";
import { MAILBOXES_PER_PACK } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { InstantlyRest } from "./instantly-native-writes.js";

/** How long to wait between looks for an order's mailboxes, and for how long at most. */
const DELIVERY_CHECK_MS = 10 * 60 * 1000;
const DELIVERY_GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;

type Prisma = Pick<
  PrismaClient,
  | "accountMailboxPurchase"
  | "accountMailboxOrder"
  | "sendingMailboxAssignment"
  | "recruitingSendingMailbox"
>;

type Deps = {
  prisma: Prisma;
  rest: InstantlyRest;
  /** The shared stage shares production's mail-service workspace: it only asks for quotes. */
  simulate: boolean;
  now?: () => Date;
};

/** Packs the account pays for now: the paid mailboxes (packs × 5) while the subscription grants access. */
export async function paidPacks(
  prisma: Pick<PrismaClient, "accountMailboxPurchase">,
  userId: string,
): Promise<number> {
  const purchase = await prisma.accountMailboxPurchase.findUnique({
    where: { userId },
    select: { quantity: true, status: true },
  });
  if (!purchase || !["trialing", "active", "past_due"].includes(purchase.status ?? "")) return 0;
  return Math.floor(purchase.quantity / MAILBOXES_PER_PACK);
}

/**
 * The account's live orders, oldest first: one per paid pack. A released order stays as history
 * (its domain is what the operator cancels with the mail service) and a new pack gets a new row.
 */
function liveOrders(prisma: Pick<PrismaClient, "accountMailboxOrder">, userId: string) {
  return prisma.accountMailboxOrder.findMany({
    where: { userId, status: { not: "released" } },
    orderBy: { pack: "asc" },
  });
}

/** True while the account's live orders differ from the packs it pays for. */
export async function mailboxOrderDue(
  prisma: Pick<PrismaClient, "accountMailboxPurchase" | "accountMailboxOrder">,
  userId: string,
): Promise<boolean> {
  const [packs, live] = await Promise.all([
    paidPacks(prisma, userId),
    prisma.accountMailboxOrder.count({ where: { userId, status: { not: "released" } } }),
  ]);
  return live !== packs;
}

/** Paid mailboxes the account holds now: those on the domains of its live orders. */
export async function paidMailboxesHeld(
  prisma: Pick<PrismaClient, "accountMailboxOrder" | "sendingMailboxAssignment">,
  userId: string,
): Promise<number> {
  const domains = (await liveOrders(prisma, userId)).flatMap((order) =>
    order.domain ? [order.domain] : [],
  );
  if (!domains.length) return 0;
  return prisma.sendingMailboxAssignment.count({
    where: { userId, OR: domains.map((domain) => ({ email: { endsWith: `@${domain}` } })) },
  });
}

function domainsOf(list: Record<string, unknown>): string[] {
  const plain = Array.isArray(list.domains) ? list.domains : [];
  return plain.filter((domain): domain is string => typeof domain === "string");
}

function accountsOf(page: Record<string, unknown>) {
  return (Array.isArray(page.items) ? page.items : []).flatMap((item) => {
    const row = item as Record<string, unknown>;
    if (typeof row.email !== "string") return [];
    const name = [row.first_name, row.last_name]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" ");
    return [{ email: row.email.trim().toLowerCase(), displayName: name }];
  });
}

function isUniqueViolation(error: unknown) {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/**
 * Places the orders an account paid for, one pre-warmed domain per pack, and assigns it the
 * mailboxes each order delivers (docs/superpowers/plans/2026-12-07-mailbox-purchase.md). Each
 * order is a row claimed before it is sent, so a retried job never orders a pack twice; an order
 * left mid-way or failed is not retried but left for the operator. An order beyond the paid packs
 * gives its mailboxes back and is marked released, for the operator to cancel with the mail
 * service. Returns when to look again, or null.
 */
export async function fulfilMailboxOrders(deps: Deps, userId: string): Promise<Date | null> {
  const { prisma, rest } = deps;
  const now = deps.now ?? (() => new Date());
  const packs = await paidPacks(prisma, userId);
  let later = false;

  const live = await liveOrders(prisma, userId);
  for (const order of live.slice(packs).reverse()) {
    if (order.domain) {
      const domain = { endsWith: `@${order.domain}` };
      await prisma.sendingMailboxAssignment.deleteMany({ where: { userId, email: domain } });
      await prisma.recruitingSendingMailbox.deleteMany({ where: { userId, email: domain } });
    }
    await prisma.accountMailboxOrder.update({
      where: { userId_pack: { userId, pack: order.pack } },
      data: { status: "released" },
    });
  }
  if (live.length < packs) {
    // Numbers follow the newest row, so two runs at once compute the same rows and one is skipped.
    const last = await prisma.accountMailboxOrder.findFirst({
      where: { userId },
      orderBy: { pack: "desc" },
      select: { pack: true },
    });
    const next = (last?.pack ?? 0) + 1;
    await prisma.accountMailboxOrder.createMany({
      data: Array.from({ length: packs - live.length }, (_, index) => ({
        userId,
        pack: next + index,
      })),
      skipDuplicates: true,
    });
  }

  const pending = (await liveOrders(prisma, userId)).filter((order) => order.status === "pending");
  for (const order of pending) {
    const listed = domainsOf(
      await rest("POST", "/dfy-email-account-orders/domains/pre-warmed-up-list", {
        extensions: ["com"],
      }),
    );
    const taken = new Set(
      (
        await prisma.accountMailboxOrder.findMany({
          where: { domain: { in: listed } },
          select: { domain: true },
        })
      ).map((row) => row.domain),
    );
    const domain = listed.find((candidate) => !taken.has(candidate));
    if (!domain) {
      await prisma.accountMailboxOrder.updateMany({
        where: { userId, pack: order.pack, status: "pending" },
        data: { status: "failed", error: "No pre-warmed domain is available." },
      });
      continue;
    }
    let claimed: { count: number };
    try {
      claimed = await prisma.accountMailboxOrder.updateMany({
        where: { userId, pack: order.pack, status: "pending" },
        data: { status: "ordering", domain },
      });
    } catch (error) {
      // Another account claimed the same listed domain a moment ago: pick again on the next run.
      if (!isUniqueViolation(error)) throw error;
      later = true;
      continue;
    }
    if (!claimed.count) continue;
    let result: { status: string; error?: string; orderedAt?: Date };
    try {
      const placed = await rest("POST", "/dfy-email-account-orders", {
        order_type: "pre_warmed_up",
        items: [{ domain }],
        simulation: deps.simulate,
      });
      result = deps.simulate
        ? { status: "simulated", orderedAt: now() }
        : placed.order_placed === true
          ? { status: "ordered", orderedAt: now() }
          : { status: "failed", error: "The order was not placed." };
    } catch (error) {
      getLogger().error("mailbox order failed", { userId, pack: order.pack, error: String(error) });
      result = { status: "failed", error: String(error).slice(0, 500) };
    }
    // A run that released this pack meanwhile keeps it released.
    await prisma.accountMailboxOrder.updateMany({
      where: { userId, pack: order.pack, status: "ordering" },
      data: result,
    });
  }

  const waiting = (await liveOrders(prisma, userId)).filter((order) => order.status === "ordered");
  for (const order of waiting) {
    const domain = order.domain!;
    const page = await rest(
      "GET",
      `/accounts?limit=100&search=${encodeURIComponent(`@${domain}`)}`,
    );
    const arrived = accountsOf(page).filter((account) => account.email.endsWith(`@${domain}`));
    if (arrived.length)
      await prisma.sendingMailboxAssignment.createMany({
        data: arrived.map((account) => ({
          email: account.email,
          userId,
          displayName: account.displayName,
          assignedByUserId: userId,
        })),
        skipDuplicates: true,
      });
    // Count what the account holds, not what arrived: an address already held elsewhere is not its.
    const held = await prisma.sendingMailboxAssignment.count({
      where: { userId, email: { endsWith: `@${domain}` } },
    });
    if (held >= MAILBOXES_PER_PACK) {
      await prisma.accountMailboxOrder.updateMany({
        where: { userId, pack: order.pack, status: "ordered" },
        data: { status: "delivered", deliveredAt: now() },
      });
    } else if (now().getTime() - (order.orderedAt ?? now()).getTime() > DELIVERY_GIVE_UP_MS) {
      await prisma.accountMailboxOrder.updateMany({
        where: { userId, pack: order.pack, status: "ordered" },
        data: { status: "failed", error: `Only ${held} mailboxes arrived.` },
      });
    } else later = true;
  }
  return later ? new Date(now().getTime() + DELIVERY_CHECK_MS) : null;
}
