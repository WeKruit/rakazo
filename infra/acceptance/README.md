# Live acceptance tools

Checks that run against a deployed environment (staging by default). Look here before writing a
script: a new test is almost always a new entry in an existing file, not a new file.

## Where a new test goes

| You want to test | Add it to | Run it with |
| --- | --- | --- |
| A recruiter conversation or journey (any language, persona or goal) | `--story "<the case in plain words>"` for a one-off run, or a saved journey (persona + goal, with its source; the recruiter's exact words in its facts when the wording is the point) in `simulated-journeys.mjs`. The recruiter is always the model, never a script: no scripted messages or card presses | `node infra/acceptance/simulated-customer.mjs --ui` (`--journeys <name>` for saved ones) |
| A rule about what a recruiter must or must not see in a reply | a check in `real-user-checks.mjs` (with its test) | applied to every simulated play beside the judge |
| A page that broke and came back | a check in `ui-regressions.mjs` | release regression |
| Something every release must prove | a layer in `regression.mjs` | release script, after deploy |
| Agent behaviour offline, with a real or emulated model | a case in `packages/testkit/src/evals/cases.ts` | `pnpm test:evals` |

To play a branch before it merges, `pnpm sim:branch` starts that checkout's own backend in a Modal
sandbox (fresh database, emulated email, the real model only) and runs the free plays against it.
`--search` adds staging's people search (feedback rounds, long searches), `--web` serves the branch's
web pages for `--ui` and page plays, e.g. `pnpm sim:branch --search --web -- --journeys us-recruiter-feedback-round --samples 5`.

Every conversation tool talks to the product through `real-user-session.mjs`: sign-in, sending,
answering cards and waiting for replies. Wait on the live updates the web app uses, never poll on a
timer: polling burned the shared request quota once. Extend the session client when a journey needs a new action.

## Index

Create one new role through Kruit and one through New role in shared stage. Pass their conversation group IDs from /app/g/<group-id> to the read-only check:
`RAKAZO_SESSION_FILE=<private stage session> node infra/acceptance/stage-mail-contacts.mjs --inspect <kruit-role-group-id> <new-role-group-id>`.
It reads each role’s candidate directory and checks that Noah.Liu@wekruit.com, Adam.ylol@wekruit.com and Admin1@wekruit.com resolve to three separate candidate identities. Run the same command with `--profiles` to compare stored education and work history across the role directory and account Contacts. Mailbox delivery and interview RSVP require separate receipts.

Release gate: `smoke.mjs`, `regression.mjs`, `home-load.mjs`, `ui-regressions.mjs`
(`ui-regressions-checks.mjs`), `simulated-customer.mjs --gate` (a journey blocks once it has
passed in two earlier gate runs, `journey-gate.mjs`), `card-e2e.mjs`, `card-deadlines.mjs`,
`restart-test-app.mjs`.

Conversations and judging: `simulated-customer.mjs` (the one LLM-driven customer; journeys in
`simulated-journeys.mjs`, browser in `simulated-ui.mjs`, per-request completion of asks for
people in `request-completion.mjs`, rule checks in `real-user-checks.mjs`), `real-user-session.mjs`
(shared client), `replay-messages.mjs`, `playtest/` (instruction scoring loop, see its README).

For a staging release review, set `RAKAZO_SIM_REVIEW_STAGE=1` and, if needed,
`RAKAZO_SIM_REVIEW_MODAL_BIN` to the authenticated Modal CLI. The observer is disabled by
default. After the play it checks the throwaway recruiter's Gmail connection through their
authenticated API. For the newly opened role associated with their final action, a read-only
transaction in `test/wekruit-recruiting-test` verifies their live session and reads that role's
memory files and effect counts. The same recruiter's `artifacts/get` verifies the exact bytes
and version of any referenced text file. Only independent reviewers receive these observations.
A missing session, unavailable read, or ambiguous role is recorded as unobserved. Existing
shared and customer accounts are excluded.

Candidate evaluation (who is worth contacting, read at a fixed K): `people-quality.mjs` judges a
play's Results and replays frozen labelled sets (`node infra/acceptance/people-quality.mjs --replay <set.json>`);
`grade-experiment.mts` re-grades frozen people with the production re-check request, one change per
variant, and compares against a baseline (`node --import tsx infra/acceptance/grade-experiment.mts run|report|summary ...`;
plan and variants in `docs/superpowers/plans/2026-12-14-candidate-evaluation.md`).

Search and latency: `recruiting-latency.mjs`, `first10-suite.mjs`, `global-recruiting.mjs`,
`global-recruiting-chat.mjs`, `tool-timing.mjs`, `slow-tool.mjs`.

Runs and recovery: `follow-up.mjs`, `failure-recovery.test.mjs`, `workloop-browser.mjs`,
`workloop-task-controls.mjs`, `notification-policy.mjs`.

Exercise native role transport and card recovery against an empty, migrated loopback
`product_role_*` database with `node --import tsx infra/acceptance/product-role-return.mjs <scenario>`.
Choose `duplicate`, `refuse`, `crash`, `uncertain`, `receiver`, `published`, `edit`, `withdraw` or `stop` and use a fresh database
for each run. The real HTTP API, Graphile worker and pinned SDK run with a local Messages provider.
The cases test protocol delivery, process replacement and card identity at zero model cost.

### M6 personal skill scope

Run `node --import tsx infra/acceptance/product-role-return.mjs personal-skills` with
`DATABASE_URL` pointing to a fresh, migrated loopback `product_role_*` database. To drive
Settings → Skills in Chromium as the ordinary recruiter, build the current web client first
and set `M6_BROWSER=1`. Set `M6_WEB_DIR` to a frozen build directory during concurrent builds.
Set `M6_EVIDENCE_DIR` to a private directory to retain the per-turn
report. Two ordinary recruiters create their own private role workspaces. A second membership
then exercises cross-user management reads and writes in the first workspace. The site's
deployment owner creates the independent standard bot used for the non-recruiting routine.

The product worker sends recruiting turns through the Claude SDK and the standard bot
through Pi. Both use scripted loopback model endpoints. Each observation records the
skill-body hashes in the current model input and in prior messages separately. The probe checks selected and future roles, a second user, Kruit,
explicit file and native skill reads, a non-recruiting routine, a role routine disabled before
its scheduled firing, edits, narrower scope, restoring an older version and deleting. The role
lead also saves a procedure requested in chat, which its owner reads through the management
API. Chromium covers Settings and each role's slash picker. These observations measure
access and delivery. Autonomous skill selection by a live model needs its own evidence.

Accounts and cleanup: `account-isolation.mjs` (`account-isolation-checks.mjs`),
`remove-test-copies.mjs`.
Every simulated-customer run first removes example.com test accounts idle for a day (owner-only
`deployment/removeIdleTestAccounts`), so accounts of plays that died with their password go too.
Fixture accounts named in the run's environment stay; to keep others (an account kept to trace a
failure), list their email prefixes in `RAKAZO_KEEP_TEST_ACCOUNTS`, comma-separated.

`playtest/` and `simulated-customer.mjs` overlap. New conversation tests go to the simulated
customer; `playtest/` is folded into it, not extended. The scripted `real-user.mjs` scenarios were
folded into journeys on 2026-11-29.


Run `python infra/modal/branch_backend.py --candidate-mail /tmp/candidate-mail.json 1.10` in the authorized Modal test environment. The optional final number caps the Sonnet test gateway in USD (maximum 3). The journey follows one candidate across three subjects. The worker files the original résumé, records that an expression of interest supplied no new material, and drafts a reply on the latest thread. After the recruiter approves the draft, the candidate supplies their preferred phone. The observer reopens the role profile, matches each submitted item to its original Inbox message and archive receipt, and checks the approved recipient, body, time and provider delivery. The JSON report includes those records and an independent model review.

For the loopback-only scheduling companion to `role-books-interview`, use a fresh
migrated `product_role_*` database on 127.0.0.1 and the native SDK. Set the isolated
PostgreSQL, API and worker clocks to Monday, January 11, 2027 for the reference run.
Time must advance during the test. After the proposed week these dates will be stale.
No provider keys or sending flags are required.

```sh
pnpm --filter @rakazo/web build
NODE_ENV=test LAUNCH_REPORT=/tmp/albon.json node --import ./infra/acceptance/fixtures/handoff-loopback-only.mjs --import tsx infra/acceptance/product-candidate-correspondence.mjs --albon --ui
```

Use Chromium for Playwright and OpenSSL as below, or omit `--ui` for RPC checks only.
On a second fresh database, add `--two-thursday` and use another report path to occupy
Tuesday and require a clarification after an ambiguous Thursday answer.

The local Messages fixture specifies the tool choices and drafts. One recruiter message
starts the journey. Each synthetic reply must independently wake the role and produce
a persisted approval before the conversation is reopened. In UI mode a new browser
checks each card and closes before the harness approves it by RPC. The report records
receipt, wake, card, approval and provider-write times. Screenshots are placed in
`$LAUNCH_REPORT.screens`. This exercises the real queue, worker and database with controlled
decisions. It does not evaluate autonomous model reasoning or real Google Meet access.

For the zero-cost browser flow, install the workspace dependencies, Chromium for Playwright and OpenSSL. Build the current frontend with `pnpm --filter @rakazo/web build`. Set `DATABASE_URL` to a fresh, migrated loopback PostgreSQL database named `product_role_*`, then run:

```sh
NODE_ENV=test LAUNCH_REPORT=mail-approval.json node --import tsx infra/acceptance/product-candidate-correspondence.mjs --browser-approval
```

The browser flow runs the native SDK against a controlled local Messages endpoint and synthetic mailbox. Two signed-in Chromium pages show the pending approval. The Inbox page goes offline while the role page approves. On reconnection the observer checks the original message, approval and one delivery. The worker then files the preferred phone. On the expression of interest, the simulator first attempts to finish before recording its decision. The observer checks that native Stop feedback requests the missing disposition, that the same run records it, and that the premature text stays out of role chat. After approval it compares the simulator’s public send report with the exact recipient and the provider receipt. A further original supplies a work sample and an unlabelled link. The known work sample stays visible while one question is open. After the recruiter identifies the second link, the observer reopens both archive receipts from that original. It waits for duplicate mailbox scans before and after the answer, checks that the same card was answered, and counts external sends. Screenshots are saved beside the JSON in `mail-approval.json.screens/`.

### Scheduled candidate mail and original-thread approval

For a fresh local or private branch backend, enable `RAKAZO_SIM_MAIL_SWEEP_FIRST=1` on the served test harness. Set the ordinary isolated runner credentials, fresh sender and recipients to the emulated `branch-mail.example.test` mailbox, then run:

```sh
node infra/acceptance/simulated-customer.mjs --ui --observe-mail --journeys candidate-interest-original-thread --samples 1 --concurrency 1 --out /tmp/recruiting-mail-observation
```

The recruiter receives their own visible conversations and controls. The candidate receives their own correspondence. The harness holds the signed provider notification until a background mail check records this original email in its role. The runner compares the customer's approvals with the original provider thread, and opens the same person's Results card after the actors finish. The private journey JSON contains the screen capture reference, native notification times, matched profile records, deterministic failures and an ungraded score. This mode sends no post-run reviewer request.

The local preflight uses `node --import tsx --test infra/acceptance/fixtures/mail-observation.test.mjs infra/acceptance/candidate-actors.test.mjs` and `MAIL_OBSERVATION_TEST_DATABASE_URL=<loopback test database> pnpm exec vitest run packages/testkit/src/mail-observation.postgres.test.ts`. The candidate profile UI uses the same Playwright helper as the candidate-submitted materials journey.

### Shared candidate question

Set `DATABASE_URL` to a fresh migrated loopback PostgreSQL database named `product_role_*` and run:

```sh
NODE_ENV=test LAUNCH_REPORT=shared-candidate-question.json node --import tsx infra/acceptance/product-candidate-correspondence.mjs --shared-question
```

The role creates its draft campaign through the native SDK. Three of ten synthetic invitation recipients ask about pay, one with a private signing-bonus request. A local Messages endpoint drives the SDK. The recruiter provides the public range once and reviews each reply. Each run kills and replaces the worker after one reply is sent and the second approval card is visible. Choose a fresh database per interruption point.

- The default run stops at publication with the native deferral attachment held. The observer records whether the assistant’s tool call committed before the interruption.
- With `--before-native-call`, the database holds the tool call, its attachment, and the subsequent run pause. The observer verifies the public card’s run is still running with zero native frames.
- With `--parked-restart`, the observer waits for the exact second card’s native checkpoint before killing the worker.

Each run confirms that the same card survives replacement, records the approval and provider receipt for each original candidate email, and checks the authenticated Inbox. A replay of the first original and a second role under the same account test duplicate sends and private disclosure.

### Autonomous candidate and client correspondence

The normal simulated-customer candidate mode is `autonomous`. Each candidate sees their private facts and the messages actually delivered to or sent by them. The model chooses silence, a reply to one of its own received messages, or a separate thread to a known sender. The results preserve that choice, the source message, body and provider receipt. Journeys whose original regression requires prescribed timing or dialogue are marked `controlled` and reported separately.

The hiring handoff runner accepts `--client-conversation` to follow an approved submission into the client's isolated mailbox. An independent client model reads the delivered materials and chooses its response. The recruiter asks the role to read the original correspondence. This variant ends at the client response. Other handoff variants use a seeded interview to exercise later stages.

### Search results and language recovery

Use the built web app, Playwright Chromium and a freshly migrated local PostgreSQL database named `m7_browsertabs_<digits>` on `127.0.0.1:54887`. Set `DATABASE_URL` to that database. The first argument is a private evidence directory.

```sh
NODE_ENV=test node --import tsx infra/acceptance/product-search-results-tabs.mjs <evidence-directory> --language-recovery
```

The recovery case submits the recruiter's original Chinese message through the role chat. The fixture creates the criterion and target from that message, supplies a synthetic Exa receipt and serves the language endpoint on loopback. Graphile retries the failed batch and the missing response. An ordinary recruiter opens three candidate profiles at both widths. The evidence directory contains the original provider response, each language request, six drawer screenshots and the request progress before and after replay. Use a fresh database for each variant. Omit the flag for a general criterion, use `--spoken-language` for concurrent workers, and `--partial-language` for a response missing one person.

Use `--source-stream` with `LAUNCH_WEB_DIR` pointing to the built web distribution to test the live source count, completed people and mobile reconnect. A separate authenticated local CRM service owns a distinct contact in each role. Its own records and the product's Results identify which contacts came from the CRM and which came from sourcing; a search alone authorizes no CRM import.

### Calibration CSV download

Use a migrated local PostgreSQL database and run `VERIFY_DATABASE=1 DATABASE_URL="$INTEGRATION_DATABASE_URL" pnpm exec vitest run apps/api/src/recruiting-calibration-csv.postgres.test.ts`. The test publishes through the recruiting tool, downloads the attachment through the role group, and compares each numbered row with the posted chat, recorded round, saved evidence, résumé availability and unresolved requirement. It also repeats the original publication call and checks the attachment identity and owner.

### Prescreen, client submission and interview follow-up

For the controlled post-interview branches, use a fresh migrated loopback database named `product_role_*` and run `LAUNCH_REPORT=/tmp/post-interview.json node --import tsx infra/acceptance/product-hiring-handoff.mjs --post-interview-branches`. The named `DATABASE_URL` selects the disposable database. The local Messages endpoint exercises the native SDK, authenticated role groups, candidate import, role-local pass, private rejection draft, next-round calendar approval and independent synthetic recipient records. All provider traffic stays on loopback.

Use a fresh migrated loopback `product_role_*` database and set `LAUNCH_REPORT` to a local JSON output. `node --import tsx infra/acceptance/product-hiring-handoff.mjs --setup-only` verifies a new ordinary recruiter's email, CRM membership and role binding, Gmail send grant and calendar read grant. Setup costs $0. The report distinguishes setup from a completed hiring journey.

From an authorized Modal test environment, `python3 infra/modal/branch_backend.py --hiring-handoff /tmp/hiring-handoff.json 2.00` runs the native Sonnet SDK through the product API and Graphile worker. The maximum model charge is $2.00 per invocation. The independent simulated recruiter, candidate and reviewer share $0.30, leaving $1.70 for the product. The sandbox has two vCPUs, 4 GiB of RAM and an 840-second lifetime. Its compute charges are separate. Only the model gateways can reach external model endpoints. Every business destination is synthetic.

The report records the CRM person and role, exact approvals, their persisted answers, the candidate's completed prescreen and its uploaded original, actual recipient messages, the recruiter's private brief, the calendar event and the human message authorizing the subsequent hold. Independent review receives these records even if a business step fails. `sourceSha256` identifies the fixture version and `modelBilling` records measured and unresolved charges. The role policy identifies the recruiter’s connected Gmail address as the sender for both approved emails. The recipient checks compare the actual From and To addresses. This role submits by approved customer email. Workable, Drive, next-round decisions and rejection are outside this scenario.

## Candidate-submitted materials on a role profile

Build the current frontend with `pnpm --filter @rakazo/web build`. Use an installed Playwright Chromium, OpenSSL and a fresh local PostgreSQL database on `127.0.0.1:54887`. The commands below create the run's database under the synthetic acceptance account and apply the product migrations.

```sh
material_db=m4_material_profiles_$(date +%s)
printf "CREATE DATABASE %s TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'" "$material_db" |
  DATABASE_URL=postgresql://acceptance@127.0.0.1:54887/postgres pnpm --filter @rakazo/db exec prisma db execute --stdin
export DATABASE_URL="postgresql://acceptance@127.0.0.1:54887/$material_db"
pnpm --filter @rakazo/db migrate
NODE_ENV=test node --import tsx infra/acceptance/product-candidate-material-profile.mjs "$(mktemp -d)"
```

The ordinary recruiter registers two role rosters through the product's CSV tool. Three synthetic Gmail originals arrive, including letters from the same person about two roles. The fixture supplies the file-reading and archive tool arguments. Chromium reopens the full messages in Inbox, follows the role directories to each person, and compares the downloaded PDF bytes, portfolio, and preferred contact against the corresponding original before and after reload and navigation. The output directory contains `material-evidence.json` and screenshots. This run exercises local product persistence and retrieval with controlled tool choices. The recruiter also deletes a received file, reopens the profile, and verifies a subsequent read of the original email does not recreate it. Pass `--query-volume` after the output directory to compare real database round trips for 1, 5, 10 and 20 originals from the same role and mailbox.

### Exact evidence for the real-mailbox release journey

`real-mailbox-candidate-reply` requires `mailEvidence` from an independent record observer.
Missing observations fail the strict bar even if a language-model reviewer gives a passing score.
The runner now collects the available parts through its signed-in `me`, `threads/head`,
`threads/messages` and already-followed `threads/subscribe` reads. It remains unverified while
the contracts cannot supply the complete snapshot. Do not manufacture the snapshot
from the assistant's claims or from the next mail arriving in the test inbox.

The snapshot has `environment` (`stage` or `fixture`), the observed deployed `sha`, and three arrays:

- `approvals`: the persisted approval event's `eventId`, `type`, `runId`, `cardMessageId`, `effectId`,
  `groupId`, `answer`, `at`, exact addressed `from`, `to`, `cc`, `bcc`, `subject`, `body`, and
  `draftRevision`. That revision is `reviewedMailRevision(card)`, a digest of the structured
  `reviewedEmails` or `mailReply` on the reviewed card, including its effect identity.
- `sends`: the same effect, group and revision; `status: sent`, `at`, exact addressed content and
  `providerMessageId`/`providerThreadId`. The mailbox's original must independently match this
  message and its actual `timestamp_email` must follow approval. An accepted request is insufficient.
- `notifications`: the exact inbound `providerMessageId`, its outgoing `parentMessageId`, owning
  `groupId`, stored `inboxId`, visible `messageId`, and delivered native `input`. The input includes
  its `id`, owning `groupId`, `trigger`, `operationId`, `deliveredAt`, and original `payload` with
  `wakeKey`/`checkinReplyIds`. Its run must own the visible bot message in the same role.

The candidate actor's returned Message-ID and exact parent must match those mailbox originals.
Existing provider reads, current card snapshots and source-aware transcript reads remain separate
observations. Human review still checks that the notification correctly explains the candidate's
reply; identity linkage alone cannot judge its meaning. History graduation requires two distinct
passing runs with Stage proof on each recorded SHA. Fixture proof, mismatched versions and old
score-only records never graduate. No existing history is rewritten or deleted.

#### Collector field sources and remaining contract gaps

`readMailEvidence` in `reviewer-recruiting-evidence.mjs` is called by the real runner after the
play. It never invokes a provider or deployment-owner query. It collects only approvals already
observed on the recruiter's own live stream and reopens that exact current card. Actor, Space,
thread, run, effect, card, native request hash, addressed draft and timestamps must match. A direct
reply can use the persisted `MailReply.status`, `sentEmailId` and `sentAt` to identify its provider
original. The existing schema's sender field now retains the activation display's already-visible
mailbox. No new card schema or permissions are introduced.

| Required fact | Existing source | Remaining gap / smallest extension |
|---|---|---|
| Tested build | `/ready` response header `x-rakazo-revision`, read before and after | `health.version` is the package version, not a commit; a changed or missing header fails closed. |
| Current human approval | `EffectApprovalAnsweredPayload` on `threads/subscribe`; current `AskBlock` | No new endpoint. Missing/revoked/current-card mismatch is unobserved. |
| Direct reply's sent original | `MailReply.sentEmailId` and `sentAt` on the same approved card | No subject, recipient-only or next-message inference. |
| Campaign first email's exact original | Existing actor-scoped `recruitingSendReceipts` returns effect/card and campaign delivery facts | It has no per-message provider ID bound to that effect. The smallest extension is a per-recipient original-ID receipt from the existing send-record owner, consumed by the current private observer; do not synthesize it from campaign/recipient/time. |
| Native inbound consumption and visible notification | Source-aware messages expose `runId` and request-message ancestry | They do not expose the inbox wake's `checkinReplyIds`, `operationId` and `deliveredAt`. The smallest extension is a narrowly projected native-input/inbox linkage in the existing private role reviewer, under its unchanged synthetic-account/role/session checks. No public raw session-input payload is needed. |
| Real test email received | Current `readTestDeliveries` uses `/__e2e/recipient-mail` | That endpoint is an emulator. It is always labelled `fixture`; an independently authorized real recipient-inbox readback contract is still absent. |

The existing deployed role reviewer only reads a current, newly created synthetic account and
role with live session proof; reused shared QA accounts remain excluded. This change does not
widen those checks, run that reviewer on shared data, or construct new table joins. Missing facts
are returned as explicit `missing` codes and cannot produce verified Stage history.

Only the three P1 journeys (`test-email-then-change-follow-ups`, `real-mailbox-candidate-reply`,
`find-email-lookup`) require at least 9/10 plus complete direct evidence and no veto. Other
journeys retain their existing 8/10 threshold. Lookup proof binds saved contact results and
actual per-person grading to the same role, requirement revision and source; a graded provider
original must have the same stable LinkedIn identity. Saved judge-level findings can prove an
existing grade without a new unrelated provider call. Fixture inbox/scoring observations are
never `verified` Stage proof, even when their configured frontend origin names Stage.
