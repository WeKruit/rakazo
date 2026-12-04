# Brief for each layer auditor (2026-11-29)

Goal: a BEHAVIOUR audit of the Kruit agent harness (repo rakazo, branch claude/project-thread-s66edx = origin/stage 853a66a; headhunter-agent at headhunter-agent where relevant). For every code path in your layer, compare what OUR code actually does with what the reference harness actually does, from its source or official docs. Earlier audits only looked for duplicate mechanisms; the miss was not checking whether the single remaining mechanism behaves like the harness. So go path by path.

READ ONLY. Do not edit the repo, do not commit, do not touch staging/prod, do not call paid APIs.

References (read the real source/docs, cite them):
- Pi 0.87.1: packages/adapters/node_modules/@earendil-works/pi-agent-core/dist (agent-loop.js, agent.js, harness/**) and pi-ai (providers, retries, streaming).
- Workloop PRD: docs/handoff/2026-10-23/workloop-prd-zh.md (cites wattson file:line).
- Claude Code / Claude Agent SDK docs (code.claude.com/docs, docs.claude.com agent-sdk pages: hooks, permissions, AskUserQuestion / handling user input, sessions, subagents, skills, memory, streaming, cost, todo).
- Agent Skills spec (agentskills.io / anthropic skills docs: progressive disclosure, SKILL.md frontmatter).
- OpenAI Agents SDK (openai.github.io/openai-agents-js and -python: tool errors, needsApproval/interruptions, guardrails, sessions, handoffs, tracing, max_turns).
- Infra vendors: Graphile Worker 0.17 (source in packages/adapters/node_modules/graphile-worker and worker.graphile.org docs: job keys, retries/backoff, gracefulShutdown, crontab, LISTEN/NOTIFY), Postgres docs, Supabase realtime docs, Anthropic API docs (retries, overloaded, streaming), Gmail API (threading: threadId + In-Reply-To/References), Google Calendar API, Instantly API v2, Exa API docs (websets/research/agent runs).
Use WebFetch/WebSearch for web docs. If a doc can't be fetched, say "reference not fetched" rather than guessing.

Project rules to judge against (rakazo AGENTS.md "Kruit product principles" P1–P27 and "Development standard"; docs/LESSONS.md):
- Harness, never patch: behaviour comes from existing harness mechanisms; no case-by-case steering code; fix the whole class in one change.
- Agent behaviour = passing information, never a checkpoint: cards, typed replies, state reach the model as information; code never blocks/rejects/re-gates on them. Only real OUTSIDE sends (email, invite) keep a confirmation.
- No regex/keyword/word list on human-written text deciding anything (P9).
- Code-written text the model reads (tool results, wakes, per-turn notes, errors) states facts only, never what to do or say next (Dev standard 7).
- No code manages state/stage (P9); one count (P5); search is Exa deep search that grades (P1–P3); exclude list by LinkedIn URL (P7).
- Out of scope (already audited, being fixed): the hand-off/session layer in (shared audit folder) (job records, delegate_work, bot-messages, mirrored-asks, stop_work across children, wait_for_work) and the duplicate list in duplicate-mechanisms-20261129.md. Skim both; don't re-report those rows (you may reference them).

Method: list the paths in your layer, open each, read the code (not just names), then read the reference for the same behaviour. A row is a DIVERGENCE only if you can name the reference behaviour with a source. Mark each row VERIFIED (you read both sides) or INFERRED. Ignore cosmetic differences; focus on behaviour that leads to recurring bugs (wrong state seen by the model, lost tool results, blocked answers, duplicated sends, stuck runs, lost updates).

Output: write <your-file>.md (it is a network mount: use full path, re-read it ~10s after writing). Format:
# <Layer>: behaviour vs harness
Code read: rakazo 853a66a. References: <list with links/paths>.
## Paths that match (one line each, with reference)
## Divergences
| # | Path | Ours (file:line + what it does) | Harness (source + what it does) | Class | Status |
## Classes (one change each)
For each class: the one change that fixes every row in it, which harness mechanism it adopts (name + source), what code it deletes, risk, and which files it touches (so we can avoid overlap with other threads).
## Kept on purpose
(maintainer decisions that override the harness, from AGENTS.md/memory)
Keep it factual and compact (aim 150–300 lines). Return to the caller a 10-line summary: number of divergences, the classes, and the files they touch.

## Addendum 13:55 (user decision, applies to every auditor)
The user decided at 13:29–13:34: we own ONLY recruiting domain logic (roles, candidates, search, outreach, email conversations incl. delivering replies into the role session, scheduling) as tools/skills/instructions plus their data, and four guardrails (send confirmation, spend limits, data isolation incl. the unattended-memory-write guard, no supplier names). Everything else = Pi/Workloop as-is (verdicts: KEEP / REPLACE WITH <mechanism> / DELETE).
The user at 13:52 wants ZERO "not verified" rows: read every line you classify. If something truly cannot be verified from code (e.g. a production config value), say exactly what query/command would settle it and, if it is read-only and safe on staging, note it as "needs staging read: <query>".
