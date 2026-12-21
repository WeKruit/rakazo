import { ORPCError } from "@orpc/server";
import type {
  BackgroundJob,
  BillingOneTimePrice,
  BillingPrice,
  BillingProvider,
} from "@rakazo/adapter-kit";
import { mailboxOrderJob } from "@rakazo/adapter-kit";
import { mailboxOrderDue } from "@rakazo/adapters";
import type { Actor, MailboxPurchaseStatus } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createMailboxPurchase, hasBillingAccess, mailboxPurchaseForUser, syncMailboxPurchase } from "@rakazo/domain/billing"
import { MAILBOXES_PER_PACK } from "@rakazo/domain/accounts";
import { getLogger } from "@rakazo/logging";
import { BILLING_RETURN_PATH } from "./billing.js";

const PRICE_CACHE_MS = 60 * 60 * 1000;

/**
 * Extra sending mailboxes an account pays for (docs/superpowers/plans/2026-12-07-mailbox-purchase.md):
 * packs of five on one new domain, a quantity on the pack price plus the one-time setup price per
 * pack bought, on the account's own billing customer. The plan read adds the paid mailboxes to the
 * account's limit; a paid pack the account has no order for yet starts the order job.
 */
export interface MailboxBillingService {
  status(actor: Actor): Promise<MailboxPurchaseStatus>;
  /** Raises the account's packs to `packs` in all; fewer packs go through the billing portal. */
  buy(actor: Actor, packs: number): Promise<{ url: string | null; packs: number }>;
  manage(actor: Actor): Promise<{ url: string }>;
  /** Re-reads the customer's mailbox subscription; false for a customer that is not one of ours. */
  sync(customerId: string): Promise<boolean>;
  syncForActor(actor: Actor): Promise<void>;
}

export function createMailboxBillingService(deps: {
  prisma: PrismaClient;
  provider: BillingProvider;
  /** The pack price; a subscription to another price is not a mailbox purchase. */
  priceId: string;
  /** Charged once per pack bought (its domain); none when unset. */
  setupPriceId?: string;
  jobs: { enqueue(job: BackgroundJob): Promise<void> };
  webOrigin: string;
}): MailboxBillingService {
  const { prisma, provider } = deps;
  const settingsUrl = `${deps.webOrigin}/app?settings=usage`;
  let cachedPrice: { value: BillingPrice; expiresAt: number } | undefined;
  let cachedSetupPrice: { value: BillingOneTimePrice; expiresAt: number } | undefined;

  async function setupPrice(): Promise<BillingOneTimePrice | null> {
    if (!deps.setupPriceId) return null;
    if (cachedSetupPrice && cachedSetupPrice.expiresAt > Date.now()) return cachedSetupPrice.value;
    try {
      const value = await provider.getOneTimePrice(deps.setupPriceId);
      cachedSetupPrice = { value, expiresAt: Date.now() + PRICE_CACHE_MS };
      return value;
    } catch (error) {
      getLogger().error("mailbox setup price lookup failed", error);
      return null;
    }
  }

  const setupItem = (quantity: number) =>
    deps.setupPriceId && quantity > 0 ? { priceId: deps.setupPriceId, quantity } : undefined;

  async function price(): Promise<BillingPrice | null> {
    if (cachedPrice && cachedPrice.expiresAt > Date.now()) return cachedPrice.value;
    try {
      const value = await provider.getPrice();
      cachedPrice = { value, expiresAt: Date.now() + PRICE_CACHE_MS };
      return value;
    } catch (error) {
      getLogger().error("mailbox price lookup failed", error);
      return null;
    }
  }

  async function sync(customerId: string) {
    const ours = await syncMailboxPurchase(prisma, customerId, deps.priceId, () =>
      provider.getCustomerSubscription(customerId),
    );
    if (!ours) return false;
    const purchase = await prisma.accountMailboxPurchase.findUnique({
      where: { customerId },
      select: { userId: true },
    });
    if (purchase && (await mailboxOrderDue(prisma, purchase.userId)))
      await deps.jobs.enqueue(mailboxOrderJob(purchase.userId));
    return true;
  }

  return {
    async status(actor) {
      const [purchase, currentPrice, currentSetupPrice] = await Promise.all([
        mailboxPurchaseForUser(prisma, actor.userId),
        price(),
        setupPrice(),
      ]);
      const active = hasBillingAccess(purchase?.status ?? null);
      const quantity = active ? (purchase?.quantity ?? 0) : 0;
      return {
        enabled: true,
        price: currentPrice,
        setupPrice: currentSetupPrice,
        mailboxesPerPack: MAILBOXES_PER_PACK,
        packs: Math.floor(quantity / MAILBOXES_PER_PACK),
        quantity,
        state: (purchase?.status ?? "none") as MailboxPurchaseStatus["state"],
        currentPeriodEndsAt: purchase?.currentPeriodEndsAt?.toISOString() ?? null,
        cancelAtPeriodEnd: purchase?.cancelAtPeriodEnd ?? false,
        hasCustomer: Boolean(purchase),
      };
    },

    async buy(actor, packs) {
      let purchase = await mailboxPurchaseForUser(prisma, actor.userId);
      if (purchase) {
        // Decide from the provider, not a snapshot a missed webhook may have left stale.
        await sync(purchase.customerId);
        purchase = await mailboxPurchaseForUser(prisma, actor.userId);
      }
      if (
        purchase?.subscriptionItemId &&
        purchase.subscriptionId &&
        hasBillingAccess(purchase.status)
      ) {
        // A paying account adds packs: the prorated packs and each new domain are charged now, and
        // the order starts once the payment went through.
        const current = Math.floor(purchase.quantity / MAILBOXES_PER_PACK);
        if (packs <= current)
          throw new ORPCError("BAD_REQUEST", { message: "Fewer packs are changed in billing" });
        // Claim the change on the count just read, so a second click or tab charges no second
        // domain fee; the sync below puts back what the provider really holds.
        const claimed = await prisma.accountMailboxPurchase.updateMany({
          where: { userId: actor.userId, quantity: purchase.quantity },
          data: { quantity: packs * MAILBOXES_PER_PACK },
        });
        if (!claimed.count)
          throw new ORPCError("CONFLICT", { message: "The packs are already being changed" });
        try {
          await provider.updateSeats(purchase.subscriptionItemId, packs, {
            subscriptionId: purchase.subscriptionId,
            oneTime: setupItem(packs - current),
          });
        } finally {
          await sync(purchase.customerId);
        }
        return { url: null, packs };
      }
      if (!purchase) {
        const { customerId } = await provider.createCustomer({
          email: actor.email,
          userId: actor.userId,
        });
        purchase = await createMailboxPurchase(prisma, { userId: actor.userId, customerId });
      }
      const { url } = await provider.createCheckout({
        customerId: purchase.customerId,
        seats: packs,
        oneTime: setupItem(packs),
        successUrl: `${deps.webOrigin}${BILLING_RETURN_PATH}?next=usage`,
        cancelUrl: settingsUrl,
      });
      return { url, packs };
    },

    async manage(actor) {
      const purchase = await mailboxPurchaseForUser(prisma, actor.userId);
      if (!purchase) throw new ORPCError("NOT_FOUND", { message: "No mailbox purchase" });
      return provider.createPortal({ customerId: purchase.customerId, returnUrl: settingsUrl });
    },

    sync,

    async syncForActor(actor) {
      const purchase = await mailboxPurchaseForUser(prisma, actor.userId);
      if (purchase) await sync(purchase.customerId);
    },
  };
}
