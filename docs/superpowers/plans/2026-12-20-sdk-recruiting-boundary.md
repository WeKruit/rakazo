# Recruiting through the native agent SDK implementation plan

> **For agentic workers** Work in the indicated files, reproduce each failure first and keep independent changes separate. Check off verified changes only.

**Goal** — A recruiter describes work, changes it mid-turn and sees the saved outcome in chat and on the page. Nobody has to install a supplier, learn its syntax or repeat a decision to satisfy the runtime.

**Architecture** — Use one [SDK loop](https://code.claude.com/docs/en/agent-sdk/agent-loop) per conversation. Kruit routes original requests and reports receipts. A role chooses the work. Skills convey methods. Tools validate structured inputs, execute shared domain operations and expose evidence. Product storage owns durable identity, permissions, spend, decisions, effects and notifications.

**Tech stack** — TypeScript, Claude Agent SDK, MCP, Zod, PostgreSQL, Prisma and Vitest.

**Spec** — [Interface alignment](../../decisions/2026-12-20-interface-alignment.md), [product principles](../../product/principles.md), [development standard](../../product/development.md) and [runtime operations](../../../packages/agent/src/runtime/contract.ts).

## Global constraints

Keep the shared transaction behind RPC and tools. Keep durable background receipts when the SDK process ends. Preserve private peer content, account and role scope, monthly limits, immutable send approval and delivery restrictions. No additional planner, text classifier, language switch, supplier installer, hidden search or imitation of a recruiter. Do not infer a person's background from an address or a link. Keep existing non-recruiting callers. Changes to the SDK belong inside the runtime implementation.

## Review focus

1. Duplicate instructions can disagree with a tool even if its schema validates.
2. A role title identifies a display label. It cannot distinguish two briefs in the same turn.
3. A session can consume multiple inputs. An SDK result may own only some of them.
4. Installing a new product version must not replace or expose a user's private procedure.
5. A stopped or retried conversation must not originate new paid work, lose outstanding obligations or replay an external effect.

## Ownership after integration

| Layer | Owner and entry points | What belongs outside |
| --- | --- | --- |
| UI | Chat, Candidates, Shortlist, Emails, To-do and Interview call RPC and re-read committed state on subscription changes. | A second set of counts, selection inference from labels and hidden duplicate conversations. |
| Agent | `session-runner.ts` binds the SDK adapter. Kruit routes original requests and reports receipts. The role uses the SDK loop, scoped tools and assigned skills. | A host planner, preset tool sequences, forced language and an automatic paid recheck at the end of a turn. |
| Shared operations | The same domain transactions serve tools and API actions. Memory, grants, usage, stable identities, approvals and jobs survive the conversation. | Provider-specific protocols, message rewriting and model choices. |
| Infrastructure | Adapters talk to the database, search, contact lookup, campaign, mail and calendar services. | Choosing whom to contact or treating an uncertain response as a confirmed result. |

Keep ordinary reasoning, research planning, steering, parallel work and summarization in the native agent. Bundle recruiting methods with the product. Give user-authored methods independent ownership and revisions. On each compact, recover the current material, authoritative state and allowed methods. A revoked method cannot be selected by a same-name replacement.

The production recruiting binding still uses Claude. Injecting another query verifies the boundary locally. Replacing it requires exercising the same input, streaming, approval, cancellation and resume behavior with another driver. Non-recruiting sessions still use Pi.

## Acceptance evidence

Trace the earliest divergence between the request, delivered context, visible schema, tool invocation, committed operation, provider receipt and visible UI. For each reported issue record the source, change, build, independent readback, outcome and missing proof. Preserve positive observations. Use a fresh recruiter goal with unscripted turns and approved records. Check the timing of a correction during a search, a separate concurrent request, the first visible person and grade, deduplicated coverage, recipient removals and a declined send. Never treat skipped or unobserved behavior as a pass.

### Task 1. Own opening once

Files in `packages/agent` include `tools/new_role`, `src/runtime/claude-tool-server.ts`, `claude-role-opening.ts` and `claude-peers.ts`. The durable operation lives in `packages/adapters/src/recruiting/roles/role-start.ts`.

- [x] Reproduce two same-title briefs followed by a retry of the first. Check role IDs, source, card and actual input rows. Exercise an untrusted source too.
- [x] Publish and parse one input definition. Bind an optional material reference to the original before writing. One accepted assignment yields one delivery, including on concurrency and replay. Read back what the role stored.
- [x] Run the tool-server, peer and opening tests, including the opening and role-start PostgreSQL suites on disposable databases.

### Task 2. Give one job to each instruction

Files include `packages/core/src/recruiting-defaults.ts`, `packages/agent/skills/*/SKILL.md` and `packages/agent/src/runtime/claude-driver.ts`.

- [x] Inspect what the SDK actually receives. Pin the unwanted repeat of the role-opening procedure and supplier/tool details in the transport.
- [x] Delete recruiting playbooks from SDK startup. Keep visibility, tool discovery and peer transport in the SDK. Put product responsibilities in one role instruction and reusable methods in the assigned skills. Read the tool's live signature.
- [x] Regenerate and check catalog outputs. Run the registry, defaults and mail-turn suites.

### Task 3. Keep the product pack separate from user work

Files include `packages/agent/src/runtime/claude-skills.ts`, `session-load.ts`, `claude-driver.ts` and `packages/agent/src/tools/recruiting/personal-skills.ts`.

- [x] Check a bundled procedure and a personal one with a colliding name, a second owner and role, an update and a delete.
- [x] Ship native [Skills](https://code.claude.com/docs/en/agent-sdk/skills) for assigned procedures. Preserve the origin, owner, role scope and revision of user methods. Never grant a tool because a skill names it. Keep normal hiring independent of user configuration.
- [x] Run focused skill and catalog tests. Check the source, grants and contents seen by the lead and specialists on reload.

### Task 4. Transport inputs and facts

Files include `packages/agent/src/runtime/claude-driver.ts`, `claude-mail-turn.test.ts`, the existing session input code and search receipt readers.

- [x] Reproduce how live steers, queued requests, approval returns and terminal hooks reach the model. Count actual calls made by the host alone.
- [x] Use [streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode), native result UUIDs and [interrupts](https://code.claude.com/docs/en/agent-sdk/user-input) where supported. Keep control signals separate from recruiter content. Remove runtime work selection and unneeded turn-end interventions. Feed factual pending work from its owning operation. Preserve [resume](https://code.claude.com/docs/en/agent-sdk/sessions) and scoped send decisions.
- [x] Check independent inputs, partial result consumption, background work, [hooks](https://code.claude.com/docs/en/agent-sdk/hooks), reconnect, compaction, cancellation and no duplicate side effect.

### Task 5. Integration and acceptance

- [ ] Run `pnpm gen:skills`, `pnpm gen:tools`, `pnpm check:catalogs`, type checks, focused PostgreSQL suites, the broad unit suite, `pnpm check:layers` and the standard against main. Review the diff and commit scoped changes.
- [ ] Review where each decision went. Document actual remaining coupling. No second runtime is verified by a type declaration.
- [ ] On a separately enabled clean build, verify fresh unscripted recruiter requests with real role records, corrected or overlapping requests, private skill reuse, incomplete evidence, readback on another page, a restart and a declined send. Check independent persisted facts against visible replies and supplier receipts. A missing observation is an open acceptance item.
