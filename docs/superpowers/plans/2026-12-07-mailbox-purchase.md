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

Quote (12-07, simulation, no order): one pre-warmed domain comes with exactly 5 Google mailboxes,
$5/mailbox/month + $15/domain/year. User 12-07 17:32: sell in **packs of 5** (one pack = one new
domain), mailbox price + 20%.

1. **Price.** Two Stripe prices the owner creates, set by id, not in code:
   `STRIPE_MAILBOX_PRICE_ID` recurring **$30/pack/month** (5 × $6) and
   `STRIPE_MAILBOX_SETUP_PRICE_ID` one-time **$50/pack** (the new domain).
2. **Purchase.** Settings → Usage: meters per limit, then **Extra sending addresses** with a −/+
   stepper in packs ("1 pack · 5 addresses"), the monthly total and the one-time domain fee for
   the packs added. The first purchase opens Checkout (`mode=subscription`, pack price × n plus
   setup price × n); adding packs later updates the subscription item quantity with
   `add_invoice_items` (setup × added packs), confirmed in a dialog.
3. **Entitlement.** `account_mailbox_purchases.quantity` stores paid **mailboxes** (packs × 5,
   written by sync from the Stripe quantity); `rakazo_account_plan` adds it to the plan's limit
   while the subscription is trialing, active or past due (unchanged).
4. **Delivery: payment places the order.** We never buy ahead or pool leftovers (user 12-07
   14:35). Sync enqueues `mailbox.order` for the account when paid packs exceed the packs it has
   ordered (`account_mailbox_orders`, one row per pack, unique per account and pack number, so a
   retried webhook orders once). The job takes a domain from the pre-warmed list and places one
   `pre_warmed_up` order for it; then it reads the mail service's accounts on that domain until
   the 5 mailboxes exist and assigns them to the account (`sending_mailbox_assignments`, not
   pooled). Adoption as senders then runs the usual way on the next mail call. The shared stage
   (`RAKAZO_INTERNAL_DELIVERY_ONLY=true`) orders with `simulation: true` only, since stage and
   production share one mail-service workspace. A failed order tells support at once.
5. **Fewer packs / cancel.** In the Customer Portal, cancel-only (its own configuration: payment
   details, cancel at period end, no quantity changes or proration credit). An order beyond the
   paid packs gives back its mailboxes and sender records and is marked released; its domain
   stays on the order row for the operator to cancel with the mail service (operator alert). A
   pack bought again is a new order row on a new domain.
6. **Free plan's first address** still comes from the owner's pool (#2148); paid packs never
   touch the pool.

## Testing

- Billing emulator (`packages/adapters/src/billing/billing-emulator.ts`) gets the mailbox price, so
  conformance tests cover checkout, quantity sync and cancel offline.
- Postgres test: limit = plan + paid quantity; claim up to it; quantity down returns extras.
- Stage: Stripe **test mode** keys and price (owner sets them; key change, asked first), card
  4242…; no real Instantly order (simulation only).

## Not in this change

Seat billing, plan upgrades through Stripe (owner still sets the plan), refunds, invoices UI.
