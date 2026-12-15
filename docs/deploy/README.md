# Production deploy notes

Working notes for the hosted headhunter deployment (Modal app behind a Cloudflare Worker), moved here from the project's shared folder so release work can read them from the repo.

| File | What it is |
|---|---|
| [release-cloud.sh](./release-cloud.sh) | Current release script: `check`, `test`, `deploy` (rolling by default: the new container starts beside the old one, takes traffic once ready and the old one drains, with one job worker at a time through a Postgres leader lock; `RELEASE_STRATEGY=recreate` stops the old container first), auto-rollback, and `watch` (pre-tests and prebuilds the image for each new main head in the background). Tests reuse one checkout and run only affected tests after a tested ancestor; `RELEASE_FULL_TESTS=1` forces the whole suite, the Modal image is built while tests run (`RELEASE_PREBUILD=0` turns it off). Needs `RAKAZO_URL` (the Modal app URL) and Modal token env vars. |
| [ROLLING-DEPLOY-PROPOSAL.md](./ROLLING-DEPLOY-PROPOSAL.md) | 2026-10-23 proposal: rolling deploy with a Postgres writer lock, and what blocks zero downtime. |
| [DB-POOL-ARCHITECTURE-20261027.md](./DB-POOL-ARCHITECTURE-20261027.md) | Connection budget: transaction pooler (6543) for queries, session pooler (5432) only for LISTEN, queue and locks. |
| [secret_split.py](./secret_split.py) | The one-off script that split `DATABASE_URL` / `REALTIME_DATABASE_URL`. Never prints values. |
| [MULTI-CONTAINER-PLAN-20261027.md](./MULTI-CONTAINER-PLAN-20261027.md) | State that still pins production to one container, and the steps to remove it. |
| [ARCHITECTURE-GAPS-ITEM1.md](./ARCHITECTURE-GAPS-ITEM1.md) | Items 0 and 1 of the 2026-10-27 architecture gap audit. |

## Test environment

A full copy of production for development and test runs, so they never block production users. It lives in the Modal environment `test`: App `wekruit-recruiting-test`, Volume `wekruit-recruiting-test-files`, Secret `wekruit-recruiting-test-config`, and Secret `wekruit-recruiting-test-db` holding `DATABASE_URL` for its own database. It has its own sign-in and encryption keys and no mail or outreach credentials, so it cannot send real email or outreach.

- `RELEASE_TARGET=test RAKAZO_TEST_URL=<test app URL> RAKAZO_TEST_ORIGIN=<test public origin> release-cloud.sh <SHA|branch> deploy` deploys any pushed commit; no unit tests or idle wait. A pass is recorded in `RELEASE_TEST_PASSED_DIR` (default `$RELEASE_WORK/test-passed`; keep it on durable storage).
- `RAKAZO_TEST_URL=<test app URL> sync-test-data.sh` replaces the test database with a copy of production (production is only read), pauses routines, cancels unfinished runs, empties the job queue, removes sessions, push tokens and personal model credentials, then redeploys the test app. Connections copied from production stay encrypted with the production key, which the test environment does not have, so they cannot send anything. Connections made on the test environment are kept across syncs.
- Promotion to production syncs config first: `promote-check.py` (run by every production deploy) compares the test app's Secret keys with production's by name and stops when production lacks a key the test app has, or when a production value points at the test environment. Add the production value for each missing key (or list a test-only key in `TEST_ONLY`) before releasing. Database migrations are listed by the deploy's migration diff and applied by the deploy itself.
- A deploy runs only the release migrations, the deploy and a health check (`/health` and the public sign-in page every 0.5 s; the result line counts failed probes); unit tests are the PR's own check before merge and are not rerun. A test deploy passes after the health wave (`regression.mjs --suite staging-quick`: sign-in, the pages, a fact told to Kruit and recalled, one role opened; about a minute). The full gate (browser regressions and the simulated recruiter) runs once after the deploy. `RELEASE_TARGET=test release-cloud.sh <SHA> journeys` runs the full staging journeys, the one paid test run, once a day after a batch deploy: the first question within 4 s, a progress question, a mid-search requirement, a find-20 whose server restarts mid-search and still reaches its target, and a bare "再来点" (about 15 minutes, searches capped at 20 people, nothing sent). Both need `RELEASE_CASES` and the test account (`RAKAZO_EMAIL`/`RAKAZO_PASSWORD`).
- A production deploy refuses a commit whose code (outside `docs/`) has not passed on the test environment. Rollbacks are exempt; `RELEASE_SKIP_TEST_ENV=<short SHA>` is the explicit emergency override.

## Plans and the sending mailbox pool

Every account is on a plan (no assignment = `free`: 1 sending address, 20 people contacted, 50 shortlisted; `pro` 10 addresses, `team` 100, no other limits; accounts that existed before plans are on `existing`, 1000 addresses, no other limits). The server enforces the limits; the deployment owner and operator accounts are not held to them. Design: [../superpowers/plans/2026-12-07-account-plans.md](../superpowers/plans/2026-12-07-account-plans.md). Signed in as the deployment owner:

- `POST /rpc/deployment/setAccountPlan` with `{"json":{"accountEmail":"…","planId":"pro"}}` moves an account to a plan.
- `POST /rpc/deployment/upsertPlan` with `{"json":{"id":"pro","name":"Pro","mailboxLimit":10,"contactedPeopleLimit":null,"shortlistLimit":null}}` adds or changes a plan (null = no limit).
- `POST /rpc/deployment/setMailboxOrders` with `{"json":{"ownDomains":["…"],"live":false}}` sets how an account's one free sending address is ordered (Home "Get set up" or Settings, Usage; docs/superpowers/plans/2026-12-13-free-sending-address.md): on one of our ordered domains with room, else on the first listed domain of ours the mail service says is available. Orders are quotes only until `live` is true, and always on staging. A quoted request shows in the operator alert "mailbox orders need the operator".
- `POST /rpc/deployment/addPoolMailboxes` with `{"json":{"mailboxes":["…"]}}` adds ready mailboxes of the outreach account to the pool. A new account takes the free plan's number of them (3) when the recruiter presses "Get my address", under the name they confirm. `deployment.get` shows the plans and how many pool mailboxes are left, and the operator alert `mailbox_pool_low` mails the operator alert address while fewer than three new accounts' worth are left. Staging and production share the outreach account, so give each environment's pool different mailboxes.

## Giving an onboarded account a sending mailbox

Outreach goes through the product's shared outreach account. Besides the pool, the owner can give an account one of its existing mailboxes by hand; recruiters cannot buy one themselves.

1. Pick a mailbox no other account or campaign uses.
2. Signed in as the deployment owner, call `POST /rpc/deployment/assignSendingMailbox` with `{"json":{"accountEmail":"<the account's sign-in email>","mailbox":"<mailbox>","displayName":"<name candidates see>"}}`. An empty `displayName` keeps the mailbox's current name. A mailbox already held by another account is refused.
3. The account's next mail action records the mailbox as its sender (renaming it to `displayName`), and from then on its outreach sends from it after the recruiter confirms each send. Assign several mailboxes the same way to give an account all the mailboxes its earlier outreach used, so it can also reply in those threads. When a role's imported mail history came from one campaign and every mailbox it used is now the account's, the assignment also links that campaign to the role (the call returns how many roles it linked), so new replies reach the role's Inbox without another import. Re-running an assignment is safe and links any role that became eligible.
4. To take back a mailbox the account has not used yet, call `POST /rpc/deployment/unassignSendingMailbox` with `{"json":{"accountEmail":"…","mailbox":"…"}}`.

Later work on split services and worker slots is tracked as C5 in [../wekruit/ARCHITECTURE-WORKPLAN.md](../wekruit/ARCHITECTURE-WORKPLAN.md) and the `../wekruit/C5-*.md` notes.
