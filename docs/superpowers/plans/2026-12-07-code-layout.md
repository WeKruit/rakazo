# Code layout: one folder per interface

## Why

The code is hard to find. `packages/adapters/src` holds about 570 files in one flat folder,
`packages/db/src`, `packages/core/src` and `apps/api/src` hold 130 to 180 each, and
`apps/web/src/lib` holds 160. A mail provider, its emulator and the recruiting code that uses it sit
side by side with sandboxes, voice and billing, so nobody can see where an interface starts or which
provider implements it.

## How mature projects do it

- **Hexagonal (ports and adapters).** Group adapters by the port they serve (persistence, messaging,
  payments) and put each provider inside that group, so a provider can be swapped behind the same
  port ([AWS prescriptive guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/hexagonal-architectures/best-practices.html)).
- **Nx library types.** A few kinds of code (feature, ui, data-access, util) and domain folders
  above them; module boundaries follow those folders
  ([Nx library types](https://nx.dev/concepts/more-concepts/library-types),
  [project dependency rules](https://nx.dev/docs/concepts/decisions/project-dependency-rules)).
- **Bulletproof React.** Front-end code is organised by feature (`features/<name>/` with its api,
  components, hooks and types); only truly shared code sits in top-level `components`, `lib`,
  `hooks` ([project structure](https://github.com/alan2207/bulletproof-react/blob/master/docs/project-structure.md)).

## Rules adopted

1. **One folder per interface.** A folder is named for the capability (`mail`, `secrets`, `web`,
   `billing`), not the vendor. The interface type lives in `@rakazo/adapter-kit` or at the top of
   the folder.
2. **One subfolder per provider.** `secrets/infisical/`, `billing/stripe/`, `messaging/expo-push/`.
   A provider's emulator or fake sits next to it.
3. **Tests stay next to the file they test**, with the same base name.
4. **One public entry per package.** `src/index.ts` (and the `exports` in `package.json`) stays the
   only way other packages import; no barrel per folder.
5. **Moves are moves.** A move PR changes paths and import lines only, so `git` sees every file as a
   rename and other branches merge across it.
6. **Retiring code is not moved.** Computer sandboxes, voice, boards and Composio are being removed
   (rakazo #2097); they leave by deletion, not by a new folder.

## Target for `packages/adapters/src`

| Folder | What goes in it |
| --- | --- |
| `agent-session/` | Claude Agent SDK runtime, hooks and tools (already a folder) |
| `secrets/` (`infisical/`) | secret store, bot secrets, run secrets, migration |
| `billing/` (`stripe/`) | billing provider and emulator |
| `tickets/` | ticket tools, changes and wakes |
| `memory/` | memory context, paths, tools, scratchpad |
| `messaging/` (`expo-push/`, `sendblue/`) | team chat, messaging delivery, push |
| `web/` (`exa/`) | web fetch, SSRF guard, network checks, page reader |
| `mail/` (`instantly/`, `gmail/`, `smtp/`) | sending, receiving, mailbox scans, send cards, campaigns |
| `calendar/` (`google/`) | scheduling and calendar approvals |
| `connectors/` (`mcp/`, `pipedream/`) | MCP client, OAuth, connector catalog and safety |
| `models/` (`pi/`, `openai/`) | model catalog, credentials, gateways, usage |
| `approvals/` | approval asks, effects, verification, consent |
| `jobs/` | background jobs, child jobs, wakeups, routines, stuck and stopped work |
| `recruiting/search/` | people search runs, Exa evidence, exclusions, rounds, spend |
| `recruiting/judge/` | judge and profile evidence, language evidence |
| `recruiting/candidates/` | candidate records, contacts, profiles, résumés, logos |
| `recruiting/roles/` | role start, role tool, role context, role writes |
| `recruiting/correspondence/` | candidate mail arrival, materials, replies, check-ins |
| `recruiting/` | the read model (`recruiting-reads.ts`) and shared recruiting tools |
| `skills/` | built-in, agent and personal skills |
| `artifacts/` | artifacts, thread files, plots, PDF |
| `testing/` | shared emulators and fixtures (already a folder) |

## Other packages

- `packages/db`: owned by the data-access interface work (see that thread's design in the
  project folder); this plan does not move it.
- `packages/core`, `packages/contracts`, `apps/api`: the same domain names as above
  (`recruiting/`, `mail/`, `billing/`, `webhooks/`), after adapters settle.
- `apps/web/src`: Bulletproof React feature folders, `features/recruiting/`, `features/chat/`,
  `features/settings/`, `features/routines/`, `features/auth/`; `lib/` keeps only code used by
  several features. `pages/recruiting/` (97 files) becomes the first feature.

## Order

Each batch is one PR that moves one or a few cold groups, type-checks every package and runs the
unit suite. Files that open PRs or other threads are changing wait for the next batch; the first
batch takes `secrets`, `billing`, `tickets`, `memory`, `messaging` and `web`. Mail and recruiting
move after the open mail PRs and the data-access change land. A check in
`scripts/check-dev-standard.mjs` that refuses new files at the root of `packages/adapters/src` comes
last, once the root is empty.
