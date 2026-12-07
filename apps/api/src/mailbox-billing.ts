import { ORPCError } from "@orpc/server";
import type { BillingPrice, BillingProvider } from "@rakazo/adapter-kit";
import type { Actor, MailboxPurchaseStatus } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  createMailboxPurchase,
  hasBillingAccess,
  mailboxPurchaseForUser,
  syncMailboxPurchase,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { BILLING_RETURN_PATH } from "./billing.js";

const PRICE_CACHE_MS = 60 * 60 * 1000;

/**
 * Extra sending mailboxes an account pays for (docs/superpowers/plans/2026-12-07-mailbox-purchase.md):
 * one quantity on the mailbox price, on the account's own billing customer. The plan read adds the
 * paid quantity to the account's mailbox limit; delivery happens on the account's mail actions.
 */
export interface MailboxBillingService {
  status(actor: Actor): Promise<MailboxPurchaseStatus>;
  buy(actor: Actor, quantity: number): Promise<{ url: string | null; quantity: number }>;
  manage(actor: Actor): Promise<{ url: string }>;
  /** Re-reads the customer's mailbox subscription; false for a customer that is not one of ours. */
  sync(customerId: string): Promise<boolean>;
  syncForActor(actor: Actor): Promise<void>;
}

export function createMailboxBillingService(deps: {
  prisma: PrismaClient;
  provider: BillingProvider;
  /** The mailbox price; a subscription to another price is not a mailbox purchase. */
  priceId: string;
  webOrigin: string;
}): MailboxBillingService {
  const { prisma, provider } = deps;
  const settingsUrl = `${deps.webOrigin}/app?settings=usage`;
  let cachedPrice: { value: BillingPrice; expiresAt: number } | undefined;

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

  function sync(customerId: string) {
    return syncMailboxPurchase(prisma, customerId, deps.priceId, () =>
      provider.getCustomerSubscription(customerId),
    );
  }

  return {
    async status(actor) {
      const [purchase, currentPrice] = await Promise.all([
        mailboxPurchaseForUser(prisma, actor.userId),
        price(),
      ]);
      const active = hasBillingAccess(purchase?.status ?? null);
      return {
        enabled: true,
        price: currentPrice,
        quantity: active ? (purchase?.quantity ?? 0) : 0,
        state: (purchase?.status ?? "none") as MailboxPurchaseStatus["state"],
        currentPeriodEndsAt: purchase?.currentPeriodEndsAt?.toISOString() ?? null,
        cancelAtPeriodEnd: purchase?.cancelAtPeriodEnd ?? false,
        hasCustomer: Boolean(purchase),
      };
    },

    async buy(actor, quantity) {
      let purchase = await mailboxPurchaseForUser(prisma, actor.userId);
      if (purchase) {
        // Decide from the provider, not a snapshot a missed webhook may have left stale.
        await sync(purchase.customerId);
        purchase = await mailboxPurchaseForUser(prisma, actor.userId);
      }
      if (purchase?.subscriptionItemId && hasBillingAccess(purchase.status)) {
        // A paying account changes its quantity; the provider prorates it.
        await provider.updateSeats(purchase.subscriptionItemId, quantity);
        await sync(purchase.customerId);
        return { url: null, quantity };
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
        seats: quantity,
        successUrl: `${deps.webOrigin}${BILLING_RETURN_PATH}?next=usage`,
        cancelUrl: settingsUrl,
      });
      return { url, quantity };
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
