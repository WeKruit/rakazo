# Harness bake-off: handoff (2026-11-30, 17:15 Beijing)

## Goal
Rebuild Kruit as a thin layer over an existing harness: our DB, one session per role, email, and the recruiting skills and flows. The same instructions, P1–P27, state machine, single-source-of-truth skills and 10 SKILL.md run on every leg. The model is swappable (non-Claude legs use OpenAI gpt-6.2-sol / gpt-5.5).

## Where everything is
- Shared setup and per-harness business-logic maps: README.md (this folder)
- Shared code and fixtures: rakazo branch claude/project-thread-ixt919 (HEAD has every fixture fix: 401b9dc, 72a8370, cf7b6f4, f8fd120, 691f2d7, 69c6c27, 98fedd2), apps/sdk-proto
- Skills plus MCP packaged as a Claude Code plugin: bundle/plugin
- Legs: Claude Agent SDK (ixt919); OpenAI Agents SDK (claude/project-thread-18hcy1, openai-harness.ts, draft PR #2100; r6wno1 is its older first version); DeepSeek dsh (claude/project-thread-dmxmwk, draft PR #2099, needs Node 24.9+); Kimi Code (claude/project-thread-cmgt3v 2c1e439, draft PR #2101)
- Results: results-openai.md, dsh-openai/results.md, kimi-code-results.md (Claude leg results are in its thread; 45/83 done at 15:39)

## Status
The full shared fixtures landed at about 15:20. Every leg restarted from scratch on them, and earlier results are void. Run in progress when usage ran out; the final per-module tables may be incomplete. Re-run any journey still missing.

## Findings so far
- Harness-level problems:
  - OpenAI Agents SDK: a confirm card lives only for that one tool call, so a typed "send it" or coming back later finds no pending card. Its local sandbox shell can read other accounts' memory files; use its Docker sandbox in production.
  - Kimi Code: approval returns only approve/reject, so typed edits on a card arrive as a rejection and the edit comes in the next message.
  - dsh: no turn cancel (Stop restarts the process; history survives); can't read the plugin format (skills and MCP loaded natively instead).
  - Claude Agent SDK: none found yet.
- Most failures on every leg are instruction/prompt-level, not harness-level: re-asking for a JD after "later"; main chat over-routing everything into a role; reposting whole results; vague "probably not sent"; no "connect Gmail" step; not pointing to the other role; saying "noted" without saving do-not-contact.
- Fixture bugs found and fixed: missing tools (scheduling, pause/resume, hold, find_emails, archive, add_people), empty reply bodies (schema), CONFIRM-prefix approval, card closing while the recruiter is away, the tool map splitting one send into one card per person.
- Cost: Exa agent_run is $0.025 per call and returns 15–27 people (Exa costDollars). Model spend per full leg is about $22–35 at list price.
- Speed: cold start 0.2–3.4 s; OpenAI first reply median 2.9 s; Kimi about 5 s; first ten in 59–89 s on dsh.

## Next steps
1. Finish the reruns on ixt919 HEAD for all 4 legs and fill in the final tables.
2. Fix the instruction-level failures in the shared bundle (P-rules and main-chat guidance) once; all legs benefit.
3. Choose a harness: Claude Agent SDK currently has no harness-level gaps; dsh is preview software.

## Still needs the user (from before)
- Prod migrations
- Prod Cal.com cancel (approved)
- PITR paid backup (unanswered)
- Prod tidy-routine deactivate

## API keys / env needed (names only; values are in the cloud environment settings)
- OPENAI_API_KEY: model for the OpenAI, dsh and Kimi legs (and Kimi/DeepSeek via OpenAI-compatible endpoints)
- Claude access: in Claude Code cloud the session's own model access is used; outside it, ANTHROPIC_API_KEY
- EXA_API_KEY: people search (Exa hosted MCP)
- DATABASE_URL: local Postgres 16 in the container (see README "Run")
- Optional enrichment (FullEnrich / ContactOut / LeadMagic): not needed, because find_emails is emulated in the fixtures
- Knobs: PROTO_MODEL, PROTO_PRICE / PROTO_PRICES / KIMI_PRICE_PER_MTOK, PROTO_PROVIDER=openai (dsh), PROTO_SEARCH_LEDGER, PROTO_SEARCH_BUDGET, PROTO_MAX_SEARCH_RUNS, PROTO_SIM_MODEL
- OpenAI leg runner: openai-run-20261130/run-one.sh (one journey per call, xargs -P for parallel), summarize.py for the per-module table; raw play reports are in that folder
- New env keys reach only sessions started after they were added.

### Added by the Kimi Code leg (09:20 UTC)
- The shared Claude sim (recruiter, candidates, judge) ran out at about 08:00 UTC: "You've hit your weekly limit · resets Dec 4, 5am (UTC)". The session's own Claude access is used up until then, so a new session needs ANTHROPIC_API_KEY for the sim, or PROTO_SIM_MODEL pointed at a model it can reach. 40 Kimi plays failed on this, not on the harness.
- Kimi Code leg branch: rakazo claude/project-thread-cmgt3v (draft PR #2101, merged with ixt919 98fedd2). Run: `pnpm exec tsx src/play.ts <journey> kimi` from apps/sdk-proto, with `node_modules/.bin` on PATH (the `kimi` binary comes from the @moonshot-ai/kimi-code dependency).
- Kimi env knobs: KIMI_PROVIDER_TYPE (default openai_responses), KIMI_BASE_URL (default https://api.openai.com/v1), KIMI_API_KEY_ENV (default OPENAI_API_KEY), KIMI_MAX_CONTEXT, KIMI_PRICE_PER_MTOK="in,cached,out" (2,0.1,10 for gpt-6.2-sol), KIMI_BIN (optional binary path).
- Shared knobs not listed above: MCP_TOOL_TIMEOUT=600000 (long searches), PROTO_ROOT (play output directory), PROTO_BATCH_SEED (defaults to fixtures/batch-seed.json in this folder).
- Kimi paid-search journeys (28): approved by the user at 08:03 UTC (cap $4, 150 searches), not started: the sim limit hit first.

## dsh leg additions (09:20 UTC)
- Branch claude/project-thread-dmxmwk at e4fc551 (includes ixt919 up to 98fedd2). Results and the 79 run reports: dsh-openai/results.md and dsh-openai/run3/ (18 not run, 30 need a rerun on ixt919 HEAD; both lists are in results.md).
- Env names not listed above: MCP_TOOL_TIMEOUT (600000 for long searches), PROTO_ROOT (run output folder), PROTO_PROVIDER_ROUTE (optional hand-declared pi-ai route), DEEPSEEK_API_KEY (only to run dsh on DeepSeek models), PROTO_DEBUG_EVENTS (debug). dsh needs Node 24.9+ first on PATH before `pnpm install`.

---
# Part 2: everything before the bake-off (the rakazo/Pi plan)

## Plan, checklist and expectations (read in this order)
1. Tracker, the only checklist (each row: owner, status, PR): /mnt/project-files/kruit/harness-audit-20261128/behaviour-20261129/row-owners.md
2. 107 expectations, written before any test: .../behaviour-20261129/expectations-journeys.md (the bake-off reuses these as the journeys)
3. 9 gate modules: .../behaviour-20261129/gate-modules.md
4. Layer-by-layer audit against industry harnesses: /mnt/project-files/kruit/harness-audit-20261128/ (0–16 *.md)
5. Test value and deploy audit (deploy takes about 1 minute; the slowness was process): /mnt/project-files/kruit/test-deploy-audit-20261130.md
6. Rebuild evaluation (why we moved to an existing SDK): /mnt/project-files/kruit/rebuild-evaluation-20261130.md
7. Older architecture docs: handoff-architecture-20261127.md, multiagent-plan-20261116.md, looper-vs-kruit.md, rls-11c-remaining.md (same folder)
8. Repo handoff docs on rakazo stage: docs/wekruit/handoff-2026-11-30/ (merged in #2096)

## State of rakazo stage
- Pi runner live on stage; the old executor layer is deleted (#2075). RLS is on 92 tables.
- Migrations need `SET statement_timeout = 0`. Deploy is migrate, recreate and health only (`--strategy recreate`). Freeze staging while a gate runs, and run the environment check before each gate.
- Staging runs b1f61e75. Migration 0b995140 (runs_absorb_tasks) deadlocked and rolled back. Run `prisma migrate resolve --rolled-back` on it before the next deploy.
- Open draft PRs:
  - #2095: gate environment check.
  - #2097: removes sandbox, voice, boards and Composio. The user approved the removal, but the PR does NOT compile yet.
  - #2098–#2101: bake-off legs.
- Last full gate: 83 of 205 tool calls lost the account (fixed in #2053). The 50 journeys skipped for lack of accounts now run on sim copies of admin1. Results from 03:44–05:36 UTC on 11-30 are void (a pg_dump poisoned the pool; backups now use COPY).

## Waiting on the user (prod)
- Prod migrations
- Prod Cal.com cancel (approved)
- PITR paid backup (asked, no answer)
- Deactivate the prod tidy routine

## Standing rules (from the user)
- Project instructions: no patches; raise agent capability through existing harness mechanisms. Before merging to stage, run `pnpm check:standard`. After any miss, add a line to docs/LESSONS.md. Unit tests only where they belong.
- Never print or commit secrets. No force push. Deploy only with `--strategy recreate`. Never `--prune` Supabase functions. Never pg_dump staging during a gate.
- Need the user: prod writes, Key/Secret changes, real outside sends, new spend.
- Gmail live tests stay internal only. Never send test messages into the user's own conversations.
- Paid tests: at most 20 targets and $30 per round. Paid search at most $10/day unless the user approves more (today about $30 per leg was approved).
- Staging needs no approval.
- Expectations come first, then loop until green. Report each result as it lands, and fix every failure at its root cause. Never report "environment can't" as a result; fix the fixture. Frontend is out of scope for the bake-off.
- Shared folder: never write at the root; use the topic folders listed in /mnt/project-files/README.md.

## Where to run next (user's direction, 11-30 17:25)
Run the bake-off on Modal, not inside the Claude cloud container. The keys are already in Modal secrets, there are no container restarts or memory limits, and the legs can run in parallel. Wrap apps/sdk-proto play.ts in a Modal function that uses the existing secrets plus a Postgres (or the staging DB copy), with one container per journey. The container run hit worker restarts, OOM at 8 parallel, and missing env keys.
