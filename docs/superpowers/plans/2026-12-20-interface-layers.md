# Restructure plan: interface layers for rakazo and headhunter-agent

Step 1 of the restructure (plan only, nothing moved). Written 2026-12-20 on rakazo main `4aa562a` and headhunter-agent main `12f77ae`.
Inputs: Workloop's written answers about how they build their agent, our coding-guardrails research, the current tool layout, the tool-refusal audit, the 12-07 layout plan (`2026-12-07-code-layout.md`), and the industry sources in section 3.
Trees of today's code (5 levels, file and line counts) are in the project's shared restructure folder.

Step 2 (moving files) starts only after rakazo #2646 and #2647 are on prod.

---

## 0. The problem in one paragraph

To audit one thing today you open four to six files in three packages. One agent tool lives in 3–5 files and three registries; `send_email` alone runs through `send-email.ts → connector/catalog.ts → instantly-native-writes.ts (4,325 lines) → campaign-send-card.ts → send-cards.ts`. `packages/adapters/src` has 242 non-test files at its root, mixing Exa, Instantly, Google, sandboxes, voice, the Pi runtime and recruiting code. Seven files are over 3,000 lines (`db/recruiting.ts` 8,488, `api/router.ts` 8,090, `recruiting-reads.ts` 5,036, `instantly-native-writes.ts` 4,325, `mcp-connector.ts` 3,967, `contracts/recruiting.ts` 3,379, `mobile/thread.tsx` 4,406). Nothing checks which layer may import which. The same shape shows in the agent: a refusal can come from any of those places, which is why "one problem here, one refusal there" keeps happening. About a third of the code is upstream rakazo features we don't use (section 7).

---

## 1. What we take from Workloop

Workloop is a general agent: an 18-tool core, 375 tools behind search, a ~900-token harness prompt, and procedures in skills. We are a recruiting product on the Claude Agent SDK, so we keep our scaffolding where it is needed (long searches, role sessions, the send confirmation), but every piece of it must sit in a named layer behind one interface.

### 1a. Adopted in this restructure (structure and checks only, no behaviour change)

| # | Workloop practice (their words / their file) | Our rule | Enforced by |
|---|---|---|---|
| W1 | Each pair of layers talks through exactly one interface; "Dependencies point from cmd and internal into pkg"; controllers accept only `I*Manager` ports | Six layers (section 4), one interface each, imports only go down | dependency-cruiser in `check:standard` |
| W2 | One registry from tool name to handler; catalog table names the owning service | One `tools/registry.ts`; one folder per tool | registry test + depcruise (tool code outside `tools/` refused) |
| W3 | "One service method per operation; UI and agent are adapters." The tool adds only session, limits, source tag | Every business operation is one function in `domain/`; API route and tool both call it | operations table + generated parity test (W8) |
| W4 | Capability index generated, never hand-written | `TOOLS.md` (tool → file → effect → every refusal it can return) generated from the registry | `pnpm gen:tools --check` in `check:standard` |
| W5 | Prompt capped by a test (`TestPrompt_FitsTheBudget`, 12,000 chars) | Kruit and role system prompts get a size test at today's size (ratchet, may only shrink) | unit test |
| W6 | Marshal/pin tests keep tool definitions stable | `tools.snapshot.json`: every tool's exposed name, description, input schema, alwaysLoad, effect | snapshot test; must be byte-identical across every move PR |
| W7 | Prompts and playbooks are plain files; skills are SKILL.md folders | System prompt text in `agent/prompts/*.md`; recruiting skills as `agent/skills/<name>/SKILL.md` | rendered-prompt snapshot identical |
| W8 | Recommended to us: "one operations table (operation → service method → UI route → tool name → 'agent excluded because…'); generate a test that fails when a route or tool appears without a row" | `docs/operations.md` table + test | unit test |
| W9 | Size caps enforced in code, not prompt rules (their own gap: proactivity.md 3,200 of 3,000) | File-size ratchet; AGENTS.md / per-package AGENTS.md / MEMORY-style files capped | `check:standard` |
| W10 | "Fix only causes that recur"; "remove ambiguity rather than add rules"; one owner per rule | Already our P10/P12; restated in the dev loop (section 6) | judge + review |

### 1b. Queued after the restructure (these change behaviour, so they are not pure moves; each one gets its own eval)

| Workloop practice | Our state today | Follow-up |
|---|---|---|
| One error type: model-facing + log-facing message; "every error names its next step"; a test that every tool error has a model-facing message | Tool results are MCP `isError` + field facts (12-20, #2644), but errors are built in many files; the refusal audit lists them by hand | One `toolError()` shape in `agent/tools/errors.ts`; test that each registered tool's refusals are listed in TOOLS.md |
| ~20 visible tools, rest behind search; register meta-tools always so the tool list never changes shape (prompt cache) | Tool search on, 6–8 always loaded (#2632) | Keep; the registry marks `alwaysLoad` in one place |
| Long work as jobs whose end arrives as a message; nothing polls | SDK background tasks on (#2644), not yet proven on stage | Owned by long-search thread |
| Cards are views of one pending decision; click, typed reply or agent all answer the same record; typed reply cancels the wait | Card answer = tool result (11-29) | Check against the operations table |
| Compaction summary keeps "Previous Mistakes", verbatim numbers and the user's own requests | SessionStart(compact) hook restores state (run-context.json) | Compare template, later |
| Scenario playtest gates prompt changes; judge quotes the rule broken; ≥2 samples; scores move ~0.2 between identical runs | simulated-customer journeys + judge exist, gate is manual | Make the journey gate a required check (section 6) |

### 1c. Not adopted

- Their own Go harness, event log and job tree: we use the Claude Agent SDK as shipped (AGENTS.md rule 10).
- Nightly "dreaming" memory consolidation and self-written profile: not now.
- Their known gaps, which we must not copy: product tool errors returned as HTTP 200 success, MCP `isError` counted as success, no CI gate for behaviour, drift controls only in prompts.

---

## 2. File structure: Workloop vs us

| | Workloop | rakazo today | rakazo target |
|---|---|---|---|
| Agent loop | `wattson/pkg/agent` (own Go harness) | `adapters/src/agent-session/` mixed with 242 loose files; Pi runtime still present | `packages/agent/runtime/` = Claude Agent SDK wiring only |
| Tools | `pkg/tools` (Tool[In,Out] + Spec), product tools: one registry `tool_handlers.go` (144) | 3 catalogs; description in `builtin-tools.ts`, schema in `contracts/recruiting.ts`, handler by topic, mail tools inside a 4,325-line file | `packages/agent/tools/<tool>/` + `registry.ts` |
| Prompt | harness 616 words + `looper/prompt.md` ≤12k chars (tested) + 10 playbooks | `system-prompt.ts` 25 KB of TS strings, no size test; skills are TS strings inside `recruiting-defaults.ts` (73 KB), copied into each account's database rows | `agent/prompts/*.md` + size test; `agent/skills/*/SKILL.md` |
| Business operations | `internal/managers` (I*Manager ports), called by controllers and tool handlers | spread over `db/src/recruiting*.ts` (60+ files), `adapters/src/recruiting-*`, `core` | `packages/domain/<area>/` |
| Storage | `repos.Store` (Postgres / Fake) | `packages/db` (schema + queries + business logic mixed) | `packages/db` = schema, migrations, client, query helpers only |
| Providers | `pkg/llm/*.go`, MCP JSON files | Exa, Instantly, Google, Jev… loose in `adapters/src` beside emulators of retired features | `packages/providers/<vendor>/` with its emulator |
| HTTP | Gin controllers accept only manager ports | `api/src/router.ts` 8,090 lines | `apps/api/src/routes/<area>/`, `webhooks/<provider>.ts` |
| UI | React SDK + web app | `apps/web/src/pages` (303 files, 60 loose) | `apps/web/src/features/<area>/` |
| Repo rules | repo `AGENTS.md` with invariants; prompt-size and pin tests | one AGENTS.md (151 very long lines, 51 KB) mixing product policy and code rules; LESSONS.md is 174 KB; 7 check:standard rules | short root AGENTS.md (map) + one per package + path rules + depcruise |

---

## 3. How the industry does it (sources read)

### 3a. Repo layout for agent products
- **Layered, forward-only dependencies, checked by machine.** OpenAI's Codex team (all code written by agents): code may only depend "forward" through "Types → Config → Repo → Service → Runtime → UI", cross-cutting concerns enter through Providers, "enforced mechanically via custom linters … and structural tests", and the lint messages "inject remediation instructions into agent context". They also statically enforce structured logging, naming conventions and file-size limits. [OpenAI, Harness engineering](https://openai.com/index/harness-engineering/)
- **Agent folders.** Mastra's recommended layout: `src/mastra/{agents,tools,workflows,mcp,scorers}` with one `index.ts` entry. [Mastra project structure](https://mastra.ai/docs/getting-started/project-structure). MCP servers: `tools/` with one file per tool holding description + schema + handler and one registration point ([mcp-builder guide](https://huggingface.co/spaces/Luminia/README/blob/main/mcp-builder/reference/node_mcp_server.md), [118-tool server write-up](https://dev.to/ievgen_ch/anatomy-of-a-118-tool-mcp-server-how-we-organized-the-chaos-3h9a)). Anthropic: fewer consolidated tools, namespaced names, actionable errors ([Writing effective tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)).
- **Ports and adapters** for providers, **Bulletproof React** feature folders for the web app (already in our 12-07 plan: [AWS hexagonal guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/hexagonal-architectures/best-practices.html), [Bulletproof React](https://github.com/alan2207/bulletproof-react/blob/master/docs/project-structure.md)).

### 3b. Constraining agent coding in the code itself
- **Rules that matter go in checks, not prose.** Claude Code: "For a rule you don't want left to Claude's judgment, use a hook, a deny rule, or a managed setting"; "If you keep adding emphasis to a CLAUDE.md line and Claude still misses it, that line belongs in a hook." [Claude Code best practices](https://code.claude.com/docs/en/best-practices)
- **Import-graph rules:** [dependency-cruiser](https://github.com/sverweij/dependency-cruiser) (forbidden/allowed from→to, no-circular, known-violations baseline so old debt passes and new violations fail). Dead code: [Knip](https://knip.dev/). We use Biome, so not eslint-plugin-boundaries.
- **Per-folder instruction files:** the closest AGENTS.md to the edited file wins; keep the root for repo-wide rules and put package commands in each package; don't copy root rules down ([agents.md monorepo guide](https://www.mintlify.com/agentsmd/agents.md/guides/monorepos)). OpenAI's main repo had 88 AGENTS.md files.
- **Comments for agents.** Community practice is "anchor comments" (`AIDEV-NOTE:` etc.) that agents grep before editing ([diwank, Field notes from shipping real code with Claude](https://diwank.space/field-notes-from-shipping-real-code-with-claude)). A small benchmark found a note at the point of use worked where the same rule in a file header failed ([Caio Pizzol, Comments matter when the code does not](https://caiopizzol-com.pages.dev/writing/comments-matter-when-the-code-does-not)). No standard exists; treat as practice.
- **Hooks:** PostToolUse format after each edit; Stop hook runs typecheck + layer check and sends the agent back on failure ([Claude Code hooks](https://code.claude.com/docs/en/hooks)).
- **Recurring cleanup:** OpenAI runs background agents that open small refactor PRs against "golden principles" ("garbage collection").

### 3c. Project memory for coding agents
- **Claude Code** ([memory docs](https://code.claude.com/docs/en/memory)): CLAUDE.md (or AGENTS.md) above the working directory loads at launch, subdirectory ones load on demand when Claude touches a file there; "target under 200 lines per CLAUDE.md file"; `.claude/rules/*.md` with `paths:` frontmatter load only for matching files; `@path` imports don't reduce context cost; auto memory = `MEMORY.md` index (first 200 lines / 25 KB loaded) + one topic file per memory.
- **OpenAI**: AGENTS.md "roughly 100 lines … serves primarily as a map"; "the repository's knowledge base lives in a structured `docs/` directory treated as the system of record."
- **Workloop**: repo AGENTS.md invariants; plan docs deleted once landed; agent memory = git-committed Markdown with a source link on every line, staleness windows, one home per fact; their weak point is that caps are only prompt rules.

### 3d. What we take
1. Root `AGENTS.md` (51 KB today) becomes a ~100–150-line map: layer table, where each thing goes, exact commands, links. `CLAUDE.md` stays `@AGENTS.md`.
2. Product principles P1–P27 move word-for-word to `docs/product/principles.md`, loaded through a path-scoped rule for `packages/agent/**`, `packages/domain/**` and `apps/web/**` (no text change).
3. One `AGENTS.md` per package and per layer folder (≤60 lines): what it owns, its one interface, what may import it, how to test it. A check refuses a layer folder without one.
4. `.claude/rules/tools.md` (`paths: packages/agent/tools/**`): the tool-writing rules; `.claude/rules/providers.md`, `.claude/rules/web.md` likewise.
5. Comments: no restating code. A `WHY:` comment at the point of use only for a non-obvious constraint, citing its source (`P17`, a LESSONS line, a provider doc URL). Each tool's `index.ts` starts with a one-line JSDoc of what it does; the description text itself is the tool's contract.
6. Repo memory: `docs/LESSONS.md` stays (our "Previous Mistakes") but is 174 KB: split by layer into `docs/lessons/<area>.md` with a short index, loaded by path rules; decisions go to `docs/decisions/YYYY-MM-DD-<topic>.md` (one per decision, ADR style); plans under `docs/plans/` are deleted or archived once landed (113 plans today, most landed). User decisions about the product stay in project memory, not the repo.
7. Caps in code: AGENTS.md files, prompts and LESSONS.md have size checks.

---

## 4. Layer map (target)

Imports go only down this list. `contracts` (shared types and Zod schemas) and `logging` may be imported by any layer. `core` stays as pure logic with no IO, shared by UI and server.

| # | Layer | Folder | Owns | Its one interface | May import |
|---|---|---|---|---|---|
| 6 | UI | `apps/web/src/features/<area>/`, `apps/web/src/shared/` (+ mobile/desktop if kept, section 7) | rendering, cards, forms | calls the API client from `contracts/rpc` | contracts, core, ui-web, ui-tokens, chat-ui |
| 1 | Input | `apps/api/src/routes/<area>/`, `apps/api/src/webhooks/<provider>.ts`, `apps/worker`, `packages/agent/input/` | auth, parsing; every user input (text, image, PDF, zip, docx, link) turned once into SDK content blocks | routes call `domain` operations or `agent.input.deliver(message)` | agent (input, runtime entry), domain, auth, contracts, core |
| 2 | Agent runtime | `packages/agent/runtime/` (+ `hooks/`, `prompts/`, `skills/`, `run-context.json`) | Claude Agent SDK as shipped: session per role, Kruit, hooks, compaction, background tasks, hand-offs; our scaffolding, each piece with the SDK doc it uses | `runtime/contract.ts` (exists) | agent/tools registry, agent/input, domain, contracts |
| 3 | Tool interface | `packages/agent/tools/<tool-name>/index.ts` (+ `index.test.ts`), `registry.ts`, `errors.ts`, generated `TOOLS.md`, `tools.snapshot.json` | name, description, input schema, effect (read/internal/send), handler, refusals | `registry.ts` is the only list of tools | domain, contracts (never db, never providers) |
| 4 | Domain | `packages/domain/<area>/` (roles, candidates, search, judge, outreach, mail, interviews, crm, accounts, billing, approvals, jobs, files) | one function per business operation, reads, permissions, spend caps, stage delivery check, receipts; owns the port interfaces providers implement | `domain/<area>/index.ts` | db, providers (through ports), contracts, core |
| 5a | Storage | `packages/db/` | Prisma schema, migrations, client, query helpers; no business rules | `db/index.ts` | contracts |
| 5b | Provider | `packages/providers/<vendor>/` (exa, jev, instantly, fullenrich, contactout, leadmagic, google, anthropic-gateway, cloudflare, stripe, infisical) | raw calls; returns the provider's actual answer; emulator next to it | `providers/<vendor>/index.ts` implementing a domain port | contracts, logging |

The four allowed gates (send confirmation, spend cap, stage delivery, security) live only in `domain` and carry the existing `// allowed-gate:` tag, so TOOLS.md can list them per tool.

---

## 5. Move map (old → new)

Rules for the mover (scratch script, not committed, as in #2140/#2145): `git mv`, rewrite relative and package imports, rewrite repo-wide path strings (`check-dev-standard.mjs` AGENT_BEHAVIOUR_PREFIXES, `db/src/client.ts` WRAPPER_FRAMES, Modal image paths, journey files), organize-imports only. File-by-file CSV is generated from these rules as the first commit of step 2 and reviewed there.

### rakazo

| From | To |
|---|---|
| `adapters/src/agent-session/claude-*.ts`, `session-*.ts`, `postgres-session-storage.ts`, `run-*.ts`, `room-catchup.ts`, `resident-sessions.ts`, `hooks/`, `runtime/contract.ts`, `run-context.json` | `packages/agent/runtime/` |
| `agent-session/message-attachments.ts`, `recruiter-reply.ts`, `routine-input.ts`, `role-context.ts` | `packages/agent/input/` |
| `agent-session/system-prompt.ts` (text) | `packages/agent/prompts/*.md` + `prompts/index.ts` (assembly only) |
| recruiting skills: TS string constants in `core/src/recruiting-defaults.ts` (`RECRUITING_DEFAULT_SKILLS`, copied into each account's DB rows) | `packages/agent/skills/<name>/SKILL.md`, read by the same provisioning; text byte-identical |
| `builtin-tools.ts` (descriptions), `agent-session/tools/{builtin,recruiting,connector,coordination}/*`, mail tool parts of `instantly-native-writes.ts` and `mcp-connector.ts`, `send-cards.ts`, `campaign-send-card.ts`, `connector-reply.ts` | `packages/agent/tools/<tool-name>/` (one folder per exposed tool, ~71) + `registry.ts`; shared plumbing (`contract.ts`, `factory.ts`, `parameters.ts`, `operation.ts`, `confirmation.ts`, `effects.ts`, `runner.ts`) → `packages/agent/tools/_kit/` |
| Agent-only Zod schemas in `contracts/recruiting.ts` | the tool's folder; schemas the web also uses stay in `contracts/recruiting/<area>.ts` (file split) |
| `db/src/recruiting*.ts` (~70 files incl. 8,488-line `recruiting.ts`), `adapters/src/recruiting-*.ts`, `adapters/src/recruiting/{roles,candidates,search,judge,scheduling}/`, `recruiting-reads.ts` | `packages/domain/<area>/` split by operation (roles, candidates, search, judge, interviews, outreach, crm, inbox) |
| `instantly-*.ts`, `mail-*.ts`, `gmail-*.ts` (Gmail stays removed for recruiters), `smtp-email.ts`, `mailbox-*.ts`, `own-mailbox-sends.ts`, `open-sending-address.ts`, `stage-delivery.ts` | business part → `domain/outreach/`, `domain/mail/`; REST client + emulator → `providers/instantly/` |
| `web/exa/`, Jev/judge clients, contact-lookup clients, `google-calendar-*`, Cloudflare worker client, `stripe/`, `secrets/infisical/` | `packages/providers/<vendor>/` |
| `approval-*.ts`, `send-confirmation.ts`, `standing-send-approval.ts` | `domain/approvals/` |
| `background-job-handlers.ts`, `job-reconciler.ts`, `child-jobs.ts`, `wakeup.ts`, `stuck-work.ts`, `stop-work.ts`, `thread-stop.ts` | `domain/jobs/` (scaffolding for long tasks; README lists the SDK mechanism each uses) |
| `packages/adapter-kit` | port interfaces → `domain/<area>/ports.ts`; package removed |
| `apps/api/src/router.ts` (8,090) and `recruiting*.ts`, `*-webhook.ts` | `apps/api/src/routes/<area>/*.ts`, `apps/api/src/webhooks/<provider>.ts` |
| `apps/web/src/pages/recruiting/` (178 files), `pages/shell/`, loose pages, `lib/` | `apps/web/src/features/{recruiting,chat,settings,auth,files}/`, `shared/` |
| `docs/wekruit/handoff-*`, `docs/handoff/`, `docs/wekruit/recruiting-uiux-2026-10-31/` (proof screenshots) | project shared folder `archive/` (out of the repo; history stays in git) |
| `docs/superpowers/plans/` | landed plans → archive; open ones → `docs/plans/` |

### headhunter-agent

Small already (35k lines of apps, 26k of Supabase). Same checks and per-package AGENTS.md; `supabase/functions/mcp/tools/crm.ts` (1,333) split one file per tool; `apps/gateway` (16k lines, Slack/ACP/native gateway) checked for use first (section 7).

---

## 6. Checks that enforce the layers, and the dev loop

### Checks (added first, in report mode against a baseline, then made blocking)
1. **dependency-cruiser** layer matrix (section 4) + no-circular, with a known-violations baseline that may only shrink. In `pnpm check:standard`; message names the fix ("tool handlers call domain/<area>, not db: see packages/agent/tools/AGENTS.md").
2. **Tool registry checks:** no tool description/schema outside `agent/tools/`; `tools.snapshot.json` identical; `TOOLS.md` regenerated and unchanged.
3. **Prompt snapshot + size cap** (rendered Kruit and role prompts identical; length ≤ today's).
4. **Operations table test** (Workloop W8): every API write route and every tool has a row in `docs/operations.md` or a written reason.
5. **Knip** for unused files, exports and dependencies (baseline, shrink-only).
6. **File size:** new files ≤ 800 lines; existing big files baselined, may only shrink. Root of `adapters/src` closed to new files (then the package disappears).
7. **Folder AGENTS.md present** for each layer folder and package; root ≤150 lines, package ≤60.
8. **Claude Code project hooks** (`.claude/settings.json`): PostToolUse(Edit|Write) → `biome check --write <file>`; Stop → typecheck + depcruise on changed packages, exit 2 sends the agent back. Dev tooling only; nothing touches the recruiter's path.

### Dev loop (numbered; T = tool-enforced, C = convention)
1. **Idea** → a board row (gap board / Kanban card) with the recruiter-visible symptom. C
2. **Learn first**: read SDK doc / provider doc / how mature teams do it; cite in plan. C (`sdk-doc` rule is T for runtime code)
3. **Plan** in `docs/plans/` (writing-plans skill); deleted or archived when landed. C
4. **Reproduce** with a journey or offline eval, watch it fail. C (named in PR: `Eval:` line, T by check:standard)
5. **Change** in the owning layer folder only. T (depcruise, file-size, registry checks, hooks)
6. **Unit / Postgres / typecheck / check:standard**. T
7. **Behaviour**: same journey ≥2 samples on the branch backend (`sim:branch`); fix only causes that recur. C now → T once the journey gate is a required check
8. **Review** with `requesting-code-review`. C
9. **Stage** via release thread, one batch; suite once. C
10. **Prod**, then full prod run; lesson line in `docs/LESSONS.md` for any miss. C

### Proof for every move PR
- Deterministic (all required): typecheck of every package, unit suite, Postgres suites when `db`/`domain` moved, `check:standard`, `tools.snapshot.json` and rendered prompts byte-identical, `git diff -M` shows renames (≥90% similarity) and import lines only.
- Conversation suite: one baseline of the fixed suite on stage before the first move (2 samples: send-to-test-contact story, zip/screenshot/Ashby-link stories, open-role journeys); every PR that moves `packages/agent` replays the same journeys on its branch backend; after each stage batch, the full suite again and per-goal results compared with the baseline. Because identical runs vary (Workloop measured ±0.2 on a 5-point judge), "equal" means the same goals pass across 2 samples, and a moved byte-identical tool/prompt set is the primary proof.

### PR order (after #2646/#2647 on prod)
0. Checks in report mode + baseline + snapshots + TOOLS.md generator (no moves).
1. Deletions of unused upstream features (section 7), one PR per feature, with their tests, routes and settings.
2. `packages/providers/`.
3. `packages/agent/tools/`: three catalogs → one registry, one folder per tool.
4. `packages/agent/{runtime,input,prompts,skills}`.
5. `packages/domain/` (split `db/recruiting.ts`, `recruiting-reads.ts`, `instantly-native-writes.ts`, `mcp-connector.ts` by operation).
6. `apps/api/src/routes/`, `apps/web/src/features/`.
7. Checks to blocking; AGENTS.md slimmed and per-package files added; LESSONS line.
8. headhunter-agent, same pattern.
Files other open PRs are editing wait for the next batch. Each batch is handed to the release thread; one stage build per batch.

---

## 7. Upstream rakazo we don't use: delete list

The maintainer decided 12-20 that we no longer follow the upstream base. Part of this was already approved 11-30 (computer/sandbox/desktop runtime, voice/dictation, board, child-bots/team bridge, Composio, with their tests) and never done. Sizes measured on `4aa562a` (TS/TSX/MJS/PY lines incl. tests).

| Feature (upstream) | Where | Size | Evidence it's unused | Status |
|---|---|---|---|---|
| Computer / sandboxes / remote desktop (CreateOS, Box, E2B, Daytona, Railway, Docker, Linux desktop, noVNC, terminal) | `adapters/src/computer-*`, `*sandbox*`, `desktop-*`, `linux-desktop`, `core/src/node/{novnc,screen,terminal,desktop-runtime}*`, `infra/sandboxes/`, `web components/computer` | ~37,600 lines | recruiters have no shell/write_file since #1993; approved for deletion 11-30 | approved, delete |
| Voice, dictation, calls (Fish Audio, Cartesia, ElevenLabs, OpenAI voice) | `adapters/src/*voice*`, `api/src/voice.ts`, web `call/`, `dictation*`, Voice settings | ~7,000 | approved 11-30; settings owner-only since #2066 | approved, delete |
| Composio / Pipedream / generic third-party connectors | `composio-*`, `pipedream-*`, `graphql-connectors`, `.agents/skills/composio` | ~5,800 | recruiters get only Gmail/Calendar connector rows; Composio approved 11-30 | Composio approved; Pipedream same class |
| Child bots / team-chat bridge / messaging platforms (Slack/Sendblue team chat) | `child-bots.ts`, `api/src/team-chat-*`, `adapters/src/messaging/` | ~7,100 | approved 11-30 (expo-push stays if mobile stays) | approved, delete |
| Board | `db/src/board*.ts` + UI | — | approved 11-30 (#2014 removed mobile board) | approved, delete |
| Pi runtime (old harness) and its model OAuth/catalog | `adapters/src/pi-*.ts`, `scripted-runtime`, `turn-end-guard`, `lazy-tool-catalog`, `agent-session/tool-search.ts`, `@earendil-works/pi-*` deps (52 importing files) | ~14,100 | product runs on the Claude Agent SDK; `env.ts` still defaults `AGENT_RUNTIME=pi` and tests use it, so the prod runtime value is read from Modal config before deleting | delete after that read |
| Cursor cloud agents | `cloud-agent*`, `cursor-*`, `CloudAgentCard` | ~1,900 | developer feature | delete |
| Teaching sessions | `teaching-*`, web `teach/`, `api/src/taught-skills.ts` | ~2,300 | developer feature | delete |
| Browser tools | `browser-*`, `computer-browser`, `fake-browser` | ~1,400 | part of computer runtime | delete with computer |
| Plugins overlay, model connections/settings, bot admin, spaces dialogs, developer sidebar | web `PluginsOverlay`, `ModelSettings*`, `model-connect`, `pi-oauth*`, `DeveloperSidebar` | ~9,000 | owner-only since #2066; recruiters never see them | delete (deployment owner diagnostics kept if the person wants them) |
| Routines (scheduled agent runs) | `routine-*`, Routine pages | ~3,200 | person 12-20 22:14: keep | keep |
| `apps/sdk-proto` | 4,700 | prototype, not deployed | delete |
| Electron desktop app + updater | `apps/desktop`, `infra/updater`, `docs/desktop-release.md` | ~6,200 | person chose 12-20 22:14: web + phone stay, desktop goes | decided, delete |
| Expo mobile app | `apps/mobile` | ~33,700 | person chose 12-20 22:14: keep | keep |
| Marketing site | `apps/www` | ~10,000 | person 12-20 22:14 "这两个都要" read as keep | keep |
| Upstream docs | `VISION.md`, `SETUP_PROMPT.md`, `CONTRIBUTING.md`, `docs/self-host*.md`, `docs/computer-runtime.md`, `docs/desktop-release.md`, `docs/mobile-release.md`, `docs/bot-secrets.md` | — | describe the upstream product | delete (mobile/desktop docs follow their decision) |
| headhunter-agent `apps/gateway` (Slack, ACP, native gateway, capability-skills) | 16,100 | old Grokbot-era gateway; check deploy config before deleting | check, then delete |

Deletion PRs: Knip and a reachability read (route, tool, env, cron) prove each one; tables are dropped in their own migration PRs after a prod read-only row count; each PR runs unit + Postgres + typecheck + check:standard and the baseline journeys once.

---

## 8. Decisions for the person
1. Surfaces: DECIDED 12-20 22:14, web + phone stay, desktop app deleted (AGENTS.md surface line updated in the same PR). `apps/www` kept.
2. Routines: DECIDED 12-20 22:14, keep.
3. Recruiting skills: DECIDED 12-20 22:14, move to `packages/agent/skills/<name>/SKILL.md`, text unchanged. Correction 22:30: they were never DB-only; their source is TS strings in `core/src/recruiting-defaults.ts`, copied into DB rows per account.
