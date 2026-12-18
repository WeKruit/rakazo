# Send at scale without setup

Maintainer decisions, 2026-12-18: a new account sends outreach at once, without seeing which address or
domain it sends from or how many it has; shortlisting never triggers an email lookup, the lookup
happens when the recruiter sends; lookups have no gate except a limit of 750 new people per account
per calendar month; the shortlist has no cap (already true since 2026-12-16).

How mature outreach products do it (read 12-18): sending capacity comes from many secondary-domain
mailboxes, about 20 to 30 cold emails a day each, attached to every campaign; new mailboxes warm for
2 to 4 weeks, so capacity is bought ahead (Instantly pre-warmed accounts help page; Grokbot's own
95-mailbox workspace, which sends about 475 a day). Recruiting tools that send from the recruiter's
own mailbox (Juicebox, Gem) keep per-mailbox volume low to protect the main domain.

## Part 1: email lookups (this PR)

1. `account_plans.emailLookupLimit` (750 on every plan) and `rakazo_account_plan` returns the new
   people a paid source first looked up this calendar month (UTC), from
   `recruiting_contact_lookup_facts`. One function counts it for the Usage page and the lookup.
2. `find_emails` drops the shortlist gate (`contact-shortlist.ts` → `contact-allowance.ts`): every
   caller (agent, Find email, bulk Find email) passes through `withinMonthlyLookups`; people already
   looked up and people without a LinkedIn link take no room; people past the room come back by name
   under `over_monthly_limit`, unpaid. `next_from_role` walks the role's Results, not the shortlist.
3. Skill text: look up when the recruiter wants to email people or asks for contact details, before
   preparing the send; never on shortlisting.
4. Web: Find email no longer asks to shortlist first; Usage shows "Email lookups this month".

## Part 2: sending addresses hidden (next)

1. The free plan's limit on people contacted goes (null).
2. An account's first mail call takes its pool addresses under its sign-up name (no "Get my
   address" step); Home and Usage stop showing addresses and their count.
3. Later, with the maintainer's spend approval: each account's own named addresses ordered in the
   background and swapped in once warm.

Operational step done 12-18 (not code): 50 of the 95 workspace addresses left the old tool's
campaigns; prod pool 11 → 39.
