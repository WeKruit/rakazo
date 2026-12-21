# Interface alignment, 2026-12-20

Answers to the interface review. The directory skeleton stays. These are the entry points, the deletion limits, and the baseline. Product behavior from `#2651` (`54ac5df`) is kept. Directory moves do not rewrite it.

## 1. One write point per operation — already implemented for the operations below

Web and mobile call the API through `contracts/rpc`. They do not import server packages. Each entry keeps its own auth and replay check, then calls one transaction.

| Operation | Page | Tool | Shared write | Receipt |
| --- | --- | --- | --- | --- |
| Shortlist | `recruiting.setCandidateShortlist` | `recruiting_shortlist` | `setCandidateShortlistInTransaction` in `packages/domain/roles/recruiting.ts` | the role's candidate row and revision |
| First email | the send card | `send_email` in `packages/agent/src/tools/connector/send-email.ts` | prepare saves copy and previews new people with `dry_run`; confirm adds them, then sends | `adoptCardConfirmation` in `packages/adapters/src/send-confirmation.ts` |
| Count | Results | the search tools | one count read by chat, Results, and the stop condition | the request's saved count |

Provider clients are still constructed in the API and the worker. They are not imported by the web app. `packages/domain` and `packages/providers` are the target, not a second implementation.

## 2. How the agent receives a change — already implemented

| Input | What happens | Where |
| --- | --- | --- |
| Steer ("this round, 20") | the same request continues; the model reads the words; code does not classify them | `submitConversationInput` in `packages/domain/conversations/session-inputs.ts` |
| Queue | `followUp` and `trigger` stay distinct; a scheduled input is not turned into an immediate steer | `packages/agent/src/runtime/claude-driver.ts` |
| Stop | stop is recorded against the target run | `packages/adapters/src/thread-stop.ts` |
| Confirm | the original card, tool call, effect, and revision are checked | `adoptCardConfirmation` |
| Peer reply | the sender and the original call are kept; a peer result is not a recruiter confirmation | `packages/agent/src/runtime/claude-peers.ts` |

`packages/agent/src/runtime/contract.ts` declares `AgentSessionRuntime`: `drive` and `approvalContext`. `session-driver.ts` calls only those two; `session-runner.ts` binds the Claude implementation, `driveClaudeRecruitingSession`. The unused `open / send / decide / interrupt / events` declarations were removed with the maintainer's approval (2026-12-21). Ordinary and scripted sessions stay on the Pi session host. Moving files does not change input priority.

The context list is `packages/agent/src/runtime/run-context.json`. A compaction restores facts through the session-start hook. A one-round correction stays on that request.

A play that supplies context evidence and then records no run, or fails to read the runs, does not pass. `infra/acceptance/journey-gate.mjs` names that case. A play that does not supply context evidence is unchanged.

## 3. Deletion limits — agreed, and applied

| Piece | Decision | Evidence |
| --- | --- | --- |
| `infra/updater` | restored | `infra/compose/docker-compose.prod.yml` builds `infra/updater/Dockerfile` and the API calls `http://updater:7092` |
| `apps/sdk-proto` | the prototype is gone; the two acceptance journeys import `infra/acceptance/local-emulators.ts` | `product-card-restart.mjs`, `product-candidate-correspondence.mjs` |
| Pi | retained at the session boundary | A read-only check of the production recruiting container on 2026-12-20 returned `AGENT_RUNTIME=pi`. The worker constructs `PiCompletionRuntime`. In `session-driver.ts`, real recruiting sessions go to Claude. Claude MCP invokes the shared tool operations directly. Only the Pi path wraps them for scheduling and replay. The environment setting does not measure how many sessions use Pi. |
| `adapter-kit` | kept | Port types live in `packages/domain/ports` and the kit re-exports them. `packages/db/src/board-live.ts` and `message-thinking.ts`, plus domain operations, still import its job and notification types. Removing the package while those callers remain would not compile |
| Computer, voice, connectors, board, cloud agents, teaching, owner-only UI | not deleted in this change | callers were still wired. Delete only after those callers compile and the tests that cover them pass |

Database tables and migrations stay. No production row count was read here.

## 4. Baseline — `origin/main` at `54ac5df`

`#2651` is merged. This branch now contains it. The tool contract differences against the older `#2649` snapshot are the product changes, not drift to revert:

- `recruiting_research` accepts a company
- `recruiting_feedback` can remove a person from a role
- `add_shortlist_leads` has `dry_run`, used by the send card preview

`pnpm check:standard` runs `pnpm check:layers`. The layer baseline is this tree, and it may only shrink.

Two PostgreSQL assertions that fail on `54ac5df` and passed more often on `4aa562a` are product semantics, not something a directory move should edit:

1. A newer approval after a same-round rejection is the decision that stands. A late retry must not overwrite it.
2. Feedback may store the model's non-verbatim summary. The recruiter's words and the model's summary stay distinguishable, and a summary is not an authorization.

Those assertions were not changed here.

## 5. The call chain — what is proven here

The chain is: change the target during search, take a background result, edit the send card, click the old card from the other client, compact, restart.

Proven in this tree by the merged `#2651` code and its tests:

- Prepare previews new recipients with `dry_run` and does not add them (`packages/agent/src/tools/connector/send-email.ts`, `packages/adapters/src/mcp-connector.test.ts`).
- Confirm adds those people and then sends. Cancel does not.
- An old card is not accepted while a newer typed decision is unread or answered in another run (`packages/adapters/src/send-confirmation.postgres.test.ts`).

Not run here: the combined journey on a fresh database with two clients, a compaction, and a restart. No email was sent.
