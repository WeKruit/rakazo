import type { PrismaClient } from "@rakazo/db";
import { MAILBOXES_PER_PACK } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { InstantlyRest } from "./instantly-native-writes.js";

/** How long to wait between looks for an order's mailboxes, and for how long at most. */
const DELIVERY_CHECK_MS = 10 * 60 * 1000;
const DELIVERY_GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;

type Deps = {
  prisma: Pick<
    PrismaClient,
    "accountMailboxPurchase" | "accountMailboxOrder" | "sendingMailboxAssignment"
  >;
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

/** Orders that hold mailboxes, or soon will: a pack beyond the paid ones gives them back. */
const HELD = ["ordering", "ordered", "simulated", "delivered"];

/**
 * True while the account has paid for a pack with no live order, or holds an order for a pack it
 * no longer pays for.
 */
export async function mailboxOrderDue(
  prisma: Pick<PrismaClient, "accountMailboxPurchase" | "accountMailboxOrder">,
  userId: string,
): Promise<boolean> {
  const packs = await paidPacks(prisma, userId);
  const [live, unpaid] = await Promise.all([
    prisma.accountMailboxOrder.count({
      where: { userId, pack: { lte: packs }, status: { not: "released" } },
    }),
    prisma.accountMailboxOrder.count({
      where: { userId, pack: { gt: packs }, status: { in: HELD } },
    }),
  ]);
  return live < packs || unpaid > 0;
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

/**
 * Places the orders an account paid for, one pre-warmed domain per pack, and assigns it the
 * mailboxes each order delivers (docs/superpowers/plans/2026-12-07-mailbox-purchase.md). Each pack
 * is a row claimed before its order is sent, so a retried job never orders a pack twice; a pack
 * left mid-order or failed is not retried but left for the operator. A pack the account stopped
 * paying for gives its mailboxes back and is marked released, for the operator to cancel with the
 * mail service. Returns when to look again for mailboxes still on their way, or null.
 */
export async function fulfilMailboxOrders(deps: Deps, userId: string): Promise<Date | null> {
  const { prisma, rest } = deps;
  const now = deps.now ?? (() => new Date());
  const packs = await paidPacks(prisma, userId);

  const unpaid = await prisma.accountMailboxOrder.findMany({
    where: { userId, pack: { gt: packs }, status: { in: HELD } },
  });
  for (const order of unpaid) {
    if (order.domain)
      await prisma.sendingMailboxAssignment.deleteMany({
        where: { userId, email: { endsWith: `@${order.domain}` } },
      });
    await prisma.accountMailboxOrder.update({
      where: { userId_pack: { userId, pack: order.pack } },
      data: { status: "released" },
    });
  }

  if (packs > 0) {
    // A pack paid for again after it was given back is a new order on a new domain.
    await prisma.accountMailboxOrder.updateMany({
      where: { userId, pack: { lte: packs }, status: "released" },
      data: { status: "pending", domain: null, error: null, orderedAt: null, deliveredAt: null },
    });
    await prisma.accountMailboxOrder.createMany({
      data: Array.from({ length: packs }, (_, index) => ({ userId, pack: index + 1 })),
      skipDuplicates: true,
    });
  }

  const pending = await prisma.accountMailboxOrder.findMany({
    where: { userId, status: "pending", pack: { lte: packs } },
    orderBy: { pack: "asc" },
  });
  for (const order of pending) {
    const list = await rest("POST", "/dfy-email-account-orders/domains/pre-warmed-up-list", {
      extensions: ["com"],
    });
    const taken = new Set(
      (
        await prisma.accountMailboxOrder.findMany({
          where: { domain: { in: domainsOf(list) } },
          select: { domain: true },
        })
      ).map((row) => row.domain),
    );
    const domain = domainsOf(list).find((candidate) => !taken.has(candidate));
    if (!domain) {
      await prisma.accountMailboxOrder.update({
        where: { userId_pack: { userId, pack: order.pack } },
        data: { status: "failed", error: "No pre-warmed domain is available." },
      });
      continue;
    }
    const claimed = await prisma.accountMailboxOrder.updateMany({
      where: { userId, pack: order.pack, status: "pending" },
      data: { status: "ordering", domain },
    });
    if (!claimed.count) continue;
    try {
      const result = await rest("POST", "/dfy-email-account-orders", {
        order_type: "pre_warmed_up",
        items: [{ domain }],
        simulation: deps.simulate,
      });
      const placed = result.order_placed === true;
      await prisma.accountMailboxOrder.update({
        where: { userId_pack: { userId, pack: order.pack } },
        data: deps.simulate
          ? { status: "simulated", orderedAt: now() }
          : placed
            ? { status: "ordered", orderedAt: now() }
            : { status: "failed", error: "The order was not placed." },
      });
    } catch (error) {
      getLogger().error("mailbox order failed", { userId, pack: order.pack, error: String(error) });
      await prisma.accountMailboxOrder.update({
        where: { userId_pack: { userId, pack: order.pack } },
        data: { status: "failed", error: String(error).slice(0, 500) },
      });
    }
  }

  const waiting = await prisma.accountMailboxOrder.findMany({
    where: { userId, status: "ordered" },
  });
  let later = false;
  for (const order of waiting) {
    const domain = order.domain!;
    const page = await rest(
      "GET",
      `/accounts?limit=100&search=${encodeURIComponent(`@${domain}`)}`,
    );
    const delivered = accountsOf(page).filter((account) => account.email.endsWith(`@${domain}`));
    if (delivered.length)
      await prisma.sendingMailboxAssignment.createMany({
        data: delivered.map((account) => ({
          email: account.email,
          userId,
          displayName: account.displayName,
          assignedByUserId: userId,
        })),
        skipDuplicates: true,
      });
    if (delivered.length >= MAILBOXES_PER_PACK) {
      await prisma.accountMailboxOrder.update({
        where: { userId_pack: { userId, pack: order.pack } },
        data: { status: "delivered", deliveredAt: now() },
      });
    } else if (now().getTime() - (order.orderedAt ?? now()).getTime() > DELIVERY_GIVE_UP_MS) {
      await prisma.accountMailboxOrder.update({
        where: { userId_pack: { userId, pack: order.pack } },
        data: { status: "failed", error: `Only ${delivered.length} mailboxes arrived.` },
      });
    } else later = true;
  }
  return later ? new Date(now().getTime() + DELIVERY_CHECK_MS) : null;
}
