# 15 — Verification of open rows (files 0–10)

Code read at rakazo origin/stage `09370cca` (the audits were written at `853a66a`; there is one commit between them, which touches session-host.ts, executor.ts mail-reply, mail-reply.ts and LESSONS.md). Pi 0.87.1 and graphile-worker 0.17.3 were read from node_modules. References were fetched on 2026-11-29. Nothing was run against staging or production. Every live value is written below as an exact read-only query.

Result key:
- **CONFIRMED**: the claim holds as written.
- **WRONG**: the claim does not hold; the correction follows.
- **needs staging read: <query>**: only a live read can settle it.
- **SUPERSEDED**: true at 853a66a, changed at 09370cc.
- **NOT READ-SETTLEABLE**: needs an eval or a trial deletion; the method is named.

## File 0

| Source | Claim | Checked | Result |
|---|---|---|---|
| 0 / O23 | auto-review-factory.ts keeps the judge factory | auto-review-factory.ts; executor.ts:4950, 4967; core/action-approval.ts:541-555; auto-review.ts:54; executor.ts:2299-2311 | CONFIRMED. It builds the jev, llm or scripted judge. The judge runs only through planActionGate "judge": default-source consequential tools, enabled, checker configured. A required card always wins ("ask"). It is enabled by env RAKAZO_AUTO_REVIEW (from the Modal secret, not readable here) and by per-user rows. Needs staging read: `select enabled, count(*) from action_auto_review_preferences group by enabled;` |
| 0 / O59 | memory-tools.ts has six memory write tools | memory-tools.ts:30-77 (MEMORY_TOOL :47) | WRONG. It is one `memory` tool with Anthropic memory-tool commands, which is already the target shape. |
| 0 / O84 | scratchpad-context.ts: REPLACE | grep for importers across packages/ and apps/ | WRONG. Nothing in production calls it, so it is dead: DELETE, not REPLACE. The scratchpad tool already writes the whole list. |
| 0 / O87 | skill-tools.ts exposes skill_read/create/update/delete | skill-tools.ts; executor.ts:3049-3053, 6443 | WRONG. No skill_* tools exist. The file is the store behind write_file and read_file for skill paths. |
| 0 / O114 | model-backups.ts can go | model-backups.ts; web ModelBackupsSettings.tsx; mobile models.tsx | CONFIRMED that it is the backup-model settings store. Deleting it means deleting that settings UI on web and mobile as well. |
| 0 / O117 | thread-listing.ts derives the sidebar status | thread-listing.ts (activeRunSelection, liveTurnWhere, latestThreadMessages) | CONFIRMED. It derives the avatar status from run rows. It also holds the preview query (latestThreadMessages), and that part stays. |
| 0 / (d) | files not read line by line may hide more OWN code | events.ts:1325-1356; team-chat-bridge.ts:28, 120-125, 185; router.ts:452, 852-871; worker index.ts:406-427 | CONFIRMED. More OWN code exists there: (1) the run/attempt status waiting_input written on a card pause; (2) a 1 s reconcile setInterval plus the steering text "Respond to the team only when useful…" in team-chat-bridge; (3) enqueueBotIntroRun and reconcilePendingConnections in router; (4) the embedding sweep setInterval in the worker. |
| 0 / LOC estimates | the line counts that deletion would save | none | NOT READ-SETTLEABLE. Method: trial deletion on a branch, then typecheck. Treat the counts as estimates. |
| 0 / executor ranges | the ranges split at markers | executor.ts:4160 `if (name === "recruiting_crm_target")`, :6377 `if (name === "computer_observe")` | CONFIRMED at 09370cc. |
| 0 / PR10 | seedSession is a one-time migration; every live conversation is already seeded, so it can be deleted | session-driver.ts:73-81 (isSeeded), 176-195; session-seed.ts (teammateIds / firstUnseen) | WRONG premise. Seeding runs whenever a new session opens, including a teammate's first session in an existing group thread. It cannot be deleted unless room catch-up (file 1 class D) replaces it. Leftover count, needs staging read: `SELECT count(DISTINCT (m."threadId", m."botId")) FROM messages m WHERE m.role='bot' AND m."botId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_sessions s JOIN session_values v ON v."sessionId"=s.id AND v.namespace='rakazo.seed' AND v.key='done' WHERE s."threadId"=m."threadId" AND s."botId"=m."botId");` |
| 0 / Pi skills scoping | Pi resources.skills can be scoped per agent | node_modules pi agent-harness.d.ts:617-640, 689-690; types.d.ts Skill | CONFIRMED. AgentLane.setResources applies to one lane, and our lanes are per (thread, bot). |

## File 1

| Source | Claim | Checked | Result |
|---|---|---|---|
| 1 / OpenAI dynamic instructions (reference not fetched) | dynamic instructions are recomputed for each run | openai.github.io/openai-agents-python/agents/ | CONFIRMED in part. The function receives agent and context and returns the prompt; the page does not state how often it is called. The row's own conclusion is already settled by Pi generation.js. |
| 1 / Agent Skills spec | the skill name rules | agentskills.io/specification | CONFIRMED. 1-64 characters; lowercase a-z, 0-9 and hyphens; no leading, trailing or consecutive hyphens; must match the directory name. |
| 1 / row 2 | the input carries no date | session-host.ts:161-175 at 09370cc | SUPERSEDED. inputMessage now appends formatCurrentTimeInstruction to every input. |
| 1 / row 8 | a skill body is summarized away after compaction and never re-attached | grep for re-attach logic; session-config.ts:98-113 (before_compaction only); pi compaction.js:253-266 | CONFIRMED reachable. Nothing re-attaches a skill after compaction. |
| 1 / row 9 | a teammate's group posts never reach the other bot's session | events.ts:617-640; every caller of submitConversationInput and WakeOnce; group-handoff.ts:170 | CONFIRMED reachable. Input goes to one bot only. No caller forwards a teammate's posts; a hand-off carries only the hand-off text. |
| 1 / row 11 | some skill names contain spaces, against the spec | recruiting-defaults.ts:382-486; builtin-skills.ts:14, 29, 40; agent-skills.ts:20-25 | CONFIRMED. skillNameAtLocation accepts spaces. |

## File 2

| Source | Claim | Checked | Result |
|---|---|---|---|
| 2 / "No, and tell Claude…" reference | Claude Code sends the denial comment as the reason | code.claude.com/docs/en/permissions | CONFIRMED. On No with a comment, it "sends your comment to Claude as the reason for the denial". On Esc, or No without a comment, the turn stops. |
| 2 / large results reference | Claude Code inlines about 30k characters, then writes a file | code.claude.com tools-reference | CONFIRMED. Up to about 30,000 characters inline; beyond that, a file path plus a 2,000-character preview. Ours is 12,000 (session-tools.ts:725-745). |
| 2 / row 4 | an approved effect replays in a later run whose model never sees the result | session-host.ts:409-415; events.ts:1031-1039; executor.ts:2351-2365; setup loop executor.ts:9200-9350 (while at :9226); run-turns.ts:149 | CONFIRMED reachable. While a run is live, the card answer is steered in as words and the effect is already marked approved. The next run's setup moves every approved effect of the thread from ended runs and replays it before the first model step. The outcome goes only into approvedCalls, which only cardAnswerPrompt reads. So in an ordinary message or wake run the send happens and the model never sees the result. |
| 2 / row 5 | a card tool in a mixed batch does not stop the turn | guardrails.ts:99-101; pi agent-loop.js:463-465; grep for pausePending | CONFIRMED reachable. after_tool marks only the card call as terminating, and Pi stops only when every call in the batch terminates. pausePending is read only in pi-runtime.ts. |
| 2 / row 8 | deniedEarlierThisTurn is dead | approval-effect.ts:380-422; executor.ts:2351-2365 | WRONG in part. It looks up by the effect's runId, and setup moves only approved effects. It is reachable only when a card was called in a mixed batch (row 5), was denied while that run is still live, and the same kind of call is requested again in that run. It is not fully dead. |
| 2 / row 9 | the replay-queue refusal can be hit | executor.ts:9200-9350, 4064-4072 | CONFIRMED unreachable from model calls. Every branch of the setup loop drains the queue (taken or notTaken), so nextApprovedTool is empty afterwards and :4064-4072 never fires. |

## File 3

| Source | Claim | Checked | Result |
|---|---|---|---|
| 3 / row 6 | the provider's raw error text is shown to the recruiter | web useShellController.tsx:861-869; useShellRoster.ts:201-205; tool-activity-preference.ts:43-45; mobile thread.tsx:2074-2081; browser-notifications.ts:70-75; thread-target.ts:689 | WRONG. The web shows "The reply stopped. Try again." (or the reconnect or computer lines) unless showToolActivity is on, and only the deployment owner can turn it on. Mobile and notifications show generic text only. The correction: the raw clamped text still travels in the API payload, so it can be read, but it is not shown. |
| 3 / row 14 | after a stop, the stop line is a DB message and the aborted turn is dropped from the model's view | thread-target.ts:1262-1300; pi transform-messages.js:159-165; code.claude.com interactive-mode | CONFIRMED. Reference: on Esc, "Claude keeps the work done so far" and queued messages are sent next. The exact transcript marker wording is not documented. |
| 3 / row 15 | Stop clears the runs, but sandbox teardown is partial | useShellAgentActions.ts:170-205; thread-target.ts:1222-1262 | CONFIRMED. Teardown covers only the cancelled ids. |
| 3 / row 16 | a model missing from Pi's catalog counts $0 toward the spend limit | guardrails.ts:117-120; run-projection.ts:517-547 (estimateCatalogTokenCostUsd); pi-runtime.ts:870-888 | CONFIRMED reachable. The guardrail adds Pi's cost.total, which is 0 for a model newer than Pi's catalog, while the stored record is priced from our catalog. The $5 limit never trips for such a model. |

## File 4

| Source | Claim | Checked | Result |
|---|---|---|---|
| 4 / Worker Pro recovery (reference) | Pro releases jobs on a missed heartbeat | worker.graphile.org/docs/pro/recovery | CONFIRMED. Jobs go back to the pool, with backoff. |
| 4 / NOTIFY (reference) | NOTIFY has no durable backlog | postgresql.org/docs/current/sql-notify.html | CONFIRMED. The payload must be under 8000 bytes, and nothing is kept for listeners that are not connected. |
| 4 / advisory locks (reference) | session-level advisory locks are not transactional | postgresql.org/docs/current/explicit-locking.html | CONFIRMED. They are held until unlock or session end. |
| 4 / row 1 (and file 9 row 10) | Graphile replace/dedupe semantics | graphile-worker 0.17.3 sql/000018.sql (add_jobs; add_job delegates to it) | CONFIRMED. replace on an unlocked job resets attempts to 0 and last_error to null. On a locked job it sets key=null and attempts=max_attempts. unsafe_dedupe is marked "DO NOT USE THIS". |
| 4 / row 3 | closePoolSessions at shutdown kills the pool, so later work fails | db/client.ts:38, 87-91; worker index.ts:445-450; app.py exit_grace_period | WRONG (overstated). It ends the physical clients at 4 s, but the pool stays usable and later queries open new connections. Only statements in flight at 4 s, and LISTEN, are cut. Separately, the comment at db/client.ts:38 ("killed 8 s after SIGTERM") is stale: exit_grace_period is 30. |
| 4 / row 5 | the wakeup check is two statements (a race) | wakeup.ts:31-38, 70-88 | CONFIRMED reachable. A SELECT, then addJob. |
| 4 / row 7 | queue starvation behind the drive jobs | app.py:29 (GRAPHILE_WORKER_CONCURRENCY 10); the drive holds a slot until 30 s idle | Mechanism CONFIRMED. Impact needs staging read, repeated over time: `select task_identifier, count(*), min(run_at) from graphile_worker.jobs where locked_at is null and run_at < now() group by 1;` |
| 4 / row 8 | the session pool's poolMax 4 makes callers wait | worker index.ts:134-139 | Config CONFIRMED: poolMax 4, which applies only when REALTIME_DATABASE_URL differs from DATABASE_URL (both are set in the Modal secret). Impact needs a staging log read: db.pool.wait events for application_name rakazo-worker-session. |
| 4 / row 14 | a reconnecting follower loses its in-memory transients | events.ts:54, 2185-2251 | CONFIRMED. The transients are kept per follower in memory, and a reconnect starts an empty follower. |

## File 5

| Source | Claim | Checked | Result |
|---|---|---|---|
| 5 / row 3 | Stop never reaches Exa between polls | Exa SKILL (fetched); recruiting-research.ts poll loop | CONFIRMED gap. The documented cancel ("abort the streaming call… server will attempt to cancel the upstream run") applies only to a call in flight. Between the minute wake-ups no call is in flight. |
| 5 / row 4 | a lost run can be found by filtering List runs on metadata | Exa list-runs reference (fetched); recruiting-research.ts:395-441 | WRONG in part. List runs takes only limit and cursor: there is no metadata or userIdentifier filter. A lost run can be found only by paging through all runs and matching the returned `metadata`. The code fact (we send no metadata) is CONFIRMED. |
| 5 / row 10 | the criteria re-check drops a second save made during a pass | recruiting-criteria-check.ts:270-282; executor.ts:7409-7418 | CONFIRMED reachable. An in-process Set skips the second save. People judged by the first pass against the older requirements no longer count as "unjudged", so they are never re-judged. |
| 5 / row 16 | previousRunId is never sent | grep; recruiting-research.ts:377 (ownership check only) | Code CONFIRMED. Whether sending it helps is NOT READ-SETTLEABLE (needs an eval). |
| 5 / row 18 | the page reader calls a tool before MCP initialize | MCP spec lifecycle (fetched); exa-page-reader.ts:13-30 | Spec violation CONFIRMED: initialization MUST come first, and the client SHOULD NOT send requests before it. Whether the server tolerates it needs a staging log read: the count of "page reader failed" warnings. |
| 5 / row 21 | Cal.com checks for conflicts by default | Cal.com v2 create-booking (fetched) | CONFIRMED. allowConflicts bypasses the "availability conflict checks", so they run by default. |
| 5 / row 22 | an uncertain Calendar create is not read back; a duplicate create returns 409, so it is idempotent | Google Calendar events.insert (fetched); recruiting-scheduling.ts:594-602, 1255-1300; executor.ts:3477-3489 | Our side CONFIRMED: an uncertain create has no uid, so there is no readback. The reference part is WRONG: a client id is allowed (base32hex, 5-1024 characters, unique per calendar), but "we cannot guarantee that ID collisions will be detected", and 409 idempotency is not documented. |
| 5 / row 23 | the start time is sent as a Z instant alongside timeZone | recruiting-scheduling.ts:179, 699-712; Google Workspace MCP Calendar doc | Our side CONFIRMED (toISOString). The doc says to pass local time without Z when timeZone is set; what happens when both are sent is undocumented. Needs staging read: `select result from external_effects where status='completed' and request::text like '%create_event%' order by "updatedAt" desc limit 5;` then compare start.dateTime with timeZone. |

## File 6

| Source | Claim | Checked | Result |
|---|---|---|---|
| 6 / Instantly reply (reference) | POST /api/v2/emails/reply fields | developer.instantly.ai (fetched) | CONFIRMED. reply_to_uuid, eaccount, subject, body {html or text}. |
| 6 / RFC 3464 (reference) | bounce report structure | rfc-editor.org/rfc/rfc3464 (fetched) | CONFIRMED. multipart/report with report-type=delivery-status; Action is one of failed, delayed, delivered, relayed, expanded. |
| 6 / tau-bench (reference) | pass^k | arXiv 2406.12045 (fetched) | CONFIRMED. |
| 6 / OpenAI tracing, Inspect AI (references) | listed as not fetched | rows in file 6 | No row's claim depends on these. The OpenAI guardrails page fetch was truncated, but the tripwire classes are there. Nothing to settle. |
| 6 / D4 | References is set wrong on replies | RFC 2822 §3.6.4 (fetched); mcp-connector.ts:577 | CONFIRMED. References should be the parent's References plus the parent's Message-ID. Ours sets References to inReplyTo only. |
| 6 / D5 | Instantly webhooks need a higher plan | Instantly webhook-events page (no plan note); Instantly blog (Hypergrowth and above) | needs staging read: `GET /api/v2/webhooks` with our Instantly key (a 402 means the plan lacks webhooks; a list means it has them). |
| 6 / D10 | stopping contact should use the block list, and the instruction contradicts the code | Instantly block-list API (fetched); outreach-stops.ts:228; recruiting-defaults.ts:471 | CONFIRMED. POST /api/v2/block-lists-entries (and bulk-create) exists for "A blocked email or domain"; the page does not show the bl_value field name or the account-wide scope. We DELETE the lead instead. The instruction "never… delete contacted leads" contradicts both stopContact and its own pause_campaign text. |
| 6 / D11 | no List-Unsubscribe is a compliance gap | Instantly create-campaign (fetched); instantly-native-writes.ts:693-703, 3603; grep in the Gmail path; support.google.com/a/answer/81126; own-mailbox-sends.ts:75 | CONFIRMED with a correction. insert_unsubscribe_header exists (its default is not stated). campaignBody omits it, while the clone list includes it. Gmail sends have no List-Unsubscribe header. However, Google's rule applies to marketing senders of more than 5,000 a day, and own-mailbox sends are capped at 50 a day. So the Gmail part is not a compliance gap; the Instantly part depends on volume. |

## File 7

| Source | Claim | Checked | Result |
|---|---|---|---|
| 7 / AskUserQuestion (reference) | answer format | code.claude.com agent-sdk/user-input (fetched) | CONFIRMED. Answers come back as `answers`. Free text goes in answers[question], or in `response` ("The user responded: …"). |
| 7 / I13 | PiAgentRuntime.run is still used by nested runs | grep for every caller | WRONG. The only callers are auto-review.ts:298 (when the judge is enabled), apps/api team-chat-judge.ts:133, and the dead reply-suggestion.ts. No nested agent run uses it. |
| 7 / I27 | the email-when-done offer is written in two places | completion-email.ts:22; recruiting-defaults.ts:157 | CONFIRMED duplicated. |
| 7 / I33 | the appended retry text steers the model | executor.ts:5141-5150; recruiting-research.ts:387-390 | WRONG. The appended text ("This is not an outage. A search that already returned keeps its people saved.") states facts. The steering is in the IsolationError text from recruiting-research.ts:387-390 ("Copy one unchanged, or start a new run with query."). |
| 7 / R13 and C10 | reachable only through an owner rule, so otherwise dead | action-approval.ts:273-283 (unattendedTriggerToolRequiresApproval); planActionGate judge to ask; connectorToolRequiresApproval; executor.ts:4444-4474 | WRONG. It is also reached (1) by webhook-triggered runs, for builtins outside UNATTENDED_SAFE; (2) when the auto-review judge escalates to ask; and (3) by CRM writes through a non-native server, because the verifiedInternalWrite bypass covers only the native one. |
| 7 / R40 | approvedAt gates nothing | usage.ts:228-252; recruiting-search-quality.ts:40; session-tools.ts:344-369; executor.ts:9485 | CONFIRMED. approvedAt is read only for round/scale cost labels and for the 'accepted' summary. An extra finding (a P9 concern): firstRoundPending derives a stage from data, hides the catalog, and routes the model. |
| 7 / C13 | after the MCP approval, the next run sees the server | mcp-approval.ts:154-185; session-driver.ts (`config ??=`) | WRONG in part. The approval creates the assignment, but the config is frozen for as long as a session holds ownership, so the lane sees the server only after release. Nothing tells the agent. |
| 7 / C22 | some event kinds are dead | contracts events.ts:563, 593; renderers, quote, speech-text; grep for emitters | CONFIRMED dead. Nothing emits those kinds. |

## File 8 (added on request)

| Source | Claim | Checked | Result |
|---|---|---|---|
| 8 / FIRST_PARTY_MCP_URL | is it set? | infra/ (no value); worker index.ts:175; api env.ts:131; infra sync_test_data.py:91, 120; core/hosted-staging.ts:30-34 | Not in infra code: it is read from the Modal secret ((staging app) on production; (staging app) on the `test` env). sync_test_data.py handles values for both, which suggests both are set. The scripted "staging" release profile forbids it. Needs staging read (and the same on production): `select count(*), count(distinct "userId") from mcp_servers where slug='recruiting-crm' and enabled;` |
| 8 / row 66 | conversationCalls reads the receipts | recruiting-checkin-mail.ts:243-268 | CONFIRMED. It reads external_effects receipts. The same calls exist in session_entries, but there is one session per (thread, bot), so a group thread needs all of its sessions. |
| 8 / rows 80, 83 | four Inbox writers overlap; the periodic re-index is redundant (NOT VERIFIED) | recruiting-global-inbox.ts:146-283; recruiting-reads.ts:165-170, 1756, 2036, 4524-4644, 4646-4652; apps/api recruiting-crm-autosync.ts:168-180 | WRONG. backfill and indexRecruitingInboxBatch are the only writers of source_kind 'import' (history-import receipts) and 'crm' (CRM mirrors). indexSavedRecruitingInbox replays saved receipts, including Gmail get_message and get_thread, which the per-read job ignores (isRecruitingInboxRead covers only get_email, list_emails and the native Instantly reads). The periodic pass runs for every role owner, whether or not a CRM is connected. Overlap exists only for Instantly reads. The others are backstops and sole writers. |
| 8 / row 138 | role saves require a current human source (inferred from headers) | recruiting.ts:1895-1910, 2144-2146, 2736; recruiting-feedback.ts:212-215 | WRONG. Role saves use runProvenance, which "never refuses a save over who wrote it". requireCurrentHumanSource applies only to feedback context without recordKeeping, that is, round approve and candidate hold, pass and resume. |
| 8 / row 139 | role saves validate their cited sources | recruiting.ts:646, 1260, 2682, 2718, 2959-3000 | CONFIRMED. validateReadSources checks the cited messages, artifacts and read receipts on role create, revise and mutation. |
| 8 / row 140 | the header behaviour, and moving it to Pi prepareArguments | recruiting.ts:3148-3161; executor.ts:3194; pi agent-loop.js:467-470; execution/tools.js:25; hooks.js:108-130 | The behaviour is CONFIRMED. The proposed mechanism is WRONG: prepareArguments is synchronous and receives only the arguments. The fitting hook is the async before_tool argument rewrite. |
| 8 / row 143 | the role-binding exports | recruiting.ts:129, 138, 623, 678, 703, 737 | CONFIRMED (createRecruitingRole, openRecruitingRoleInTransaction, bindRecruitingRole, getRecruitingWorkspaceRoleId, and the two error classes). |
| 8 / Teach UI on a recruiting bot | reachable? | web Shell.tsx:764-771; api taught-skills.ts:182-190; bootstrap :426-434 | Reachable in code. The overlay shows for any bot with a computer, and the API needs a running graphical computer. Recruiting bots get a computer of the sandbox kind. Needs staging read: `select c.kind, c.state, count(*) from bots b join computers c on c.id=b."computerId" where b."spawnKey" like 'recruiting:%' group by 1,2;` |
| 8 / role association | role is found through SQL over JSON; a column would be simpler | recruiting-reads.ts external_effects JSON queries | The code fact is CONFIRMED. "Simpler" is a design opinion: NOT READ-SETTLEABLE. |

## File 9 (cross-references)

| Source | Claim | Checked | Result |
|---|---|---|---|
| 9 / row 10 | Graphile semantics | see 4 / row 1 | CONFIRMED |
| 9 / row 26 | IsolationError and retry handling | executor.ts:5145-5151; recruiting-research.ts:377-393 | CONFIRMED (see 7 / I33 for where the steering is) |
| 9 / row 119 | previousRunId | see 5 / row 16 | Code CONFIRMED; the benefit needs an eval |
| 9 / row 136 | the criteria-check source follows the recruiter's choice | recruiting-criteria-check.ts:185-207 | CONFIRMED (the comment cites the recruiter's 11-25/26 decision) |
| 9 / row 143 | the first grade stays | executor.ts:6286-6340; db recruiting.ts:4760-4778 | CONFIRMED |
| 9 / row 152 | the campaign stops on a reply | instantly-native-writes.ts:700-701 (stop_on_reply, stop_on_auto_reply) | CONFIRMED |
| 9 / row 207 | (as stated in file 9) | the cited lines at 09370cc | CONFIRMED |
| 9 / row 211 | a Gmail failure reads as definitely not sent | mcp-connector.ts:2006-2007, 2108-2118 | CONFIRMED. The catch returns "Email not sent."; only a TypeError is treated as uncertain. |
| 9 / row 229 | memory is not loaded into runs, although the tool claims it is | session-load; system prompt build; memory-tools.ts:49 | CONFIRMED. Nothing loads it, and the tool text says "loaded into every run". |
| 9 / row 242 | the route text says "not Gmail" | recruiting-defaults.ts:477, 493 | CONFIRMED |
| 9 / row 243 | the check-in mail caps, and complete is only logged | recruiting-checkin-mail.ts:30-31, 390, 465; recruiting-checkin.ts:438-444 | CONFIRMED (GMAIL_THREADS=20, SAVED_CALLS=200) |
| 9 / row 253 | the CORE_TOOLS list | mcp-connector.ts:760-787 | CONFIRMED |
| 9 / row 272 | there is no date in the input | session-host.ts:161-175 | SUPERSEDED at 09370cc (the date is now in every input) |
| 9 / row 278 | (as stated in file 9) | the cited lines at 09370cc | CONFIRMED |
| 9 / row 291 | the aborted-tool wording | pi drive/tools.js (abortedOutcome "Tool execution was cancelled before completion.", INTERRUPTION_MARKER) | CONFIRMED |
| 9 / row 317 | an approved effect replays unseen | see 2 / row 4 | CONFIRMED |
| 9 / row 324 | (as stated in file 9) | the cited lines at 09370cc | CONFIRMED |
| 9 / row 336 | the seed is a one-time migration | see 0 / PR10 | WRONG premise (it runs at every new session open) |
| 9 / row 337 and line 371 | the status-line takeover is active on the session path | executor.ts:1827-1893, 2545-2563, 2591-2593, 8320-8334; recruiting-defaults.ts:35, 335 | CONFIRMED active. Per-operation setup sets quickReplyMessageId for triggers that are not the user's. replaceLatestReply consumes it from message_user (a recruiting base tool) and from mid-turn narration. It also applies the regex `/[?？]\s*$/` to the bot's own reply text (:1872, :1885), which violates P9. |

## File 10

| Source | Claim | Checked | Result |
|---|---|---|---|
| 10 / Gmail remote reply/forward | the remote Gmail MCP has reply and forward, and they are assigned | developers.google.com/workspace/gmail/api/reference/mcp (fetched); action-approval.ts:85 (GMAIL_SEND_TOOLS); bootstrap ensureGmailSends | CONFIRMED. reply, forward and send_message are all assigned. |
| 10 / Instantly remote vs local, same names | the local tool wins a name clash | mcp-connector.ts:760-787, 798-815 | CONFIRMED. directSet lists one tool per name with the native one first, so the local get_email and reply_to_email win. The remote list_emails has a different name, is not in CORE_TOOLS, and stays in the lazy catalog. |
| 10 / :4071 replay queue | unreachable | see 2 / row 9 | CONFIRMED unreachable |
| 10 / disabledBuiltinTools | which builtins are off for recruiting bots | none (live data) | needs staging read: `select "disabledBuiltinTools", count(*) from bots where "spawnKey" like 'recruiting:%' group by 1;` |
| 10 / usage of reminders, CRM tools, recruiting_reply, update_lead_interest | are they used? | none (live data) | needs staging read: `select payload->>'name' tool, count(*), max("createdAt") from events where type='agent.tool.called' and payload->>'name' in ('recruiting_reminders','recruiting_crm_target','recruiting_crm_import','recruiting_reply','native_instantly_update_lead_interest','update_lead_interest','crm_import_candidate') group by 1;` |
| 10 / taught and user skills | do any exist? | none (live data) | needs staging read: `select (select count(*) from taught_skills), (select count(*) from agent_skills);` |
| 10 / 1.4 target list | the proposed target tool list | none | A proposal, not a factual claim. NOT READ-SETTLEABLE (needs journeys). |

## Counts

- Rows: 95 in total.
- CONFIRMED: 70, including rows confirmed with a correction or with only the impact left open (several of these also carry a staging query).
- WRONG (full or partial): 17 rows.
  - Full: O59, O84, O87, PR10 and 9/336 (one premise), 3/6, 7/I13, 7/I33, 7/R13-C10, 8/80-83, 8/138.
  - Partial: 2/8, 4/3, 5/4, 5/22 (reference part), 7/C13, 8/140 (mechanism).
- Needs staging read as the only result: 4 rows. Across all rows there are 13 SQL or API queries, plus 2 log reads (pool wait, page reader failures).
- SUPERSEDED at 09370cc: 2 (1/2, 9/272).
- NOT READ-SETTLEABLE: 2 rows (LOC estimates, 1.4 target list), plus 2 parts of CONFIRMED rows (the previousRunId benefit, the role-column opinion).
