import type { PrismaClient } from "@rakazo/db";
import { MAILBOXES_PER_PACK } from "@rakazo/domain/accounts";
import { getLogger } from "@rakazo/logging";
import type { InstantlyRest } from "./instantly-native-writes.js";
import { writeOutcomeUnknown } from "./send-outcome.js";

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
  /**
   * Only quotes: the shared stage shares production's mail-service workspace, and production
   * places real orders only once the deployment turns them on.
   */
  simulate: boolean;
  /** Our domains to open, in order, once every ordered one is full (free addresses only). */
  ownDomains?: string[];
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
    where: { userId, pack: { gt: FREE_ADDRESS_PACK }, status: { not: "released" } },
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
    prisma.accountMailboxOrder.count({
      where: { userId, pack: { gt: FREE_ADDRESS_PACK }, status: { not: "released" } },
    }),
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

export type OrderedAccount = {
  email: string;
  domain: string;
  emailProvider: number;
  displayName: string;
};
/** Every address the mail service set up for us, with its domain (cancelled ones left out). */
export async function orderedAccounts(rest: InstantlyRest) {
  const items: OrderedAccount[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < 100; page++) {
    const result = await rest(
      "GET",
      `/dfy-email-account-orders/accounts?limit=100${cursor ? `&starting_after=${encodeURIComponent(cursor)}` : ""}`,
    );
    if (!Array.isArray(result.items)) throw new Error("The sending domains could not be checked.");
    for (const raw of result.items) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;
      if (
        !row.timestamp_cancelled &&
        typeof row.email === "string" &&
        typeof row.domain === "string" &&
        typeof row.email_provider === "number" &&
        [1, 2, 3].includes(row.email_provider)
      )
        items.push({
          email: row.email.toLowerCase(),
          domain: row.domain.toLowerCase(),
          emailProvider: Number(row.email_provider),
          displayName: [row.first_name, row.last_name]
            .filter((part) => typeof part === "string" && part.trim())
            .join(" "),
        });
    }
    if (!result.next_starting_after) return items;
    if (typeof result.next_starting_after !== "string" || seen.has(result.next_starting_after))
      throw new Error("The sending domains could not be checked completely.");
    cursor = result.next_starting_after;
    seen.add(cursor);
  }
  throw new Error("The sending domains could not be checked completely.");
}

/** The order row of an account's one free sending address (paid packs are 1, 2, ...). */
export const FREE_ADDRESS_PACK = 0;
export const openingAddressStates = ["pending", "ordering", "ordered"];

export async function freeOrderFor(prisma: Pick<PrismaClient, "accountMailboxOrder">, userId: string) {
  return prisma.accountMailboxOrder.findUnique({
    where: { userId_pack: { userId, pack: FREE_ADDRESS_PACK } },
    select: { status: true, email: true, createdAt: true },
  });
}

/** Google holds at most this many addresses on one domain. */
const ADDRESSES_PER_DOMAIN = 5;
const UNVERIFIED_ORDER = "The sending address order is unverified.";

/** The local part for a recruiter's names: `first.last`, ASCII letters and digits only. */
export function addressLocalPart(firstName: string, lastName: string): string {
  const part = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  return [part(firstName), part(lastName)].filter(Boolean).join(".") || "recruiter";
}

/**
 * The account's free address (docs/superpowers/plans/2026-12-13-free-sending-address.md): places
 * the one order on one of our domains with room, else on the next of our domains to open, then
 * assigns the address once the mail service lists it. True while it should be looked at again.
 */
async function fulfilFreeAddress(deps: Deps, userId: string): Promise<boolean> {
  const { prisma, rest } = deps;
  const now = deps.now ?? (() => new Date());
  const where = { userId_pack: { userId, pack: FREE_ADDRESS_PACK } };
  const order = await prisma.accountMailboxOrder.findUnique({ where });
  if (!order) return false;
  const fail = (error: string) =>
    prisma.accountMailboxOrder.updateMany({
      where: {
        userId,
        pack: FREE_ADDRESS_PACK,
        status: { in: openingAddressStates },
      },
      data: { status: "failed", error },
    });
  const displayName = [order.firstName, order.lastName].filter(Boolean).join(" ");

  if (order.status === "pending") {
    const accounts = await orderedAccounts(rest);
    const byDomain = new Map<string, OrderedAccount[]>();
    for (const account of accounts)
      byDomain.set(account.domain, [...(byDomain.get(account.domain) ?? []), account]);
    // Addresses other free claims are taking but the mail service does not list yet.
    const claimed = await prisma.accountMailboxOrder.findMany({
      where: {
        pack: FREE_ADDRESS_PACK,
        email: { not: null },
        status: { in: ["ordering", "ordered"] },
      },
      select: { email: true },
    });
    const taken = new Set([
      ...accounts.map((account) => account.email),
      ...claimed.flatMap((row) => (row.email ? [row.email] : [])),
    ]);
    const used = (domain: string) =>
      (byDomain.get(domain)?.length ?? 0) +
      claimed.filter((row) => row.email?.endsWith(`@${domain}`)).length;
    const roomy = [...byDomain.entries()]
      .filter(
        ([domain, rows]) =>
          used(domain) < ADDRESSES_PER_DOMAIN &&
          [1, 2].includes(rows[0]!.emailProvider) &&
          rows.every((row) => row.emailProvider === rows[0]!.emailProvider),
      )
      .map(([domain, rows]) => ({ domain, provider: rows[0]!.emailProvider, opens: false }));
    let target = roomy.sort((a, b) => a.domain.localeCompare(b.domain))[0];
    // A domain another claim is opening takes its next addresses once the mail service lists it.
    const opening = claimed.some((row) => row.email && !byDomain.has(row.email.split("@")[1]!));
    if (!target && opening) return true;
    if (!target) {
      const candidates = (deps.ownDomains ?? [])
        .map((domain) => domain.trim().toLowerCase())
        .filter((domain) => domain && !byDomain.has(domain));
      if (candidates.length) {
        const checked = await rest("POST", "/dfy-email-account-orders/domains/check", {
          domains: candidates,
        });
        const available = new Set(
          (Array.isArray(checked.results) ? checked.results : []).flatMap((row) => {
            const result = row as { domain?: unknown; available?: unknown };
            return result.available === true && typeof result.domain === "string"
              ? [result.domain.toLowerCase()]
              : [];
          }),
        );
        const domain = candidates.find((candidate) => available.has(candidate));
        // Google Workspace, as on every domain of ours.
        if (domain) target = { domain, provider: 1, opens: true };
      }
    }
    if (!target) {
      await fail("No sending domain of ours has room, and none is set to open.");
      return false;
    }
    const local = addressLocalPart(order.firstName ?? "", order.lastName ?? "");
    let email = `${local}@${target.domain}`;
    for (let n = 2; taken.has(email); n++) email = `${local}${n}@${target.domain}`;
    let claimedRow: { count: number };
    try {
      claimedRow = await prisma.accountMailboxOrder.updateMany({
        where: { userId, pack: FREE_ADDRESS_PACK, status: "pending" },
        data: { status: "ordering", email },
      });
    } catch (error) {
      // Another account took the same address a moment ago: pick again on the next run.
      if (isUniqueViolation(error)) return true;
      throw error;
    }
    if (!claimedRow.count) return true;
    let result: { status: string; error?: string; orderedAt?: Date };
    try {
      const placed = await rest("POST", "/dfy-email-account-orders", {
        order_type: target.opens ? "dfy" : "extra_accounts",
        items: [
          {
            domain: target.domain,
            email_provider: target.provider,
            accounts: [
              {
                email_address_prefix: email.split("@")[0],
                first_name: order.firstName ?? "",
                last_name: order.lastName ?? "",
              },
            ],
          },
        ],
        simulation: deps.simulate,
      });
      if (placed.order_is_valid === true && deps.simulate)
        result = { status: "simulated", orderedAt: now() };
      else if (placed.order_is_valid === true && placed.order_placed === true)
        result = { status: "ordered", orderedAt: now() };
      else if (
        deps.simulate ||
        placed.order_placed === false ||
        (placed.order_is_valid === false && placed.order_placed !== true)
      )
        result = {
          status: "failed",
          error: placed.order_is_valid === true
            ? "The order was not placed."
            : `The order was refused: ${String(placed.order_error ?? "invalid")}.`,
        };
      else result = { status: "ordering", error: UNVERIFIED_ORDER };
    } catch (error) {
      result =
        !deps.simulate && writeOutcomeUnknown(error)
          ? { status: "ordering", error: UNVERIFIED_ORDER }
          : { status: "failed", error: String(error).slice(0, 500) };
    }
    await prisma.accountMailboxOrder.updateMany({
      where: { userId, pack: FREE_ADDRESS_PACK, status: "ordering" },
      data: { error: null, ...result },
    });
    return result.status === "ordered" || result.status === "ordering";
  }

  // A restart can lose the POST receipt. Only read back the address already claimed.
  if (order.status === "ordering" && order.email && !deps.simulate) {
    const observed = await orderedAccounts(rest);
    if (!observed.some((row) => row.email === order.email && row.displayName === displayName)) {
      if (!order.error)
        await prisma.accountMailboxOrder.updateMany({
          where: { userId, pack: FREE_ADDRESS_PACK, status: "ordering", error: null },
          data: { error: UNVERIFIED_ORDER },
        });
      return true;
    }
    const verified = await prisma.accountMailboxOrder.updateMany({
      where: { userId, pack: FREE_ADDRESS_PACK, status: "ordering", email: order.email },
      data: { status: "ordered", orderedAt: now(), error: null },
    });
    if (!verified.count) return true;
  } else if (order.status !== "ordered") return false;

  if (order.email) {
    let listed = false;
    try {
      const account = await rest("GET", `/accounts/${encodeURIComponent(order.email)}`);
      listed = typeof account.email === "string" && account.email.toLowerCase() === order.email;
    } catch (error) {
      if ((error as { status?: unknown } | null)?.status !== 404) throw error;
    }
    if (listed) {
      const current = await prisma.accountMailboxOrder.findUnique({ where });
      if (current?.status !== "ordered" || current.email !== order.email) return false;
      await prisma.sendingMailboxAssignment.createMany({
        data: [{ email: order.email, userId, displayName, assignedByUserId: userId }],
        skipDuplicates: true,
      });
      const held = await prisma.sendingMailboxAssignment.count({
        where: { userId, email: order.email },
      });
      if (held)
        await prisma.accountMailboxOrder.updateMany({
          where: { ...where.userId_pack, status: "ordered", email: order.email },
          data: { status: "delivered", deliveredAt: now() },
        });
      else await fail("The address is held by another account.");
      return false;
    }
    if (now().getTime() - (order.orderedAt ?? now()).getTime() > DELIVERY_GIVE_UP_MS) {
      await fail("The address did not arrive.");
      return false;
    }
    return true;
  }
  return false;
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
  let later = await fulfilFreeAddress(deps, userId);
  const packs = await paidPacks(prisma, userId);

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

/** The account's request for its free address, as the recruiter sees it; null before one. */
export async function freeAddressRequest(
  prisma: Pick<PrismaClient, "accountMailboxOrder" | "sendingMailboxAssignment">,
  userId: string,
): Promise<{
  state: "setting_up" | "ready" | "failed";
  email: string | null;
  addresses: string[];
} | null> {
  const order = await freeOrderFor(prisma, userId);
  if (!order) return null;
  const state =
    order.status === "delivered"
      ? "ready"
      : order.status === "failed" || order.status === "released"
        ? "failed"
        : "setting_up";
  // Every address the account holds once it is ready, so a claim that gave several shows them all.
  const addresses =
    state === "ready"
      ? (
          await prisma.sendingMailboxAssignment.findMany({
            where: { userId },
            orderBy: [{ createdAt: "asc" }, { email: "asc" }],
            select: { email: true },
          })
        ).map((row) => row.email)
      : [];
  return { state, email: order.email, addresses };
}

/**
 * Records the account's one free address request; the primary key (account, pack 0) refuses a
 * second. True when this call made it (the caller then starts the order job).
 */
export async function requestFreeAddress(
  prisma: Pick<PrismaClient, "accountMailboxOrder">,
  userId: string,
  names: { firstName: string; lastName: string },
): Promise<boolean> {
  const made = await prisma.accountMailboxOrder.createMany({
    data: [
      { userId, pack: FREE_ADDRESS_PACK, firstName: names.firstName, lastName: names.lastName },
    ],
    skipDuplicates: true,
  });
  return made.count === 1;
}

/** The free address request was met from the ready pool: it records the first address given. */
export async function freeAddressFromPool(
  prisma: Pick<PrismaClient, "accountMailboxOrder">,
  userId: string,
  email: string,
  now = new Date(),
) {
  await prisma.accountMailboxOrder.updateMany({
    where: { userId, pack: FREE_ADDRESS_PACK, status: "pending" },
    data: { status: "delivered", email, deliveredAt: now },
  });
}
