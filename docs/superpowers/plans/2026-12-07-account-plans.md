# Account plans: self-serve sending with plan limits

Goal: a new sign-up uses the whole product, outreach email included, with nothing set up by hand.
Each account is on a plan whose limits the server enforces; the deployment owner changes an
account's plan or a plan's limits with one call.

## How mature SaaS do it (adopted)

- **Plan → entitlements, enforced server-side.** Stripe Entitlements, Orb and Schematic keep a
  plan catalog whose features carry limits, an account → plan assignment, and check the limit at
  the write that consumes it (never in the UI alone). Missing assignment = the free plan.
  Changing a plan is a data change, never a deploy.
- **Usage counted from the records the product already keeps** (metered usage), not a second
  counter that can drift.
- **Pre-provisioned resource pool.** Cold-email tools that host sending for customers keep a pool
  of warmed mailboxes and hand one out on demand (a new mailbox needs about two weeks of warm-up
  before it can send well). Instantly sells pre-warmed accounts in batches of 5 (about $10 per
  account per month) and done-for-you accounts (about $5 per account per month, cold)
  — [Instantly pre-warmed accounts](https://help.instantly.ai/en/articles/9969215-pre-warmed-accounts),
  [DFY order API](https://developer.instantly.ai/api-reference/dfyemailaccountorder/place-a-dfy-email-account-order).
  Instantly cannot create a sub-workspace per customer through its API (sub-workspaces join a
  group by invitation the workspace owner accepts —
  [workspace group](https://developer.instantly.ai/guides/workspace-group)), so every customer
  sends from mailboxes in our one workspace, as today.

## Design

1. **`account_plans`** (catalog): `id`, `name`, `mailboxLimit`, `contactedPeopleLimit`
   (null = no limit), `shortlistLimit` (null = no limit). Seeded: `free` 1 / 20 / 50,
   `pro` 10 / none / none, `team` 100 / none / none. The owner edits them.
2. **`account_plan_assignments`**: `userId` → `planId`. No row = `free`, so every sign-up is on
   the free plan automatically. The deployment owner and operator-domain accounts are not held to
   plan limits (the same rule as the monthly spend cap).
3. **One read**, `rakazo_account_plan(user)` (SECURITY DEFINER, answers only for the asking
   account): the plan's limits plus the account's usage counted from existing records —
   mailboxes it holds, distinct people put into its outreach campaigns (leads and staged people of
   its role campaigns, imported history campaigns excluded), distinct people shortlisted.
4. **Mailbox pool.** A `sending_mailbox_assignments` row with no account is a pool mailbox. The
   owner adds pool mailboxes (`deployment.addPoolMailboxes`). On an account's mail call, while it
   holds fewer mailboxes than its plan allows and none yet, it claims one pool mailbox
   (`FOR UPDATE SKIP LOCKED`), and the existing adoption records it as its sender under the
   recruiter's own name. A recruiter who asks for another address gets the next pool mailbox
   while the plan allows. Empty pool: the existing "sender missing" notice tells support once.
   `deployment_settings.sendingMailboxLimit` is replaced by the plan's `mailboxLimit` (column
   dropped later, after the release, expand/contract).
5. **Enforcement at the writes that consume a limit** (facts in the result, no steering text):
   - people put into outreach: `add_shortlist_leads` (every campaign add goes through it) adds
     people up to the plan's remaining count and returns the rest as `notAddedPlanLimit` with the
     limit and the count used;
   - shortlist: `setCandidateShortlistInTransaction` (web and agent) refuses a new shortlist past
     the limit with a plan-limit error;
   - mailboxes: the pool claim and the existing address setup read the plan's limit.
6. **Owner controls**: `deployment.setAccountPlan {accountEmail, planId}`,
   `deployment.upsertPlan {...}`, `deployment.addPoolMailboxes {mailboxes[]}`; `deployment.get`
   lists plans and the pool size.

## Not in this change

- Buying mailboxes automatically when the pool runs low (new spend, the user's call).
- Card payment / self-serve upgrade (Stripe checkout); the owner sets the plan for now.
- Monthly reset of the contacted count (free trial counts for the account's life).

## Notes

- Accounts that existed before this change are put on an "Existing account" plan (1000 mailboxes,
  no other limit), so no current customer loses a mailbox or a send; new sign-ups start on free.
- An account whose own campaigns already send from a mailbox keeps it and takes none from the pool.
  A pool mailbox the mail service does not have, or another account already holds, goes back out of
  the pool, and the account's next call takes another.
- People contacted: a person the account's outreach already counts, or a repeat in the batch, takes
  no room. Two adds running at the same moment can each see the same room (the check cannot hold a
  lock across the mail service call), so a limit may be passed by at most one batch.
- Mailboxes are counted per account across its Spaces; the pool claim locks per account.
