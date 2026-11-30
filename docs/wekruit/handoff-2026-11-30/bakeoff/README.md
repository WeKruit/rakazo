# Harness bake-off: shared setup

The original shared fixtures are on `claude/project-thread-ixt919`. The four-harness Modal evaluation and SDK message and approval fixes are on `claude/project-thread-18hcy1` in `apps/sdk-proto/`. See the [decision](verdict.md), [module results](agentic-review.md) and [candidate email transcripts](candidate-email-transcripts.md).

Everything below is shared. The harness is the only part that changes: implement `Harness` from `src/harness.ts`, add it to `HARNESSES` in `src/play.ts`, and run the same journeys.

| Part | File | What it is |
|---|---|---|
| Harness interface | `src/harness.ts` | `open({cwd, sessionId, model, mcp, databaseUrl, ask, approve, onText, onTool})` returns `{send, close, metrics}` |
| Claude Agent SDK | `src/claude-harness.ts` | Only SDK features: streaming `query()`, reference Postgres SessionStore, CLAUDE.md + SKILL.md, AskUserQuestion and approvals through `canUseTool`, remote MCP, `maxBudgetUsd` |
| Recruiting MCP server | `src/recruiting-mcp.ts` | Standalone streamable-HTTP MCP. One URL per role, `<base>/role/<roleId>/mcp`, with a bearer token from `forRole()`. Tools: `recruiting_role`, `calibration_round`, `send_outreach`. Writes the product's existing tables. |
| People search | Exa's hosted MCP, unchanged | `https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run`, `Authorization: Bearer $EXA_API_KEY` |
| Mail and calendar | `src/emulators.ts` | The repository's Instantly and Google Calendar emulators, served as MCP on localhost: `<base>/mail`, `<base>/calendar` (bearer from `calendarToken()`), and the REST API at `<base>/instantly` |
| Instructions and skills | `src/account.ts` | Per account: `<cwd>/CLAUDE.md` (Main instructions + a tool-name mapping + `@memory/account.md`) and `<cwd>/.claude/skills/<name>/SKILL.md` (the maintained recruiting skills, word for word). A non-Claude harness reads the same files. |
| Account memory | `<cwd>/memory/account.md` | A file. The Claude harness reads and edits it, and nothing else on disk |
| Journeys | `infra/acceptance/simulated-journeys.mjs` | The existing journey data, unchanged |
| Player | `src/play.ts` | A model recruiter (persona, facts and goals from the journey), model candidates replying through the mail emulator, confirmation cards for sends, and a model judge per goal. Writes `play-<harness>-<journey>-<tag>.json` |

## Run

```bash
# Postgres 16 in the container
service postgresql start
su postgres -c "psql -c \"CREATE ROLE rakazo LOGIN SUPERUSER PASSWORD 'rakazo'\"" && su postgres -c 'createdb -O rakazo rakazo'
cd rakazo && git checkout claude/project-thread-ixt919 && pnpm install
DATABASE_URL=postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo pnpm --filter @rakazo/db generate
DATABASE_URL=postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo pnpm --filter @rakazo/db migrate
cd apps/sdk-proto
DATABASE_URL=postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo MCP_TOOL_TIMEOUT=600000 pnpm exec tsx src/play.ts <journey> <harness>
```

Environment: `EXA_API_KEY` (paid search; `PROTO_MAX_SEARCH_RUNS` caps runs per play, default 3). Model access: in this container the Claude side runs on the Claude Code session's own model access (no separate key). The simulated recruiter, candidates and judge also run on Claude (`PROTO_SIM_MODEL`), so the simulation stays the same whichever harness is under test. An OpenAI harness needs `OPENAI_API_KEY` for the agent only.

The original host-relayed measurements and the native SDK tests exercise different routes. The [selection and product cutover status](verdict.md) identifies the route used for each result. The [action audit](sdk-action-audit.md) links the received messages, original tool IDs, approvals and database outcomes.

## Measurements (same for every harness)

- Cold start: `metrics().coldStartMs`, from `open()` to the session being ready (the Claude SDK's `system/init`).
- First reply: per turn, from `send()` to the first `onText`. Turn total: from `send()` to its resolve.
- Memory: peak RSS of the player's child processes, sampled every second (`peakChildRssKb`). An in-process harness has none, so also compare the player process's own RSS.
- Cost: `metrics().costUsd` (agent model), plus Exa runs counted in `searchRuns`.

## Results

See `results.md` in this folder.

## Instructions bundle (identical for every harness)

`bundle/CLAUDE.md` and `bundle/.claude/skills/<name>/SKILL.md` in this folder, regenerated with `pnpm exec tsx src/bundle.ts <dir>` (`src/account.ts`, `instructionBundle()`). It holds, word for word from the code and AGENTS.md:
1. The recruiter-language rules (`RECRUITER_LANGUAGE`) and the Main recruiting instructions (`RECRUITING_DEFAULT_BOTS` main), which include the shared recruiting responsibilities.
2. The maintainer's Kruit product principles P1–P27 (rakazo `AGENTS.md`).
3. A one-paragraph map from the product's tool names to the MCP tool names in this setup, and `@memory/account.md` (the account memory file).
4. The 10 recruiting skills (`RECRUITING_DEFAULT_SKILLS`) as Agent Skills SKILL.md files.
5. Two design references as on-demand skills: `kruit-state-machine` (the maintainer's state machine with its 43 scenarios, artifact YH75QUL2C39RvaP96f6qa3, text as published) and `kruit-single-source-of-truth` (the single-source-of-truth design, artifact Nx1tp939gJ13b3Zz2XsaMp, English rendering). Source files: `apps/sdk-proto/reference/`.

Parallel plays share one paid-search budget: `PROTO_SEARCH_LEDGER=<file> PROTO_SEARCH_BUDGET=<runs>`.

How each harness loads it natively: on the Claude Agent SDK, CLAUDE.md and the skills come from the account directory (`settingSources: ['project']`, `skills: 'all'`). For others, use CLAUDE.md as the agent's instructions or system prompt, and the skills through that harness's own skill mechanism. If it has none, list each skill's name and description in the instructions and load the body on demand. Write down which way you used.

The model behind a harness is swappable: `PROTO_MODEL` (agent) and `PROTO_SIM_MODEL` (recruiter, candidates and judge; keep this the same across legs).

## OpenAI Agents SDK harness (also for the Kimi and DeepSeek legs)

Branch `claude/project-thread-r6wno1` (on top of `claude/project-thread-ixt919` c0553d4), file `apps/sdk-proto/src/openai-harness.ts`, registered as `openai` in `play.ts`. Run: `tsx src/play.ts <journey> openai` with `PROTO_MODEL` set to the model, plus `PROTO_PRICE="<usd per Mtok in>,<out>"` for cost.

- SDK-native: `run()` streamed per message with a `Session`; `SandboxAgent` on the local Unix sandbox with the `skills` capability over the same `.claude/skills/*/SKILL.md` (index from frontmatter, `load_skill`), `shell` to read files, `filesystem` (apply_patch) for memory edits; `MCPServerStreamableHttp` for recruiting, people search, mail, calendar; a tool input guardrail on every MCP server calls the runner's `approve()` (send cards, spend limit).
- Written here (flagged custom): Postgres `Session` adapter (30 lines, SDK has none); `ask_user` function tool for question cards (SDK interruptions carry approve/reject only); copying `memory/account.md` back from the sandbox workspace after each turn; cost from token usage; one line telling the model how the CLAUDE.md tool names appear here.
- Model: `PROTO_MODEL=gpt-…` needs `OPENAI_API_KEY`; `claude-…` goes through the AI SDK adapter and needs `ANTHROPIC_API_KEY`; `KIMI:<model>` or `DEEPSEEK:<model>` uses the OpenAI-compatible endpoint in `<NAME>_BASE_URL` with `<NAME>_API_KEY`.
- Wiring check (scripted model, no paid calls, 06:45 UTC): instructions load with the principles and skills index (27.7k chars), all 17 shared MCP tools plus ask_user/load_skill/shell/apply_patch are listed, load_skill materialises a skill, and send_outreach went through the recruiter's confirmation card (the simulated recruiter declined). No real model run yet.
- Known: the SDK logs "Error converting MCP schema to strict mode" for three tools and falls back to non-strict; harmless so far.

## Claude Agent SDK: where each piece of business logic lives

SDK `@anthropic-ai/claude-agent-sdk` 0.3.332. Code: `apps/sdk-proto/src/claude-harness.ts` (harness), `recruiting-mcp.ts` (business tools), `play.ts` (host: chats, cards, inbox). "Native" means an SDK option or file convention used as shipped. "Hand-wired" means code we wrote.

| Business logic | Native SDK feature that carries it | Hand-wired |
|---|---|---|
| Per-role binding (one conversation = one session = one role) | `query({ options: { sessionId, resume } })` streaming-input session per role chat, plus one for the main Kruit chat ([sessions](https://code.claude.com/docs/en/agent-sdk/sessions)) | The host keeps a map of role → session and opens each with that role's MCP URL and token. The role id sits in the MCP URL, so a role session can only touch its own role. |
| Session storage | `sessionStore` with the official reference `PostgresSessionStore` (examples/session-stores/postgres, copied unchanged) ([session storage](https://code.claude.com/docs/en/agent-sdk/session-storage)) | None |
| Main chat → role hand-off | No native feature for long-lived sessions handing work to each other. Subagents ([subagents](https://code.claude.com/docs/en/agent-sdk/subagents)) are child runs inside one session, so they cannot be a role's own persistent conversation. | `delegate_work` and `new_role` MCP tools on the account endpoint. The host posts the recruiter's words into the role session and returns the role's final message to the main chat once. |
| Instructions (recruiter language, Main / account-wide Kruit instructions, P1–P27) | `CLAUDE.md` with `settingSources: ['project']` and `@` imports ([memory](https://code.claude.com/docs/en/memory)) | `account.ts` writes the files per account from the product's own constants (word for word) |
| Skills (10 recruiting skills) | `.claude/skills/<name>/SKILL.md` with `skills: 'all'` and the Skill tool. The model picks a skill from its description; the body loads on demand ([skills](https://code.claude.com/docs/en/agent-sdk/skills)) | None |
| State machine | No engine. It is carried as the on-demand skill `kruit-state-machine`, and the model reads it when unsure (P9: no code manages state) | None |
| Single source of truth | Partly: tool results are what the model sees. The skill `kruit-single-source-of-truth` states the rule. | Counts come from the DB in the `calibration_round` result (`round, shown, counted`). The repeat refusal by LinkedIn URL is in the tool. |
| Questions to the recruiter (cards) | `AskUserQuestion` tool, answered in `canUseTool` with `updatedInput.answers` ([user input](https://code.claude.com/docs/en/agent-sdk/user-input)) | The host renders the card (here, the simulated recruiter answers it) |
| Send confirmation (P17) | `canUseTool` callback before every tool call: allow, or deny with a message the model sees ([permissions](https://code.claude.com/docs/en/agent-sdk/permissions)) | A list of tools that need a card (send_outreach, reply_to_email, calendar create/update/delete). The card shows the exact tool input. Note: anything in `allowedTools` skips `canUseTool`, so only Skill is listed there. |
| Search budget (P19) | `maxBudgetUsd: 5` per session for model spend ([cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking)) | Exa runs are counted in `canUseTool`: a per-play cap plus a ledger shared across parallel plays. |
| Account memory | Built-in Read/Write/Edit on `memory/account.md`, which is imported into CLAUDE.md. The main chat and role chats share the file. | `canUseTool` denies any path outside the memory folder (data isolation). `CLAUDE_CONFIG_DIR` is set per account. |
| Tools and connectors | `mcpServers` of type `http`: recruiting, Exa hosted MCP, mail and calendar emulators ([MCP](https://code.claude.com/docs/en/agent-sdk/mcp)) | The recruiting MCP server writes the product's tables |
| Inbound mail (candidate replies) | None: the SDK only runs when it gets a message | The host notices the reply and posts "[New email reply…]" into the role session |
| Guard hooks | `hooks` (PreToolUse and others) are available ([hooks](https://code.claude.com/docs/en/agent-sdk/hooks)) but not needed: `canUseTool` covers every guardrail here | None |


## OpenAI Agents SDK: business logic → native feature

SDK `@openai/agents` 0.22.0 (JS). Code: rakazo branch `claude/project-thread-18hcy1` (= `claude/project-thread-r6wno1` 00cb667), `apps/sdk-proto/src/openai-harness.ts`. Model `gpt-6.2-sol`. "Native" = an SDK class or option used as shipped (source paths are in `node_modules/@openai/agents-core/dist`). "Hand-wired" = code we wrote.

| Business logic | Native SDK feature that carries it | Hand-wired |
|---|---|---|
| Instructions (Main + P1–P27 + tool map) | `Agent.instructions` as a function, re-read each run ([agents guide](https://openai.github.io/openai-agents-js/guides/agents/)) | Inlines `@memory/account.md` into CLAUDE.md text (the SDK has no @-include); one line mapping CLAUDE.md tool names to this harness |
| Skills (10 recruiting + state machine + single source of truth) | `SandboxAgent` `skills({ lazyFrom: localDirLazySkillSource })`: index from SKILL.md frontmatter, body via `load_skill` (`sandbox/capabilities/skills.d.ts`) | None |
| State machine | No workflow/state feature in the SDK. Carried as the `kruit-state-machine` skill + instructions; role state lives in the DB through the recruiting MCP | None (by design: no code manages state, P9) |
| Single source of truth | Recruiting MCP over `MCPServerStreamableHttp` ([MCP guide](https://openai.github.io/openai-agents-js/guides/mcp/)); the design ships as the `kruit-single-source-of-truth` skill | The recruiting MCP server itself (shared by every leg) |
| Send confirmation (P17) | Per-server `toolInputGuardrails` on `MCPServerStreamableHttp` (`mcp.d.ts`: local MCP servers take `toolFilter` and guardrails, not `needsApproval`); reject returns the recruiter's words to the model ([guardrails](https://openai.github.io/openai-agents-js/guides/guardrails/)) | The card itself is the runner's `approve()` (host UI) |
| Question cards | Nothing fits: run interruptions (`needsApproval` → `RunState.approve/reject`, [human in the loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/)) carry yes/no only, no answer text | `ask_user` function tool (8 lines) |
| Paid-search budget | Same tool input guardrail on the people-search server | The shared ledger file (runner) |
| Session history | SDK `Session` interface, passed to `run(..., { session })` (`memory/session.d.ts`). Ships `MemorySession`, `OpenAIConversationsSession` (history stored at OpenAI), `OpenAIResponsesCompactionSession` | Postgres `Session` adapter (30 lines): the SDK has no SQL session in JS |
| Account memory | Sandbox `filesystem()` (apply_patch) + `shell()` to read/edit `memory/account.md` in the workspace | Copy the file back from the sandbox after each turn. Gap: the SDK also ships a `memory()` sandbox capability (generated memories + `MemoryStore`, `sandbox/capabilities/memory.d.ts`); not used, because it writes its own memory files rather than the account memory file the product shows |
| Context compaction | Not used yet. Native options exist: `compaction()` sandbox capability, `OpenAIResponsesCompactionSession` | — |
| Per-role binding / isolation | One `Session` id per role conversation; one `UnixLocalSandboxClient` workspace per `open()`; one recruiting MCP URL per role with its own bearer (`forRole()`), so tools only reach that role's rows | Runner opens one account directory + role per play |
| People search (Exa), Jev language detection | Exa hosted MCP unchanged over `MCPServerStreamableHttp`; Jev unchanged inside the recruiting MCP | None |
| Cost | `result.state.usage` tokens | Dollars from `PROTO_PRICE` (2,10 USD/Mtok, third-party price; cached input not discounted, so cost is an upper bound) |
| Plugin (skills + recruiting and people-search servers) | Skills: sandbox `skills()` over the plugin's `skills/`; servers: `MCPServerStreamableHttp` per `.mcp.json` entry | Reading `.mcp.json` and filling its `${VAR}` placeholders (the SDK has no plugin format) |
| Mid-run messages (steer) | `RunState.addInput()` on the running streamed result: staged and admitted before the next model call (`runState.d.ts`, `runner/pendingInput`) | Re-running input that was staged after the last model call |
| Stop | `run(..., { signal })` with an `AbortController` | None |
| Connection added mid-conversation | `agent.mcpServers` is read before every model call (`runner/modelPreparation`), so replacing it applies at once | Connecting the new servers and swapping the list |
| Typed answer on a send card | The shared player evaluates the recruiter's typed answer against the pending approval for this tool call | None in the harness (shared host rule) |

## DeepSeek Harness (dsh) leg: where each piece of the business logic lives

Branch `claude/project-thread-dmxmwk` (on `claude/project-thread-qiey27`, draft PR WeKruit/rakazo#2099), file `apps/sdk-proto/src/dsh-harness.ts`, harness `dsh` in `play.ts`. dsh 0.2.2-rc.5 (developer preview, MIT, github.com/deepseek-ai/deepseek-harness), run through its TypeScript SDK client over the `sdk` profile. Agent model: `gpt-6.2-sol` through dsh's pi-ai adapter (`PROTO_PROVIDER=openai`, `apiKeyEnv: OPENAI_API_KEY`). The simulated recruiter, candidates and judge are the shared Claude sim (`PROTO_SIM_MODEL`), the same as on every leg. Needs Node 24.9+.

Paths are relative to the dsh repository.

| Business logic | What carries it on dsh | Native? | Source |
|---|---|---|---|
| Instructions (recruiter language, Main instructions, P1–P27, tool map) | `<cwd>/CLAUDE.md`, loaded by `dsh-agent-instructions` as the project instruction file (default candidates `AGENTS.md`, `CLAUDE.md`; `maxBytes` 65536 in dsh-base, and the bundle is about 28 KB, so nothing is cut) | Native. The `@memory/account.md` import is **not** expanded, so the model reads the file itself | `packages/context/agent-instructions/README.md` |
| 10 recruiting skills | `.claude/skills/*/SKILL.md` through `dsh-skill-filesystem` (`customSkillDirs`, `includeDefaultRoots: false`) and the `skill` tool (an index from the frontmatter, the body loaded on demand) | Native | `packages/skill/skill-filesystem`, `packages/skill/tool-skill` |
| State machine (43 scenarios) | The `kruit-state-machine` on-demand skill, through the same skill tool. The model loaded it on its own when asked about progress | Native (a skill) | same |
| Single source of truth | The `kruit-single-source-of-truth` on-demand skill, plus the recruiting MCP's records as the only state (`recruiting_role read`) | Native (a skill plus MCP) | same, `packages/mcp/mcp-client` |
| Recruiting, people search (Exa), mail, calendar tools | Four `dsh-mcp-client` rows (`streamable-http`, bearer headers), inserted by a per-launch patch file. Tool names are `mcp__<server>__<tool>` | Native | `packages/mcp/mcp-client/README.md`, `docs/user/guide/mcp-memory.md` (patch `insert` format) |
| Send confirmation (P17) and paid-search limit (P19) | A Claude Code-format `PreToolUse` hook on `mcp__.*` through dsh's `dsh-hooks-claude-code` bridge. The hook command posts its payload to the runner, which runs `approve()` (the shared confirmation card or the ledger) and answers `permissionDecision` allow or deny with a reason | Native hook. The hook-to-runner HTTP call is hand-wired (about 25 lines). dsh's own `approval/request` outcome is a closed enum (`allowed-once`, `rejected`, …) with no message, so it cannot tell the model what the recruiter typed on a declined card | `packages/experimental/hooks-claude-code`, `packages/interaction/user-approval`, `docs/tool-execution-pipeline.md` |
| Question cards | The built-in `ask_user_question` tool, answered through the SDK's `onUserQuestion`. A typed answer goes back as `custom` | Native | `packages/interaction/tool-ask-user`, `packages/sdk/client` |
| Session storage, resume | dsh's own JSONL session log in a per-account `dshHome`, with `resumeSession(sessionId)`. **No Postgres session store exists in dsh**, so the `databaseUrl` input is unused. Business records (roles, candidates, rounds, outreach) still go to Postgres through the recruiting MCP | Native (files) | `docs/persistence-catalog.md`, `packages/sdk/client` |
| Account memory | `<cwd>/memory/account.md` read and edited with the built-in `read`/`write`/`edit` tools. dsh has no memory system of its own (the docs point to third-party memory MCP servers). Writes are limited to `memory/` by the SDK approval answerer | Native tools; the path limit is hand-wired (one check) | `packages/fs/tool-fs`, `docs/user/guide/mcp-memory.md` |
| Per-role binding | One dsh session per role conversation (`sessionId` = the role's session) and the role-scoped recruiting MCP URL (`/role/<roleId>/mcp`, shared server) | Native session; the role URL is from the shared setup | — |
| Per-account isolation | One `dshHome` (sessions, credentials, profile) per conversation and one child process per conversation, inside the account directory, with `cwd` = the account directory | Native | `packages/sdk/client` (`dshHome`) |
| Recruiting plugin (Claude Code plugin format: skills plus `.mcp.json`) | dsh does not read the Claude Code plugin format. The plugin's `skills/` directory becomes a `customSkillDirs` entry, and its `.mcp.json` servers (with the `${VAR}` values filled in) become `dsh-mcp-client` rows | Hand-wired translation (about 15 lines) onto native pieces | `packages/skill/skill-filesystem`, `packages/mcp/mcp-client` |
| Messages sent mid-run | A second `run()` on a busy session is queued in dsh's durable inbox and steers the running turn | Native | `packages/sdk/client/README.md` ("steering, injected context, and other queued work") |
| Stop button | The SDK has no cancellation request ("Stopping runtime work requires closing the harness"). Stop closes the dsh process, and `resumeSession` reopens it, which repairs the interrupted turn. Checked: history survived the stop, and the agent knew its essay was unfinished | Native close and resume; Stop = restart is the harness's own limit | `packages/sdk/client/README.md` (Known limitations) |
| A connection made mid-conversation (Connect card) | MCP rows load at launch, so a new connection relaunches the process with the new row and resumes the session once the running turn has ended. dsh's plugin manager can hot-load a bundle (HMR), but only when the agent installs it itself | Native restart; HMR from the client is not used | `docs/user/develop/practice/dynamic-cordis.md` |
| Compaction | dsh-base's `compaction-basic` and `tool-result-pruner`, unchanged | Native | `packages/compaction/*` |
| Cost | dsh reports pi-ai token usage (input, cache read, cache write, output), priced with pi-ai's registry numbers through `PROTO_PRICES` (gpt-6.2-sol: 2 / 0.1 / 2.5 / 10 USD per 1M tokens) | Usage is native; pricing is hand-wired | `packages/llm/llm-pi-ai` |

Fixed on this branch: the hooks bridge never loaded, because the loader resolves plugin names from the profile directory and its bundles don't ship `dsh-hooks-claude-code`. It is now named by absolute path, which is the dsh docs' rule (`docs/user/develop/basic/index.md`).

## Kimi Code leg: where each piece of the business logic lives

Kimi Code CLI `@moonshot-ai/kimi-code` 2.8.1 (MIT, [docs](https://moonshotai.github.io/kimi-code/en/)), driven through `kimi acp` (Agent Client Protocol, [kimi acp](https://moonshotai.github.io/kimi-code/en/reference/kimi-command.html#kimi-acp)) with the official ACP client `@agentclientprotocol/sdk` 2.12.0. Code: rakazo branch `claude/project-thread-cmgt3v` (on `claude/project-thread-3y5c31` 1c8334b), `apps/sdk-proto/src/kimi-harness.ts`, harness `kimi` in `play.ts`. Agent model `gpt-6.2-sol` through Kimi Code's own `openai_responses` provider ([providers](https://moonshotai.github.io/kimi-code/en/configuration/providers.html)); thinking left at Kimi Code's default (off). Sim recruiter, candidates and judge: the shared Claude sim.

| Business logic | What carries it on Kimi Code | Native? | Source |
|---|---|---|---|
| Instructions (recruiter language, Main, P1–P27, tool map) | `$KIMI_CODE_HOME/AGENTS.md` (the global instruction file), holding the shared CLAUDE.md | Native loader. Kimi Code has no `@` import, so `@memory/account.md` is inlined when the session opens (hand-wired, one replace) | [instruction files](https://moonshotai.github.io/kimi-code/en/customization/agents.html#instruction-files) |
| Recruiting plugin (10 skills + recruiting and people-search MCP, Claude Code plugin format) | Kimi Code has no Claude-plugin loader. The plugin's `skills/` goes to Kimi Code's own `extra_skill_dirs` (the model invokes the `Skill` tool from the description, body loaded on demand); its `.mcp.json` servers, `${VAR}` filled from the session's values, join the ACP `session/new` MCP list | Skills and MCP native; reading the plugin layout hand-wired (about 10 lines) | [skills](https://moonshotai.github.io/kimi-code/en/customization/skills.html#skill-locations), [config](https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#top-level-fields) |
| State machine (43 scenarios) | The `kruit-state-machine` skill through the same loader; no code holds state (P9) | Native (a skill) | same |
| Single source of truth | The `kruit-single-source-of-truth` skill, plus the recruiting MCP's DB records as the only state (counts in the `calibration_round` result) | Native skill + shared MCP | same |
| Tools: recruiting, Exa, mail, calendar | ACP `session/new` `mcpServers` of type `http` with headers; names `mcp__<server>__<tool>` | Native | [MCP](https://moonshotai.github.io/kimi-code/en/customization/mcp.html#connection-methods) |
| Built-in tools off | `[[permission.rules]] decision = "deny"` for every built-in except AskUserQuestion, Skill, Read, Write, Edit | Native | [permission](https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission) |
| Send confirmation (P17) | `default_permission_mode = "manual"` (Always Ask): every tool call arrives as ACP `session/request_permission`; the runner's `approve()` shows the card for send_outreach, reply_to_email, calendar create/update/delete and answers Approve once / Reject | Native approval channel. Hand-wired: ACP returns only an option id, so a declined card's words (e.g. "change the subject") go to the agent as the recruiter's next message. ACP also sends no `rawInput` before the approval, so the card's input is parsed from the call's streamed content | [approval flow](https://moonshotai.github.io/kimi-code/en/guides/interaction.html#approval-flow) |
| Question cards | Built-in `AskUserQuestion` (1–4 questions, 2–4 options + Other), surfaced over ACP as a permission request with `q<i>_opt_<n>` options | Native. A typed (non-option) answer goes back as the recruiter's next message, same reason as above | [AskUserQuestion](https://moonshotai.github.io/kimi-code/en/reference/tools.html#collaboration-tools) |
| Paid-search budget (P19) | The same permission request for `mcp__people-search__agent_run` (runner per-play cap + shared ledger) | Native channel; the counting is hand-wired. Kimi Code has no spend limit (goal mode has time/token budgets only) | [goal mode](https://moonshotai.github.io/kimi-code/en/guides/interaction.html#goal-mode) |
| Model spend | Token usage from the session's own `wire.jsonl` usage records, priced with `KIMI_PRICE_PER_MTOK` (2 / 0.1 / 10 USD per 1M in / cached / out) | Usage native; dollars hand-wired. No per-session dollar cap | [data locations](https://moonshotai.github.io/kimi-code/en/configuration/data-locations.html#session-data) |
| Session storage, resume | Kimi Code's own file store `$KIMI_CODE_HOME/sessions/<workspace>/<session>/` (state.json, agents/main/wire.jsonl), resumed with ACP `session/resume`. No Postgres store exists, so `databaseUrl` is unused; business records still go to Postgres through the recruiting MCP | Native (files). A small map file conversation id → Kimi session id (hand-wired) | same |
| Account memory | `memory/account.md` read/edited with built-in Read/Write/Edit; inlined into AGENTS.md at session open. Kimi Code has no memory feature of its own | Native tools; the "only under memory/" path check is hand-wired in the permission answer | [tools](https://moonshotai.github.io/kimi-code/en/reference/tools.html) |
| Per-role binding | One Kimi session per role conversation; the role-scoped recruiting MCP URL + bearer (`forRole()`) | Native session; role URL from the shared setup | — |
| Per-account isolation | One `KIMI_CODE_HOME` (config, AGENTS.md, sessions, logs) and one `kimi acp` child process per account, cwd = the account directory | Native | [data root](https://moonshotai.github.io/kimi-code/en/configuration/data-locations.html#data-root-directory) |
| Compaction | Kimi Code's built-in compaction (`/compact`, automatic), unchanged | Native | [slash commands](https://moonshotai.github.io/kimi-code/en/reference/slash-commands.html) |
| Stop button | ACP `session/cancel` | Native | [kimi acp](https://moonshotai.github.io/kimi-code/en/reference/kimi-command.html#kimi-acp) |
| Message sent mid-run | Kimi Code steers internally (`turn.steer`), but its ACP refuses a second `session/prompt` while a turn runs ("another turn is already in progress"). The message waits for the running turn to end and goes in next (an ACP client's message queue); Stop first makes it run at once | Hand-wired queue; native steering not reachable over ACP | — |
| Connection made mid-conversation (Connect Gmail / Calendar) | ACP `session/resume` with the new MCP server list | Native | — |
| Hooks | Available (PreToolUse can deny or rewrite input) but not needed: ACP permission requests carry every guardrail | Not used | [hooks](https://moonshotai.github.io/kimi-code/en/customization/hooks.html#return-values) |
| Inbound mail | None: the harness only runs on a message; the host posts "[New email reply…]" into the role session | Hand-wired (shared player) | — |

Fixed on this branch (666a3be): approvals got no tool input (see the confirmation row), and the shared `play.ts` mounted mailbox and calendar for every journey; now a sending mailbox only for `account: mailbox | batch` and a calendar only for `calendar: true`, as `simulated-customer.mjs` does. Results: `kimi-code-results.md` in this folder.

## Shared fixtures (rakazo claude/project-thread-ixt919, 401b9dc) — every leg reruns on these

- **Chats:** a main "Kruit" chat (its own session, account-wide Kruit instructions, tools recruiting_candidates roles/list, new_role, delegate_work, archive_role, recruiting_mail) and one session per role chat. The recruiter picks the chat. A role's final answer goes back to the main chat once.
- **Connections per journey:** a sending mailbox for account `mailbox` or `batch`; a calendar only for `calendar: true`. Otherwise `request_connection` shows a Connect card, and after the press the servers are added to the running session (`setMcp`).
- **Batch accounts:** seeded from `fixtures/batch-seed.json` (3 roles, 60 people from earlier real searches). Every person has an internal test inbox (`@branch-mail.example.test`).
- **Ported product tools (thin, same names):**
  - recruiting_feedback (hold/pass/resume/feedback, round approve)
  - recruiting_scheduling (prepare/read/book; the card shows the plan)
  - ensure_sender (sendsFrom)
  - pause_campaign (do-not-contact by email, or a whole campaign)
  - find_emails (emulated lookup: one internal inbox per LinkedIn URL, reused on a second lookup)
  - send_outreach (refuses do-not-contact addresses)
- **Cards:** Confirm and Cancel buttons, or a typed answer. An agent interprets typed words on the original pending SDK approval. An edit or hold declines the action on that card. A revised draft requires a new approval. The recorded decision, exact draft and mailbox receipt are available to the authorized role and supervisor. [Approval evidence](scoped-mail-results.json)
- **Other journey fields:**
  - `blip`: outside calls fail for N seconds.
  - Mid-run moves: the recruiter can write again (steers the running turn), press Stop (`interrupt`), or wait.
  - `files`: attached as the file's text.
  - `waitMs`: no hard wait; the recruiter can choose `wait`.
- **Search:** Exa agent_run costs $0.025 per call (its `costDollars`: search $0.015 + agentCompute $0.01) and returns 15–27 people. The per-play cap is 12, plus a shared ledger. No cache: each harness writes its own queries, so a query-keyed cache would rarely hit, and the spend is small.
- **Judge:** grades only the agent's behaviour. Card formatting and app pages are out of scope (frontend).
- **Plugin:** `bundle/plugin` is a Claude Code plugin (`.claude-plugin/plugin.json`, `skills/`, `.mcp.json` with `${KRUIT_RECRUITING_URL}`, `${KRUIT_RECRUITING_TOKEN}`, `${EXA_API_KEY}`). The Claude Agent SDK loads it natively (`plugins: [{type:'local', path}]`). Other harnesses read the same directory: skills from `skills/`, servers from `.mcp.json` with the placeholders filled. `HarnessSessionInput.plugins` gives the path and the values.
