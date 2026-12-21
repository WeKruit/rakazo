# Rakazo file structure and interfaces

Target structure, adopted 2026-12-20 from the interface review. Directory names are the target. Where today's code still lives somewhere else, the "Today" notes say so. A move does not change product behavior.

**Find code by the change.** What a recruiter sees is `apps/web` or `apps/mobile`. What an agent can do is `packages/agent`. A rule that every entry point must obey is the business operation in `packages/domain`. Prisma, migrations, the client, and query helpers stay in `packages/db`. Connector, send, and job-host code that still calls the agent runtime stays in `packages/adapters`.

## How a request moves

```text
Web / Mobile  use the client from contracts/rpc and call the API over the network
Page action   API → the business operation → the database or a provider port
Chat message  API → the message and session input, committed together → then the worker wakes
Session       runtime reads input and context → the SDK → tools → the same business operation
Card decision API → the original pending record → the original call resumes → one receipt
```

The web and mobile apps do not import the API, the agent, or the database. The API and the worker attach provider implementations to business ports when they start. `packages/domain` and `packages/providers` do not import each other.

## Where the responsibilities live

| What happens | Entry | Who writes the record |
| --- | --- | --- |
| Add someone to a list from Results | RPC `recruiting.setCandidateShortlist` | `setCandidateShortlistInTransaction` in `packages/domain/roles/recruiting.ts` |
| Ask for the same list change in chat | tool `recruiting_shortlist` | the same transaction |
| A message while work is running | `threads.send` → `sendThreadMessage` | `submitConversationInput` in `packages/domain/conversations/session-inputs.ts`, then the existing session wakes |
| Queue a message, or stop | an explicit follow-up, or a stop aimed at a run | `packages/domain/conversations/conversation-session.ts` and `packages/adapters/src/thread-stop.ts` |
| Confirm, edit, or cancel a send | the original card | `adoptCardConfirmation` in `packages/adapters/src/send-confirmation.ts` |
| Kruit and a role hand work across | the original message, with its attachments | `packages/agent/src/runtime/claude-peers.ts` |
| Role requirements or a compaction | one context list | `packages/agent/src/runtime/run-context.json`, read again from the saved records |

`packages/agent/input/` prepares text, attachments, and source. `packages/agent/src/runtime/` drives the session. Per-turn reads and the facts restored after compaction stay on that one list. Steer continues the same session. A queued message, a stop, a confirmation, and a peer reply stay separate. "Change this round to 20" stays on the current request. A long-term preference keeps its source, scope, and the recruiter's words.

## Target tree

```text
apps/web/src/features/<area>/     recruiting, chat, routines, settings, auth, files
apps/web/src/shared/              RPC client and shared UI
apps/mobile/                      Expo, same contracts
apps/www/                         marketing
apps/api/src/router.ts            assembles routes and keeps the public RPC names
apps/api/src/routes/<area>/       auth, parse, call the business operation or deliver a message
apps/api/src/webhooks/<provider>.ts
apps/worker/                      schedules, the queue, recovery
packages/agent/input/             message, attachments, scheduled input, source
packages/agent/src/runtime/       contract, session driver, Claude adapter, context, hooks, run-context.json
packages/agent/prompts/
packages/agent/skills/<name>/SKILL.md
packages/agent/tools/             registry.ts, one folder per tool, TOOLS.md, tools.snapshot.json
packages/domain/<area>/           one public operation per business action; ports.ts only where a provider is required
packages/providers/<vendor>/
packages/db/                      Prisma, migrations, queries, transactions
packages/contracts/               RPC and shared schemas
packages/core/                    pure functions
packages/auth/ packages/logging/ packages/memory/
packages/ui-web/ packages/ui-tokens/ packages/chat-ui/ packages/testkit/
infra/                            acceptance, deploy, and the Compose updater
```

Today the agent package is `packages/agent` (`src/runtime`, `prompts/`, `tools/`). Business operations that used to live in `packages/db/src/recruiting*.ts` are in `packages/domain/<area>/`. Provider clients are in `packages/providers/<vendor>/`. The Instantly send window is there; the Instantly REST campaign client and the connector host remain in `packages/adapters` because they call other adapter modules and the agent runtime. `packages/domain/ports` holds the shared port types, and `packages/adapter-kit` re-exports them. The kit stays while `packages/db` (`board-live.ts`, `message-thinking.ts`) and domain operations still import its job and notification types. Pi stays until the worker and the Claude tool context no longer construct it, and until production `AGENT_RUNTIME` is read.

## Two entries, one operation

```text
Page action  →  RPC  →  business operation  →  database / provider
Chat message →  session → tool → the same business operation
Confirm card →  the original pending record → the same operation continues → the same receipt
```

- **List.** The page and `recruiting_shortlist` both call `setCandidateShortlistInTransaction`. Each entry keeps its own auth and replay check.
- **First email.** `tools/connector/send-email.ts` may save the copy during prepare. New recipients are a preview (`dry_run`). The card shows the recipients, the content, and the time. On confirm, people are added and then the send runs. Cancel adds nobody. A reply stays a separate confirmation.
- **Count.** Chat, Results, and the stop condition read one count. The provider's answer is stored; the page and the tool read that record.

A click that removes someone is read next time from that role's record. "This round, 20" stays on that request. Changing the role's requirements writes a new role revision. A long-term preference uses the existing memory scope. One action does not become a rule for every role.
