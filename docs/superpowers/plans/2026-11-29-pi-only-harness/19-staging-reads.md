# 19 — Staging reads for the audit open rows

Run 2026-11-29. Staging only: Modal app `(staging app)`, env `test`. Every SQL ran in its own `begin read only; ...; rollback;` through node/pg inside the running container, using its DATABASE_URL (never printed). Env checks record only set/unset. Counts and aggregates only; no personal data recorded.

Caveats, read first:
- Staging holds mostly load-test volume (93,351 bots, 93,316 of them recruiting bots, 19,512 users, 145,005 threads, 2.9M events). A zero here is a real zero for staging; a non-zero may be test data. Production was not read, so "safe to delete" below means "unused on staging"; a production count is still needed before a delete.
- `modal container list --env test` shows one container. Its env was read. I cannot tell whether it is the api or the worker; logs show `rakazo-api` and `rakazo-worker` both live in this app, and the Modal secret is shared, so I treat the env as the same for both. Not separately verified per service.
- Column names checked against packages/db/prisma/schema.prisma. Deviations: `bots.recruitingRevision` does not exist; `recruitingBackfillCursor` is on `deployment_settings`, not `users`; `threads` has no `updatedAt` (createdAt used, plus a variant using the last message time).
- Logs: asked for the last 7 days; the retained window was shorter (pool lines span 2026-11-28 14:23 to 2026-11-29 14:17 UTC; the usage-not-recorded lines span only 07:08 to 07:39 on 11-29). So a log count is a floor, not a 7-day total.

## Not run

- 15 / 6 D5 `GET /api/v2/webhooks` with the Instantly key: not run. It is an outside call with a customer or shared secret, not a read-only database read, and I did not want to use or print a key. Verdict: open.
- Production reads (FIRST_PARTY_MCP_URL production secret, prod counts): out of scope (staging only).

## Environment (set / unset, container checked)

| Variable | State | Settles |
|---|---|---|
| TEAM_CHAT_BOT_ID | unset | 12: team chat is off on staging |
| SLACK_RAKAZO_BOT_ID | unset | 12: Slack bot off on staging |
| RAKAZO_AUTO_REVIEW | unset | 14 / 0 O23: judge not enabled by env |
| RAKAZO_FAST_MODEL | unset | 14: no fast model configured |
| ACTOR_DATABASE_URL | unset | 11 D5: API does not use the RLS role on staging, so RLS is not applied |
| FIRST_PARTY_MCP_URL | set | 15 / File 8 |
| DATABASE_URL, REALTIME_DATABASE_URL | both set | 15 / 4 row 8 (poolMax 4 applies if they differ; not compared) |

## File 15 queries

| # | Row it settles | Query (abridged where long) | Result | Verdict |
|---|---|---|---|---|
| 1 | 0 / O23 judge | `select enabled, count(*) from action_auto_review_preferences group by 1` | 0 rows (table empty) | Not in use on staging: no per-user rows and env unset. auto-review-factory.ts and the judge path are dormant here; production still unchecked, so not yet "safe to delete". |
| 2 | 0 / PR10 seedSession | the query in row PR10 (bot messages with no `rakazo.seed/done`), plus totals | 36,621 of 37,004 (thread,bot) pairs have no seed marker; 389 sessions exist, 389 seeded | Seeding is still in use: every new session seeds from history, and nearly all history pairs have no session yet. Not deletable. Confirms the "WRONG premise" in row PR10. |
| 3 | 4 / row 7 starvation | `select task_identifier, count(*), min(run_at) from graphile_worker.jobs where locked_at is null and run_at < now() group by 1` | overdue and unlocked: run.continue 85 (oldest 2026-11-01), recruiting_checkin.start 222 (oldest 11-27), session.drive 28 (oldest today 03:08), history.compact 17 (oldest 11-05), recruiting_profile.project 20 and recruiting_grade.start 4 (oldest 11-14), thread.reply_check 1 (11-14). Locked count is 0 for every task; routine.wakeup 1,160 jobs, none overdue | No slot is held at this snapshot (0 locked), so starvation by the drive is not shown by one read. But old overdue jobs sit unlocked for up to 4 weeks; whether they are exhausted retries was not queried (attempts not read). Needs a repeated read over time to settle starvation. |
| 4 | 4 / row 8 pool wait | log read `db.pool.wait`, 7d requested | worker-session pool (max 4): 385 lines, 20,538 waited of 180,690 checkouts (11%), longest wait 1,737 ms, queue up to 82. Main worker pool (max 20): 414,266 of 1,383,145 (30%), longest 3,088 ms, queue up to 166. API pool (max 20): 8,757 of 200,519 (4%), longest 1,202 ms | Callers do wait. The session pool of 4 waits 11% of the time; the larger waits are on the main worker pool. Window is about 24 h. |
| 5 | 5 / row 18 page reader | log read `page reader failed` | 0 lines in the retained window | No failure seen. Not conclusive (short window); the reader may simply not be called. |
| 6 | 5 / row 23 Calendar start time | external_effects of kind `mcp__google-calendar__create_event` (the audit's `like '%create_event%'` also matches tool-search and handoff effects, so the kind was used instead) | 13 effects: 7 denied, 6 intended, 0 completed. All 13 requests contain a timeZone key; none contains a `dateTime` key or a Z-suffixed time in their text (request is not an object, so key names could not be listed) | Not settled: no completed create exists on staging, so the Z-plus-timeZone behaviour was not exercised. Needs a real create in a test calendar. |
| 7 | 6 / D5 Instantly webhooks plan | `GET /api/v2/webhooks` | not run | Open (see Not run). |
| 8 | 8 / FIRST_PARTY_MCP_URL | `select count(*), count(distinct "userId") from mcp_servers where slug='recruiting-crm' and enabled` | 19,487 rows, 19,487 users; env set | In use on staging: every account with the CRM server. |
| 9 | 8 / Teach UI on a recruiting bot | `select c.kind, c.state, count(*) from bots b join computers c ... where spawnKey like 'recruiting:%' group by 1,2` | e2b stopped 93,012; e2b suspended 299; none stopped 5; 0 recruiting bots without a computer | Reachable in data (every recruiting bot has a computer) but none is running, and the API needs a running graphical computer. Taught skills are 0 (row 12), so the feature is unused. |
| 10 | 10 / disabledBuiltinTools | `select "disabledBuiltinTools", count(*) from bots where spawnKey like 'recruiting:%' group by 1` | one value for all 93,316: computer_observe, computer_act, browser_navigate, browser_snapshot, browser_act, open_path, launch_app, request_takeover, request_secret | Uniform; those nine are off for every recruiting bot. |
| 11 | 10 / tool usage | events `agent.tool.called` by name (events table starts 2026-10-15; 631,126 tool calls in total) | recruiting_crm_target 128 (last 11-29); recruiting_reminders 137 (last 11-27); recruiting_crm_import 25 (last 11-15); recruiting_reply, native_instantly_update_lead_interest, update_lead_interest, crm_import_candidate: 0 rows | crm_target and reminders still used. crm_import low and idle two weeks. The four others never called on staging since 10-15: candidates for removal once production agrees. |
| 12 | 10 / skills | `select (select count(*) from taught_skills), (select count(*) from agent_skills)` | taught_skills 0; agent_skills 14, all source "user" | Taught skills unused (see also File 12 below). A few user skills exist. |

## File 13b section 4

| Row | Query | Result | Verdict |
|---|---|---|---|
| BACKFILL_REVISION bot count | `bots."recruitingRevision" < BACKFILL_REVISION` | column does not exist; BACKFILL_REVISION (=1) only enters a digest saved in `deployment_settings.recruitingBackfillKey`. Read instead: key set = true, cursor non-null = true (65 characters). 19,482 accounts have a recruiting bot, of 19,512 users | Backfill state is "a cursor is stored", so the walk is not recorded as finished (whether the stored key equals the current digest was not compared). The legacy adopt and backfill code is still in use; not deletable. |
| non-null recruitingBackfillCursor users | `users."recruitingBackfillCursor"` | column is on deployment_settings, not users: 1 settings row, cursor non-null | as above |
| grade words on occurrences, grouped | `select "matchFields"->>'match_tier', count(*) ... group by 1` (920,209 occurrence rows; 9,280 have matchFields null) | absent or JSON null 766,954; Partial 50,024; Promising 48,587; Strong 27,864; Uncertain 23,710; **A 690, C 280, B 70** (outside SEARCH_MATCH_TIERS); **object form {value, source_id}: 2,030** (Partial 1,075, Strong 607, Promising 189, Uncertain 159). People with more than one distinct tier (D9): 7,617 | Rows with a tier outside the four accepted words exist (1,040 letter grades plus 2,030 object-shaped values, of which the object form wraps an accepted word). Silent ungraded rows are real. 83% of rows carry no tier. Multi-tier people: 7,617. |

## File 13 item 10 (X1 db/messages.ts, delete after seeding)

| Query | Result | Verdict |
|---|---|---|
| unseeded threads created in the last 30 days (no conversation_sessions row) | 140,644 | X1 not deletable: seeding has not finished. |
| same, with a message in the last 30 days (threads has no updatedAt) | 27,903 | same |
| threads total / with a session | 145,005 / 382 | same |

## File 12 (api and worker)

| Check | Result | Verdict |
|---|---|---|
| TEAM_CHAT_BOT_ID, SLACK_RAKAZO_BOT_ID | both unset | team chat and Slack bot off on staging |
| external_messages | 0 rows | unused on staging |
| messaging_identities by provider | 0 rows | unused on staging |
| taught_skills by status | 0 rows | unused on staging |
| space_backup_models | 0 rows | backup-model settings unused on staging (deleting model-backups.ts also deletes the web and mobile settings UI) |
| action_auto_review_preferences | 0 rows | unused on staging |

All of these are "unused on staging", not "unused in production".

## File 11 section 7

| Row | Query | Result | Verdict |
|---|---|---|---|
| D3 usage not recorded | log read `run projection usage not recorded` | 92 warnings in the retained window (31 minutes on 11-29), all reason "no live run", all from session.drive jobs, 11 distinct threads, 92 distinct usage ids | Still happening, so spend is dropped from the limit. Frequency is about 3 a minute in that window; not a 7-day total. |
| D5 RLS | `ACTOR_DATABASE_URL` set? | unset | API runs without the RLS role on staging; isolation relies on code `where` clauses. |
| D13 second memory store | `select count(*) from space_memory_configs` | 0 | Not in use on staging: the old semantic memory service and purgeHistory path look safe to remove (production unchecked). 155 threads still carry a historyCompactionSummary; 149 of them have no session. |
| D14 agent_homes | count | 0 | safe to delete (staging) |
| D14 browser_profiles | count | 93,321 | still written (about one per bot) and never read: stop creating it, then drop. Not "unused". |
| D14 message_thinking | count | 33,385 | holds data; only the seed reads it; stays until seeding is gone (see PR10 verdict). |
| D14 recruiting_assessments | count | 60 | not zero: legacy rows exist; read before dropping. |
| D14 recruiting_research_tasks / actions | count | 775 / 0 | tasks hold legacy rows, actions empty. |
| D14 memory_documents.data not null | count | 111 | not zero: stored values exist. |
| D14 runs.checkinReplyIds not null | total / last 3 days | 0 / 0 | safe to drop (staging). |
| D14 calibration rounds status <> 'shown' | count | 15 of 6,249 | stored old values exist: keep until migrated. |
| D14 historyCompactionSummary with no session | count | 149 (155 with a summary) | see D13 |

## File 14

| Variable | api / worker | Verdict |
|---|---|---|
| RAKAZO_AUTO_REVIEW | unset (container checked) | judge off by env on staging; no per-user rows either (row 1) |
| RAKAZO_FAST_MODEL | unset (container checked) | no fast model on staging |

## Verdicts in one list

- Seeding (PR10, X1): still in use. Keep.
- Backfill code in recruiting-bootstrap: still has work (cursor non-null). Keep.
- Auto-review judge, team chat, Slack bot, messaging identities, taught skills, backup models, second memory store, agent_homes, checkinReplyIds: unused on staging, so safe to delete once production shows the same.
- browser_profiles: written for every bot, read by nobody: stop the writer first.
- recruiting_reply, update_lead_interest family: 0 calls since 10-15; recruiting_crm_target, recruiting_reminders: in use; crm_import: rare.
- Grade words: letter grades and object-shaped tiers exist (about 3,000 rows); 83% of rows have no tier.
- RLS: not applied on staging API (ACTOR_DATABASE_URL unset).
- Usage not recorded (D3): still happening.
- Calendar create (Z plus timeZone) and the Instantly webhook plan: not settled.
