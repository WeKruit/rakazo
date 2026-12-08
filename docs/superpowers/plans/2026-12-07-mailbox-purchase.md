# Customers buy sending mailboxes in the product

User 12-07 14:33/14:36: customers buy extra sending mailboxes themselves, usable right after paying,
priced at the mail service's cost plus 20%; opening a new domain is charged to the customer, $50
once; we never hold leftover mailboxes at our cost. Later the system restocks by itself under a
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
  without charging).

## Design

1. **Price.** One recurring Stripe price "Sending mailbox", monthly, per unit:
   $10 × 1.2 → **$12/mailbox/month**, plus **$50 once** for each new domain the order opens.
   Set by the owner as Stripe price ids (`STRIPE_MAILBOX_PRICE_ID`; the domain fee as a one-time
   line item), not in code.
2. **Purchase.** Settings → Usage shows a meter per limit ("1 of 1 · none left") and **Extra
   sending addresses** with a −/+ stepper and the monthly total. The first purchase goes to
   payment; a change to a paid number is confirmed in a dialog (prorated) and applied in place;
   coming back from payment shows "Payment received" and refreshes the meters.
   It opens Stripe Checkout (`mode=subscription`, the mailbox price, `quantity` n) for the account's
   own billing customer, separate from seat billing, which stays off.
3. **Entitlement.** `account_mailbox_purchases(userId, customerId, subscriptionId, itemId, quantity,
   status, syncedAt)`; the webhook (existing route) re-reads the subscription. The account's
   mailbox limit = plan `mailboxLimit` + `quantity` while the subscription is active or past due.
   `rakazo_account_plan` returns the sum, so every check (claim, propose, Usage) uses it unchanged.
4. **Delivery: payment places the order.** We do not buy ahead (user 12-07 14:35). When a paid
   quantity exceeds the mailboxes the account holds, the server first takes a pool mailbox if one
   is there (the owner's internal stock), else places one `pre_warmed_up` order for the paid
   number on a domain from the pre-warmed list, charging the $50 domain fee for each new domain.
   Nothing is bought beyond what the customer paid for (open: whether a pre-warmed domain must be
   bought with a fixed number of mailboxes; the simulation quote answers it). The order is a receipt-backed external effect (idempotency key per purchase
   increment), quoted with `simulation: true` first; the delivered accounts are adopted the usual
   way. If no pre-warmed domain is available, support is told at once and the account takes a pool
   mailbox when one appears.
5. **Fewer mailboxes / cancel.** Quantity down or cancel in the Customer Portal; on sync, the account
   keeps its plan's mailboxes plus the paid quantity; the extras it no longer pays for are cancelled
   with the mail service at the end of the period (sending history stays with the role campaigns).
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
