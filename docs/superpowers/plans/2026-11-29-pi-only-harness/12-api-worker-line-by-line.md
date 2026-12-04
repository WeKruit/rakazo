# apps/api + apps/worker: line-by-line classification

Code read: rakazo `claude/project-thread-s66edx` at c935238 (= 853a66a plus one commit that touches only `packages/adapters`; `git diff 853a66a c935238 -- apps/api/src apps/worker/src` is empty). Scope: all 61 non-test `.ts` files in `apps/api/src` (59) and `apps/worker/src` (5), 23,487 LOC. Read in order: `router.ts` (8,320) all handlers and helpers, `team-chat-bridge.ts` (1,364), `app.ts`, `thread-target.ts`, `thread-message-pages.ts`, `worker/index.ts`, then every other file. Files under 130 lines with no session/run/prompt markers (env, health, http-body, body-limit, signatures, pagination, cli/*, release-staging, secret-migration, screen-proxy, mcp-material, local-settings, billing-webhook, messaging-webhook, index) were read whole. For the OAuth/connection block (`router.ts:5789-6616`) I read every handler; its body is credential race handling and has no session, run, card or prompt code.
References: Pi 0.87.1 (`agent-harness.d.ts` steer/followUp/abort/retry, `harness/runtime/lane.js`); Workloop PRD `docs/handoff/2026-10-23/workloop-prd-zh.md` (§1.11 drain, §2.3 input outbox, §2.11 parked run, §5.4 automations); inventory `0-own-harness-inventory.md` §1/§3 (O1–O6, G1, G8, row 10); hand-off audit `handoff-session-behaviour-20261129.md` (owns mirrored/closed asks, background work, bot-messages).
Evidence: every row below is **R** (read in this session). Rows that need a production value say "needs staging read".

## 1. Totals

| Class | LOC | Where |
|---|---|---|
| (a) Pi / Workloop used as-is | 0 own lines | api/worker only reach Pi through `@rakazo/adapters`. The ~12 `submitConversationInput` / `wakeSessions` calls in handlers use the Workloop input outbox (§2.3) as-is and are counted inside their handler's class |
| (b) instruction text (not inside an OWN row) | 15 | `webhook-inbound.ts:46-50` untrusted-payload fence, `:356-364` "Run routine …" framing |
| (c) recruiting tools / domain / guardrails | 1,910 | router recruiting RPCs, CRM role/workspace, sender mailboxes, approval rules, credits gate, CRM sync and auto-sync, recruiting card projection and vendor-name hiding, artifact isolation, recruiting search |
| (d) ordinary product code | 16,269 | auth, spaces, bots, groups CRUD, models/OAuth, connections, MCP servers, computer/sandbox, memory UI, routines, boards, voice, billing, usage, messaging channel, webhooks, composition roots |
| **OWN harness** | **5,293** | 33 rows below. Not recruiting at all: team chat 1,945, taught skills 567, onboarding 346, MCP-assign cards 334. Run-row status and routing: thread-target 746, router 572, thread-message-pages 177, run readers 642 |

Earlier inventory counted api OWN at 1,450 (O1–O6). Reading line by line adds 3,843: the whole team-chat stack, onboarding, run-status composition in thread-target and thread-message-pages, the run-record readers, and the router rows R1–R17.

## 2. OWN rows

Verdict key: DEL = delete. REPL = replace with the named mechanism. "HO" = the hand-off thread owns it (PR A/B); listed only so the line is visible.

| # | File:lines | LOC | What it does | Harness mechanism that does it | Verdict |
|---|---|---|---|---|---|
| A1 | `team-chat-bridge.ts:1-1364` | 1364 | Slack bridge. A `setInterval` polls every 1 s (`:190`). Its own message state machine `received/observed/deferred/queueing/running/delivering/delivered/ignored` (`:600-680`) with leases and heartbeats (`:332-375`), exponential backoff retry (`:1300-1340`), and an ambient LLM judge loop (`:771-915`). Final delivery is chosen from `run.status` (`:670-678`). Synthetic text it writes: "… completed the request without a written reply" (`:94`) and "could not complete the delegated request" (`:722`). Steering prompt to the model: "Respond to the team only when useful" (`:118`) | Pi lane input (`steer`/`followUp`) for inbound; reply = the turn's text; Graphile job retry/backoff for delivery | DEL (not recruiting; P18 channels) |
| A2 | `team-chat-startup.ts:1-82` | 82 | ownership-reason constants, pending buffer, startup timeouts for A1 | — | DEL with A1 |
| A3 | `team-chat-judge.ts:1-303` | 303 | Second LLM decides whether a bot speaks. Runs on `PiAgentRuntime.run` (the G1 loop), regex-parses JSON (`:69`), and its instructions steer ("Silence is the default…", `:160-165`) | coordinator agent decides; no judge | DEL (= O3, now R) |
| A4 | `app.ts:887-1104` (team-chat parts), `env.ts:99-102,233-235` | 196 | Builds the judge and the bridge, starts it with a retry loop, hands deferred inbound between routines and the bridge | — | DEL with A1 |
| A5 | `taught-skills.ts:1-567` + `router.ts:4941-4977, 3757-3766` | 614 | Records desktop demos into "playbooks". `cancelActiveRuns` updates run rows to `cancelled` directly and bypasses the session (`:99-120`). `assertTeachingSendAllowed` refuses every user send with "Stop teaching first" (`:89-97`; called from `router.ts:1083-1093,3000,3158`). Test runs submit an internal prompt (`:484-506`) | Agent Skills `SKILL.md` files (already stored by `agent-skills.ts`); stop = session stop input | DEL (= O2, now R) |
| A6 | `mcp-approval.ts:1-271` + `router.ts:5502-5564` | 334 | Rewrites `mcp_approval` card blocks across a bot's threads and assigns an MCP server. This is a settings card: no run waits on it | plain settings action; the agent sees the new tools on its next turn through Pi tool discovery | REPL (= O1, now R) |
| A7 | `onboarding.ts:1-346` | 346 | Code writes bot-role messages: a fixed focus questionnaire (Slack/Notion/HackerNews), "Got it…", "Hit those two…". The model later reads them as its own turns | instructions (recruiting bots have instructions, so `promptFocus` returns at `:117`) | DEL (code speaks as the agent; fixed questionnaire, P14) |
| R1 | `router.ts:777-778, 3189-3200` | 14 | `HANG_UP_PROMPT`, an invisible internal input: "First call end_call … Then, if anything … complete it now…" | fact input `{call ended, callId}`; the behaviour goes in instructions | REPL (steering text, Dev std 7) |
| R2 | `router.ts:840-872, 2160-2162` | 36 | `BOT_INTRO_PROMPT` + `enqueueBotIntroRun`: an automatic hidden turn on bot creation that tells the bot what to say | none needed | DEL |
| R3 | `router.ts:1764-1820, 2105-2107` | 58 | `models.backups/setBackups` settings for our own backup-model chain | Pi `retry` policy + one model per lane (`agent-harness.d.ts:628`) | DEL with O7 |
| R4 | `router.ts:2333-2338` | 6 | `teamChatAmbientEnabled`, `teamChatRules` bot fields | — | DEL with A1 |
| R5 | `router.ts:2645-2650, 2654-2659` | 12 | groups.update/archive cancel runs by `runJobKey(runId)` | session stop input on each member lane (Pi `lane.requestAbort`) | REPL |
| R6 | `router.ts:2850-2855` | 6 | thread stream drops peer/background run events by run trigger | HO | HO |
| R7 | `router.ts:2926-2943` | 18 | `threads.stop/backgroundTasks/cancelTask` → `stopThreadRuns`, background tasks | stop input only; one running read | REPL (= O4/O5) |
| R8 | `router.ts:2944-2992` | 15 of 49 | `threads.clear` cancels run jobs and purges memory by `historyCompactionGeneration` (legacy summary generations) | new Pi session for the thread + stop input; Pi compaction entries replace generations (inventory O8) | REPL |
| R9 | `router.ts:3062-3125` | 25 | group follow-up fans one message out to several bot sessions picked by `resolveGroupTargetBotIds` | one coordinator session input; the coordinator delegates (Workloop §4.2 spawn/send) | REPL |
| R10 | `router.ts:3228-3309` | 82 | `threads.answer`: `answerRunInput`, then mirrored-ask source, then closed-ask fallback. **Checkpoint:** throws CONFLICT "This prompt is no longer awaiting an answer" (`:3274-3277`), so a press is refused | card answer = session input, always accepted (Pi `steer`/`followUp`) | REPL (mirrored/closed parts HO; the refusal is ours) |
| R11 | `router.ts:3664-3683, 7760-7783, 7916-7975` | 104 | Screen takeover is tied to run status `waiting_takeover`. `bindWaitingTakeoverToControl` and `enqueueTakeoverContinuation` resume a parked run | tool awaits the user; resume = input on the lane (Workloop §2.11 parked run) | REPL |
| R12 | `router.ts:4232-4238` | 7 | `workEstimate` reads `work_estimate` effects filtered by run status | HO (background-wait) | HO |
| R13 | `router.ts:5509-5512` | 4 | `discoveryWarmJob` enqueue after onboarding | inventory row 10 (migration leftover) | DEL |
| R14 | `router.ts:7016-7037, 7593-7618` | 48 | auto-review settings RPC + loader | — (G3: recruiter confirms sends) | DEL with auto-review |
| R15 | `router.ts:7297-7304` | 8 | `runs.trace/list` RPC over run rows | Pi session entries (tool calls/results are already in the session file) | REPL with run rows |
| R16 | `router.ts:7425-7443` | 19 | sidebar status from `bot.status` (latest run row: queued/leased/waiting_input/waiting_takeover) | one running read from the lane (busy / pending tool) | REPL |
| R17 | `router.ts:1219-1268` (status part only, 4 lines) + `spaceNavigationDto` status/runErrorId | 6 | sidebar fingerprint built on run status | as R16 | REPL |
| T1 | `thread-target.ts:101-105, 958-987, 1004-1018` | 45 | `STEERABLE_RUN_STATUSES`/`steersUserMessage`. Code picks which teammate receives a "follow_up" from run rows, and releases takeover for live runs | Pi `session-host` already steers on a busy lane, follows up otherwise (`session-host.ts:410-439`) | REPL |
| T2 | `thread-target.ts:152-241` | 90 | `replayExistingSend` rebuilds a send result from run rows/receipt events and re-wakes sessions | client nonce on the session input (Workloop §2.3 input outbox is already idempotent) | REPL |
| T3 | `thread-target.ts:383-659` | 277 | `readThreadSnapshot` derives the thread's "run" by status precedence (waiting > busy > newest failed), live events per run, `includeWaitingAskMessages` | one running read (lane busy + pending tool call) + Pi session entries | REPL |
| T4 | `thread-target.ts:660-697` | 38 | `mapRun` DTO | goes with run rows | DEL with T3 |
| T5 | `thread-target.ts:906-913` | 10 | **Regex on human text decides routing**: when `addressing !== "coordinator"` (developer view, `useShellMessages.ts:453`) the typed text is scanned for `@Name`/`@everyone` (`core/group-mentions.ts:13-55`). With no match it defaults to the first member | coordinator only; explicit ids only | DEL (P9) |
| T6 | `thread-target.ts:741-760` | 20 | **Checkpoint on information**: `assertCorrespondenceScope` refuses the recruiter's message with "Open the current role's email before sending this message." when the selected email's role is not the active role | pass the reference as data; the mail tool checks role scope at use (data isolation lives in the tool) | DEL |
| T7 | `thread-target.ts:1102-1191` | 90 | background tasks over run rows | HO | (= O4) |
| T8 | `thread-target.ts:1192-1383` | 192 | `stopThreadRuns` cancels run rows and computer leases, and writes a code-authored transcript line `stoppedNotice` | stop input only (Pi abort) | REPL (= O5) |
| M1 | `thread-message-pages.ts:270-311` | 42 | `includeWaitingAskMessages`: card visibility comes from `run.status === "waiting_input"` | the pending card = the Pi tool call without a result in the session | REPL |
| M2 | `thread-message-pages.ts:441-575` | 135 | peer/background run filters (`withoutPeerRunMessages`, `isPeerRun`, `isBackgroundRun`, `shouldForward*`) | HO (bot-messages / background) | HO |
| W1 | `thread-work-timing.ts:1-27` | 27 | background-work timing from effects × run | HO | (= O6) |
| W2 | `routine-runs.ts:1-327` | 327 | routine history walks run rows and hand-off blocks into a delegation graph | Pi session entries per lane; Workloop automation run log (§5.4) | REPL |
| W3 | `run-trace.ts:1-198` | 198 | developer trace assembled from events and usage per run | Pi session entries + usage | REPL |
| W4 | `runs.ts:1-117` | 117 | activity list over run rows | one running read + session list | REPL |

OWN machinery in `packages/adapters`, wired here (counted in the inventory, not above): `createJobReconciler` (stuck sweeps; `app.ts:619-629`, `worker/index.ts:416-427`), `afterSessionRun` (`app.ts:614`, `worker/index.ts:396`), `createRunExecutor` and `PiAgentRuntime` (`app.ts:533-591`, `worker/index.ts:330-372`). `replySuggestions: true` is still passed to the executor in both roots (`app.ts:540`, `worker/index.ts:337`), although the inventory lists `reply-suggestion.ts` as having no production importer. That conflict needs a check of `executor.ts:1216`.

### Code-written text the model reads that steers (Dev standard 7)
- `router.ts:778` HANG_UP_PROMPT, which gives orders ("First call end_call … Then … complete it now").
- `router.ts:840` BOT_INTRO_PROMPT ("say what you understood … ask for anything you need").
- `team-chat-bridge.ts:118` "Respond to the team only when useful."; `team-chat-judge.ts:160-165` judge instructions.
- `onboarding.ts:262-305`: bot-role texts that become the model's own history.
- Built on the api send path but living in `packages/core`: `connectorIntentLine` "Use these connectors if relevant: …" (`core/composer-mentions.ts:120`, appended by `artifacts.ts:737`), and `blocksToAgentHistoryText` "Use savedRead with native read_history when present … Never infer identifiers" (`core/attachments.ts:139`, through `promptTextForAttachments`). The owner of `packages/core` should fold these into instructions.
- Allowed (facts or a safety fence): `formatUntrustedDeliveryPayload` (`webhook-inbound.ts:47`), the routine "Run routine X:" header plus the user's own routine prompt (`:356`).

### Checkpoints on information (code refuses or gates on a card, typed reply or state)
1. `router.ts:3274-3277` refuses a card press with CONFLICT (R10).
2. `thread-target.ts:741-760` refuses the message when the selected email is not the active role's (T6).
3. `taught-skills.ts:89-97` refuses all sends while teaching (A5).
4. `team-chat-bridge.ts:600-680` decides delivery from run status (A1).
- Kept on purpose (guardrails, not checkpoints): `sendAsActor` no-model and credits-exhausted refusals (`router.ts:1081-1090`, spend limit P19); isolation errors; computer "Stop the bot first" / "Other Team bots are still using this computer" (sandbox safety, `router.ts:2380-2386, 3390-3401`).

### Regex / keyword on human text (P9)
- T5, `@mention` routing on typed text (developer view path).
- `messaging-inbound.ts:79` → `core/messaging-commands.ts:7-12`: the exact words YES/NO/LEAVE typed in a chat-app DM approve, decline or leave a channel. This is the external chat-app surface, which is not recruiting, so it is listed under (d) with verdict DEL (P18).
- Not human text, so fine: `router.ts:514` regex on error messages; `webhook-inbound.ts:55` event-label token.

### Needs staging read (read-only)
- Is the team chat live? Read the api service env `TEAM_CHAT_BOT_ID` / `SLACK_RAKAZO_BOT_ID`, and run `SELECT count(*), max("createdAt") FROM external_messages;`
- Is the messaging surface live? `SELECT provider, count(*) FROM messaging_identities GROUP BY 1;`
- Do taught skills exist? `SELECT status, count(*) FROM taught_skills GROUP BY 1;`
- Are backup models or auto-review in use? `SELECT count(*) FROM space_backup_models;` and `SELECT enabled, count(*) FROM action_auto_review_preferences GROUP BY 1;`

## 3. Compact per-file list: (c) and (d)

**(c)**
- `router.ts:1004-1067` CRM role workspace open/attach.
- `router.ts:1595-1656` sender-mailbox assign (Instantly).
- `router.ts:2539-2569` CRM group create.
- `router.ts:4033-4479` all recruiting RPCs: inbox, analytics, sequence draft, CRM, scheduling, correspondence, campaign, candidates, overview, criteria, roles, reminders, notes, calibration, feedback, research (spend redaction).
- `router.ts:6951-7015` approval rules (user permission rules).
- `router.ts:7276-7283` recruiting search targets.
- `recruiting-crm-sync.ts` CRM copy.
- `recruiting-crm-autosync.ts` hourly pass. It uses `setInterval` in the API process; the vendor mechanism is Graphile crontab. The domain logic stays.
- `recruiting-read-view.ts`, `recruiting-scheduling.ts`, `recruiting.ts` and `recruiting-campaign-details.ts` (re-exports).
- `thread-message-pages.ts:33-262` vendor-name hiding (guardrail) + CRM-bind card display.
- `artifacts.ts:147-198` internal recruiting artifact isolation.
- `search.ts:10-75` recruiting targets.

**(d)**, one line each:
- `router.ts`: auth middleware, aiConsent, billing, preferences, spaces (incl. deletion claim), bootstrap, deployment, updater, models/OAuth, bots CRUD/setComputer/archive/webhook secret, groups CRUD, botSections, threads head/get/messages/subscribe/send/react/canvas/poll/markRead, computer (boot/stop/files/terminal/screen/takeover mechanics), memory UI, routines CRUD/testRun (Workloop automations; `expandRoutineSkills` inlines skill text, a small overlap with Pi skill invocation), scratchpad, boards/tickets (flagged), agentSkills CRUD (SKILL.md format), capabilities, MCP servers/OAuth, integration setup, connections OAuth, messaging channels, externalConversations, agent/bot secrets, artifacts, usage, export, notifications, links, voice, plus helpers `7401-8320`.
- `app.ts` composition root, minus A4.
- `thread-target.ts:1-100,106-151,242-382,698-740,761-905,914-957,988-1003,1022-1101,1384-1400`: target resolution, send transaction, queued edit, reactions, unread.
- `thread-message-pages.ts:312-440,576-619`: paging and the DTO.
- `artifacts.ts`: upload/list/versions/delete/attachments.
- `messaging-inbound.ts`: external chat-app inbound. Not recruiting; DEL candidate (P18), plus the keyword commands above.
- `webhook-inbound.ts`, `webhook.ts`, `github-webhook.ts`: routine automations (Workloop §5.4).
- `voice.ts`: TTS/STT.
- `search.ts:76-418`: space search.
- `server-update.ts`: self-update sidecar.
- `ai-consent.ts`: model/memory/voice data-recipient consent.
- `public-web.ts`: static web server.
- `billing.ts`, `billing-webhook.ts`: Stripe.
- `memory-provider-config.ts`, `memory-revisions.ts`: memory settings and edits.
- `integration-catalog.ts`, `agent-secrets.ts`, `agent-skills.ts`, `shared-routines.ts`.
- `prewarm.ts`, `computer-status.ts`: sandbox. Both read run status; this goes with the run rows.
- `bot-update.ts`, `bot-thread.ts`, `screen-proxy.ts`, `mcp-material.ts`, `local-settings.ts`, `secret-migration.ts`, `http-body.ts`, `request-body-limit.ts`, `webhook-signature.ts`, `list-pagination.ts`, `messaging-webhook.ts`, `health.ts`, `release-staging.ts`, `index.ts`, `env.ts`, `serializable-retry.ts`, `cli/secrets-infisical.ts`, `cli/artifacts-copy.ts`.
- `worker/index.ts`: composition root. Its embedding `setInterval` is history search; Graphile crontab would be the vendor mechanism.
- `worker/drain.ts`: deploy drain, the same behaviour as Workloop §1.11.
- `worker/health.ts`, `worker/release-staging.ts`, `worker/secret-store.ts`.
