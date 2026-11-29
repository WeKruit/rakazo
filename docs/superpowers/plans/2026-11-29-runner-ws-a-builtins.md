# Runner workstream A: builtin and coordination tools

Plan step 5-W1 (runner design, maintainer 11-29 16:16). Contract: #1955 (`agent-session/tools/contract.ts`, `factory.ts`).

**Goal.** Every builtin and coordination tool a session offers today becomes a `ToolDefinition` whose `run` calls the code the `executor.ts` closure (`applyToolNow`) runs for it, so workstream D can bind them to Pi through `buildToolSet` and delete the closure. Nothing is wired in this PR, so behaviour does not change until D's cut-over.

**Reference.** Pi 0.87.1 `AgentTool` ("throw on failure", `replay`, `terminate`); Claude Code per-agent `tools` lists (the catalog filters by the bot's own list, through the existing `selectBuiltinToolsForRun`); Claude Code `AskUserQuestion` (the ask card pauses the call; the answer is the call's result).

## Shape

- `tools/builtin/services.ts`: `BuiltinServices`, which the catalogs are built from (`builtinCatalogs(services, offered)`), so `ToolServices` gets no new member. It holds the worker's deps (Prisma handle, events, jobs, sandbox, artifacts, memory, secret store, web, browser, cloud agent) and `operation(call)`, which returns the per-operation facts the closure read from its locals: the run, bot and thread rows, the connector context with Pi's signal, the run's secret values for redaction, the run's computer, and the screen-name filter. D fills `operation` from the run setup it owns; every query is scoped by the `ToolScope` ids (coordinator decision 1).
- `tools/builtin/*.ts`, one file per group: memory and history, files, web and page browser, cards, schedules and tickets, views (canvases, polls, end of call), secrets, bot admin, developer tools; `repairs.ts` holds the argument repairs moved from session-tools.ts. Each exports definitions; the code is the closure's, moved.
- `tools/coordination/index.ts`: `delegate_work`, `wait_for_work`, `stop_work`, `message_user`, `message_agent`, `connect_agent`, `respond_agent_connection`.
- `tools/results.ts`: `boundToolResult`, session-tools.ts's result bounding and full output store as the factory's `bound` option.
- `tools/ask-card.ts`: the ask card writer (`showAsk`), moved.
- `tools/builtin/catalog.ts`: `builtinDefinitions` and `builtinCatalogs` (one `ToolCatalog` per family). Which names a bot is offered stays decided by `assembleRunTools`; the catalog maps them to definitions.

## Rules applied

- A failure is a thrown `Error` stating facts; `{error}` results become throws.
- Stored names unchanged; parameters come from `builtinAgentTools` (one source).
- Per-run closure state either becomes a record lookup by `operationId` or goes. Goes: duplicate-occurrence effect rows for internal builtins (Pi `replay: "never"` covers a crash), hand-off gates in `message_user` (harness checks, common rule 1).
- Guardrails stay in `before_tool`; no checks copied into tools.

## Tests

- New: catalog test — every builtin name the selection can return has exactly one definition with the same schema, and the catalog's names equal `selectBuiltinToolsForRun` for fixtures (owner, recruiting agent, background run, messaging run).
- Moved tests keep passing (`builtin-tools`, `memory-tools`, `schedule-tools`, `task-catalog`, `completion-email`, `background-wait`, `child-jobs.postgres`).
- Unit tests for branching that changes: the ask card and its placeholder, a failure thrown with its facts, `message_user` numbering its notes from the run's rows, the argument repairs.
- Journeys: not run, played at cut-over (workstream D).
