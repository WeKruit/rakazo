import type { BillingProvider } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import type { BillingService } from "../billing.js";
import { BILLING_RETURN_PATH } from "../billing.js";
import { readBoundedBody } from "../http-body.js";
import type { MailboxBillingService } from "../mailbox-billing.js";

export const BILLING_WEBHOOK_PATH = "/api/v1/billing/webhook";
export const BILLING_WEBHOOK_MAX_BODY_BYTES = 512 * 1024;

export function mountBillingRoutes(
  app: Hono,
  deps: {
    /** Organization seats; off unless the deployment sells them. */
    billing?: BillingService;
    /** An account's extra sending mailboxes, on the same provider account and webhook. */
    mailboxes?: MailboxBillingService;
    provider: Pick<BillingProvider, "parseWebhook">;
    webOrigin: string;
    authenticate: (request: Request) => Promise<Actor | null>;
  },
): void {
  // The payload only names the customer; sync re-reads the subscription from the provider.
  app.post(BILLING_WEBHOOK_PATH, async (c) => {
    const raw = await readBoundedBody(c.req.raw, BILLING_WEBHOOK_MAX_BODY_BYTES);
    if (raw === null) return c.json({ error: "Payload too large" }, 413);
    const parsed = deps.provider.parseWebhook(raw, c.req.raw.headers);
    if (parsed === null) return c.json({ error: "Invalid signature" }, 400);
    if (parsed === "ignored") return c.json({ ok: true });
    try {
      // A customer is either an account's mailbox customer or an organization's.
      if (!(await deps.mailboxes?.sync(parsed.customerId)))
        await deps.billing?.sync(parsed.customerId);
    } catch (error) {
      // A non-2xx makes the provider retry the delivery.
      getLogger().error("billing webhook sync failed", error);
      return c.json({ error: "Sync failed" }, 500);
    }
    return c.json({ ok: true });
  });

  app.get(BILLING_RETURN_PATH, async (c) => {
    const actor = await deps.authenticate(c.req.raw);
    if (!actor) return c.redirect(deps.webOrigin, 303);
    // Each sync stands alone; the webhook still delivers a change a failed one missed.
    for (const sync of [deps.mailboxes?.syncForActor, deps.billing?.syncForActor]) {
      await sync?.(actor).catch((error: unknown) => {
        getLogger().error("billing return sync failed", error);
      });
    }
    // A mailbox purchase returns to Usage, which says the payment went through.
    return c.redirect(
      c.req.query("next") === "usage"
        ? `${deps.webOrigin}/app?settings=usage&purchase=mailboxes`
        : `${deps.webOrigin}/app`,
      303,
    );
  });
}
