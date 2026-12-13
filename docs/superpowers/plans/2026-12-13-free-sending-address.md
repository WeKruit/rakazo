# A new account gets its own sending address with one click

User 12-13 13:12–13:20 UTC: no payment for now. A new account clicks once (only once) and gets a
sending address on one of our domains, named after the recruiter: the click asks for the first and
last name to use. An address on our domain and a customer's own domain are priced differently;
only ours for now. Builds on [2026-12-07-account-plans.md](2026-12-07-account-plans.md) and
[2026-12-07-mailbox-purchase.md](2026-12-07-mailbox-purchase.md) (order rows, `mailbox.order`).

## Facts it rests on (checked 12-13, quotes in simulation only)

- The pool of ready mailboxes is empty on production and stage, so today a new account cannot send.
- All 19 of our sending domains hold 5 of 5 Google addresses (the mail service's limit per domain),
  and an `extra_accounts` order on one of them is refused ("already has 5 accounts").
- A regular order on a new domain of ours: $15/domain/year + $5/address/month (first address $20,
  then $5/month each, up to 5 per domain). Delivery takes 1–3 days; a new address warms up for
  2–4 weeks before it sends at full volume (mail service DFY guide).

## How others do it

Cold-email tools that provision inboxes for a customer (the mail service's own DFY flow, and
hosted outreach products built on it) ask for the sender's first and last name, derive the local
part from them (`first.last@`, `first@`, ...), place the order, and show the address as
"setting up" until the provider reports it connected. One free trial entitlement per account is a
row keyed by the account (Stripe's guidance for trials: one trial per customer, enforced on the
server, never in the UI).

## Design

1. **Entitlement is a row.** The free address is order row `pack = 0` in `account_mailbox_orders`
   (primary key `userId, pack`), so the database refuses a second one. New columns: `email`
   (unique), `firstName`, `lastName`. Paid packs keep `pack >= 1`; the paid logic ignores row 0.
2. **Click.** `onboarding.claimAddress({ firstName, lastName })`: for an account on a plan that
   holds no sending address and has no row 0, insert row 0 (`pending`) and enqueue `mailbox.order`.
   A second call returns the existing row. `onboarding.setup` returns the row's state and address.
3. **Order (`mailbox.order`, row 0).** Local part from the names (`first.last`, ASCII letters and
   digits; a number added when taken). Domain: one of our ordered domains with room →
   `extra_accounts`; otherwise the next name in `deployment_settings.ownSendingDomains` that the
   mail service says is available → a regular order for that one address (the domain's later
   addresses then go on it with `extra_accounts`). No domain left → `failed`, operator alert.
4. **Spend guard.** A real order only when `deployment_settings.mailboxOrdersLive` is true (default
   false) and outside the shared stage; otherwise the job places the same order with
   `simulation: true` and records `simulated`. The user turns real orders on after seeing the cost.
5. **Delivery.** The job reads the address until the mail service lists it, then assigns it to the
   account (`sending_mailbox_assignments`, display name = the names given) and marks `delivered`.
   Adoption as the sender then runs the usual way on the next mail call.
6. **Screens.** Home "Get set up" → Sending address, and Settings → Usage → sending addresses: a
   first and last name and one button; then the address with "Setting up" until delivered.

## Both kinds (user card 12-13 13:59)

A new account sends the same day from a ready (pre-warmed) pool address, and its named address on
our domain is set up alongside it. The pool claim therefore does not wait for the named address.
Moving new first emails to the named address once it has warmed up is the next step, planned
separately; until then the recruiter can choose it as the default sender.

## Three of our ready addresses at the click (user 12-13 14:00–14:08)

No new domain and no purchase for now. The free plan gives **three** addresses. The click takes
them from the pool of our existing addresses that the owner took out of other sending and added
with `deployment.addPoolMailboxes`; the confirmed first and last name becomes the account's name,
which is the sender name on each address (set in the mail service when the address is adopted)
and the name the agent signs with. Nothing is taken from the pool before the click, so no address
carries an unconfirmed name; an address given back as unusable is replaced on the next mail call.
Only when the pool is empty does the click fall back to ordering on our domain (step 3), which
production keeps to quotes.

## Testing

- Postgres test: a second claim is refused by the key; paid packs never release row 0.
- Adapter test: order body for a domain with room vs. a new domain; simulation when not live;
  delivery assigns the address.
- Stage: a new example.com account claims, the order is simulated, the screens show it; deleted after.
