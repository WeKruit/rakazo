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
`MEMORY.md` and effect counts. The same recruiter's `artifacts/get` verifies the exact bytes
and version of any referenced text file. Only independent reviewers receive these observations.
A missing session, unavailable read, or ambiguous role is recorded as unobserved. Existing
shared and customer accounts are excluded.

Search and latency: `recruiting-latency.mjs`, `first10-suite.mjs`, `global-recruiting.mjs`,
`global-recruiting-chat.mjs`, `tool-timing.mjs`, `slow-tool.mjs`.

Runs and recovery: `follow-up.mjs`, `failure-recovery.test.mjs`, `workloop-browser.mjs`,
`workloop-task-controls.mjs`, `notification-policy.mjs`.

Exercise native role transport and card recovery against an empty, migrated loopback
`product_role_*` database with `node --import tsx infra/acceptance/product-role-return.mjs <scenario>`.
Choose `duplicate`, `refuse`, `crash`, `uncertain`, `receiver`, `published`, `edit`, `withdraw` or `stop` and use a fresh database
for each run. The real HTTP API, Graphile worker and pinned SDK run with a local Messages provider.
The cases test protocol delivery, process replacement and card identity at zero model cost.

Accounts and cleanup: `account-isolation.mjs` (`account-isolation-checks.mjs`),
`archive-test-copies.mjs`.

`playtest/` and `simulated-customer.mjs` overlap. New conversation tests go to the simulated
customer; `playtest/` is folded into it, not extended. The scripted `real-user.mjs` scenarios were
folded into journeys on 2026-11-29.


Run `python infra/modal/branch_backend.py --candidate-mail /tmp/candidate-mail.json 1.10` from the repository in the authorized Modal test environment. The optional final number caps the Sonnet test gateway in USD (maximum 3). `product-candidate-correspondence.mjs` provisions an isolated PostgreSQL database and synthetic mailbox, wakes the production recruiter through its webhook, waits for the public approval card, and compares the provider receipt with the approved email and its timestamp, and follows the candidate’s next contact-bearing message into the same role. The JSON report contains the complete synthetic correspondence and an independent model review.
