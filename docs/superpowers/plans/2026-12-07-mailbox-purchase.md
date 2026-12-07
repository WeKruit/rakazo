# Customers buy sending mailboxes in the product

User 12-07 14:33: customers buy extra sending mailboxes themselves, usable right after paying, priced at
the mail service's cost plus a 50% margin; later the system restocks the pool by itself under a
monthly cap. Builds on [2026-12-07-account-plans.md](2026-12-07-account-plans.md) (plans, pool).

## How others do it

- **Add-on as a quantity on a recurring price** (Stripe "per-seat"/"add-on" pricing; Stripe Checkout
  `mode=subscription` with `quantity`; quantity changes prorate through
  `subscription_items/{id}` or the Customer Portal). Hosted cold-email tools sell extra inboxes the
  same way: a monthly price per inbox, cancel any time.
- **Entitlement from the provider's state, pulled on webhook** (Stripe recommends treating webhooks as
  "something changed" and re-reading the subscription; this repo's seat billing already does that:
  `apps/api/src/billing.ts`, `syncBillingSnapshot`).
- **Instant delivery from stock.** The mail service sells pre-warmed Google mailboxes per domain (up
  to 5 per domain, already warmed, $10/mailbox/month + $15/domain/year) through
  `POST /api/v2/dfy-email-account-orders` (`order_type: pre_warmed_up`, `simulation: true` quotes
  without charging). An order takes time to land, so the customer is served from the pool and the
  pool is refilled behind it.

## Design

1. **Price.** One recurring Stripe price "Sending mailbox", monthly, per unit:
   $10 × 1.5 = $15, plus the domain share ($15/yr ÷ 5 × 1.5 ≈ $0.40/mo) → **$16/mailbox/month**.
   Set by the owner as a Stripe price id (`STRIPE_MAILBOX_PRICE_ID`), not in code.
2. **Purchase.** Settings → Usage shows "Sending addresses 1 of 1" with **Add addresses** (quantity).
   It opens Stripe Checkout (`mode=subscription`, the mailbox price, `quantity` n) for the account's
   own billing customer, separate from seat billing, which stays off.
3. **Entitlement.** `account_mailbox_purchases(userId, customerId, subscriptionId, itemId, quantity,
   status, syncedAt)`; the webhook (existing route) re-reads the subscription. The account's
   mailbox limit = plan `mailboxLimit` + `quantity` while the subscription is active or past due.
   `rakazo_account_plan` returns the sum, so every check (claim, propose, Usage) uses it unchanged.
4. **Delivery: payment places the order.** We do not buy ahead (user 12-07 14:35). When a paid
   quantity exceeds the mailboxes the account holds, the server first takes a pool mailbox if one
   is there (left over from an earlier domain), else places one `pre_warmed_up` order for a domain
   from the pre-warmed list (one domain holds up to 5 mailboxes; the rest go into the pool for the
   next buyer). The order is a receipt-backed external effect (idempotency key per purchase
   increment), quoted with `simulation: true` first; the delivered accounts are adopted the usual
   way. If no pre-warmed domain is available, support is told at once and the account takes a pool
   mailbox when one appears.
5. **Fewer mailboxes / cancel.** Quantity down or cancel in the Customer Portal; on sync, the account
   keeps its plan's mailboxes plus the paid quantity, the most recently claimed extras go back to
   the pool (sending history stays with the role campaigns).
6. **Restock (step 2, after this).** For free-plan sign-ups, keep a small pool topped up the same
   way, under a monthly spend cap set by the owner (new spend, the user's call).

## Testing

- Billing emulator (`packages/adapters/src/billing/billing-emulator.ts`) gets the mailbox price, so
  conformance tests cover checkout, quantity sync and cancel offline.
- Postgres test: limit = plan + paid quantity; claim up to it; quantity down returns extras.
- Stage: Stripe **test mode** keys and price (owner sets them; key change, asked first), card
  4242…; no real Instantly order (simulation only).

## Not in this change

Seat billing, plan upgrades through Stripe (owner still sets the plan), refunds, invoices UI.
