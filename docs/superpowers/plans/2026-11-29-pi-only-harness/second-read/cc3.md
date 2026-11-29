# cc3: line-by-line second read, core + contracts small files (117 files, 7,859 lines)

Code read: rakazo working tree (origin/stage 853a66a + c935238 per first reader). Read: every line of every file in list-cc3.txt (all 117, `cat -n` in 14 chunks), plus the callers named below (grep, then the call site opened). Read only, nothing run. References for P-rules: AGENTS.md P2/P5/P9/P10, Dev standard 7, first-reader 13-db-core-line-by-line.md.

## 1. Totals (lines)

| Class | Lines |
|---|---|
| OWN harness (run/queue/card/status/stuck/hand-off, own routing or word lists on human text) | 880 |
| (b) instruction text the model reads | 146 |
| (c) recruiting tool/logic + the 4 guardrails | 1,605 |
| (d) ordinary product code (UI, avatars, auth, transport, desktop, sandbox) | 5,228 |
| Total | 7,859 |

OWN by kind (sums to 880): run/status vocabulary and view derivation 213 (run-state 114, thread-tail 66, run-triggers 21, ids 12) - stuck/expire 119 - countdown 56 - checkpoints on information 94 (recruiting-playbook) - hand-off/wake 110 (bot-messages) - routing regex on human text 81 (group-mentions) - voice word lists 87 (farewell 55, barge-in 32) - reply-subject regex 34 - question trimming 10 - fallback-model UI 76.

## 2. Files with a non-(d) class or a flag

Class split is own/b/c/d in lines. Flags are file:line.

| File | LOC | own/b/c/d | Flags |
|---|---|---|---|
| core/src/bot-messages.ts | 183 | 110/73/0/0 | hand-off layer (Ref). Model-read steering text in code: :125-126, :130-131 ("Never decline...", "Before saying something cannot be done, check this roster", "Never bounce work"); :14 hop limit 6 refuses next delivery; wake prompt :163-182 states facts |
| contracts/src/recruiting-scheduling.ts | 163 | 0/15/148/0 | `.describe` texts steer: :94 ("you read with get_email"), :111 ("slot your calendar read returned ... inside the times the candidate offered"), :100-103, :119; :33 slot requires `availabilityEffectId` and :77 `mailRead` = receipt gate (C8); :142 refine rejects subject with CR/LF (header injection guard, keep) |
| contracts/src/builtin-tools.ts | 153 | 0/0/0/153 | tool-name registry :4-78 (includes `wait_for_work`, `delegate_work`, `stop_work`, `ask_user`, `request_takeover` = own harness tools, Ref); legacy merged-name map :93-105 |
| contracts/src/recruiting-crm.ts | 150 | 0/0/150/0 | no flag; `fields`/`limit<=50` :112 backfill cap is explicit in the result `skipped[]` (recorded, not silent) |
| core/src/recruiting-crm.ts | 149 | 0/0/149/0 | receipt parser for CRM import :95-126 and status :128-148 derive `ownerRunStatus` from run rows (terminal -> `stopped`); structured only; keep as import-receipt logic |
| core/src/secrets-guard.ts | 149 | 0/0/0/149 | startup env credential hygiene, not one of the 4 guardrails |
| core/src/run-state.ts | 148 | 114/0/34/0 | P10 retired `recruiting_grade` in :24,:37,:55,:101 (no run starts it); `isConversationalRun`+`NON_CONVERSATIONAL_RUN_TRIGGERS` :11-27,:111-114 have no caller except run-state.test.ts (dead); status table :66-75 + trigger sets = own run state machine; :121-148 keep (spend: $5 / 120 min per run, reply names the limit, not silent) |
| contracts/src/recruiting-account.ts | 138 | 0/0/138/0 | P5 second count: `status.savedPeople`, `status.shortlisted` :123-124 on the roles view and tool result; :127-128 `waitingOnYou.kind approval|question` exposes pending cards as status (S3) |
| core/src/user-error.ts | 126 | 0/0/0/126 | `runRecoveryAction` :8-18 compares error text to four English literals (duplicated in adapters/pi-oauth.ts:845, session-models.ts:38); regex list :34-45 decides whether an error is shown; :20-31 network-wording regex |
| core/src/approval-effect-key.ts | 121 | 0/0/121/0 | send idempotency key by run+tool+args :47-70 (keep, send guard); P10 :79-88 `legacyScopedToolEffectIdempotencyKey` "pre-fix rows" still called by executor.ts; :72-77 regex on key shape; :95-121 `mcpObject` parses JSON out of MCP text blocks (structured only, not human text) |
| core/src/stuck-work.ts | 119 | 119/0/0/0 | own 4 h reminder / 24 h cancel of waiting runs :152-157; status text :213-216 ("Reply to continue.") tells the user what to do; consumer packages/adapters/src/stuck-work.ts |
| core/src/thread-subscription.ts | 118 | 0/0/0/118 | own event-stream recovery (backoff :34-40, :115-116; idle 45 s :8; `catch {}` :109-111 without record); UI transport, no model-facing effect; reference (Supabase Realtime / EventSource reconnect) not fetched |
| core/src/recruiting-playbook.ts | 117 | 94/0/23/0 | checkpoints :329-407 (read-source required :348-356, every criterion needs a rule :400-406, inferred=flag-only :393-398); error texts :344,:354,:405 tell the model what to do (Dev std 7); fallback question :419 reaches model context via adapters/recruiting-context.ts:131; :423-440 LinkedIn identity (P7, keep) |
| contracts/src/recruiting-contacts.ts | 105 | 0/0/105/0 | no flag |
| core/src/ai-consent.ts | 98 | 0/0/0/98 | checkpoint before user actions (`threads/send`, `threads/answer`, ... :29-40) until AI data consent; client side only on mobile (apps/mobile/lib/api.ts, voice.ts); server enforces in apps/api/src/ai-consent.ts; not an outside send, privacy disclosure |
| contracts/src/recruiting-analytics.ts | 94 | 0/0/94/0 | P5 second counts: `observedShortlistedPeople/ContactedPeople/RepliedPeople` :33-36 and search-quality `shown/goodExample/notFit` :83-93 (recruiter-visible counts beside N) |
| core/src/recruiting.ts | 92 | 0/0/92/0 | no flag (artifact hash/selection verification) |
| core/src/message-visibility.ts | 87 | 0/0/0/87 | UI filter keyed on peer runs and background run ids :56-86 (hand-off display, Ref) |
| contracts/src/recruiting-sequences.ts | 85 | 0/0/85/0 | `next` :65 free-text model-facing field written by code (adapters/instantly-native-writes.ts:2128,:3121 -- both facts today); `clientNonce` :21,:39 idempotency (good) |
| core/src/group-mentions.ts | 81 | 81/0/0/0 | P9 regex on recruiter text :6-19, :44-50 (`@everyone`, names); :52-54 no mention wakes first member; :59-81 `inferHandoffTarget*` regex "hand this to @X": `inferHandoffTargetBotId` has no non-test caller (dead), `inferHandoffTargetName` only adapters/scripted-runtime.ts |
| contracts/src/recruiting-global-inbox.ts | 79 | 0/0/79/0 | no flag; `coverage.providerComplete: false` :69 is honest partial-read marking |
| contracts/src/model-backups.ts | 76 | 76/0/0/0 | UI helpers for the own fallback-model chain (X6): :13-52 build options, :54-76 reorder/compare; deleted with the chain |
| contracts/src/recruiting-inbox.ts | 75 | 0/0/75/0 | no flag |
| core/src/polls.ts | 73 | 0/0/0/73 | wake prompt :64-73 states facts ("Nobody wrote this message; you are continuing your own work.") |
| core/src/thread-tail.ts | 66 | 66/0/0/0 | client status derivation from run rows + progress message ids :19-65 (own status composition); no flag beyond that |
| core/src/csv.ts | 65 | 0/0/0/65 | caps 5000 rows / 2 MiB :1-2 but returns `truncated` :8,:20,:62 (recorded) |
| core/src/match-score.ts | 57 | 0/0/57/0 | P2-adjacent own normalisation: scale guessed from the data :35-44 (all plain <=10 => x10; all <=1 with a fraction => x100); `isMatchScoreKey` regex on field names :56; used by core/recruiting-candidates.ts:176,:242. Bug: a result whose 0-100 scores are all <=10 (e.g. 4, 7, 9) is shown as 40, 70, 90 |
| core/src/work-estimate.ts | 56 | 56/0/0/0 | own countdown by people count :286-303 (`MS_PER_PERSON` constants, step list); it is a second head count shown on screen (P5: `people`)  |
| contracts/src/recruiting-candidate-text.ts | 55 | 0/0/55/0 | no flag (fixed list of operational key names :2-41, not human text) |
| core/src/farewell.ts | 55 | 55/0/0/0 | P9 word list :2-37 decides end of call (voice, callers apps/web call-session-engine, apps/mobile call-session) |
| contracts/src/search.ts | 54 | 0/0/0/54 | result caps `hits.max(25)` :36, `items.max(16)` :52 reject rather than record when exceeded |
| contracts/src/recruiting-candidate-ranking.ts | 53 | 0/0/53/0 | P2 second grade vocabulary: `strong_match/worth_talking/partial/uncertain/unreviewed/unscored` :3-10 mapped from Strong/Promising/Partial/Uncertain :42-48; unknown grade silently becomes `uncertain` :48 |
| contracts/src/ids.ts | 52 | 12/0/0/40 | RunStatus :24-33 (8 states) and EffectStatus :36 are the own run/effect state vocabulary |
| core/src/send-retry.ts | 50 | 0/0/0/50 | client retry with same clientNonce, 6 delays ~61 s :4 (matches idempotent-retry practice); ends with the last error :45 |
| core/src/model-oauth.ts | 47 | 0/0/0/47 | 180 x 5 s polling :32-33 then "Sign-in timed out" :42 (recorded) |
| core/src/rate-window.ts | 47 | 0/0/20/27 | spend/egress guard :44-47 300 outside calls per run per minute, refusal text "Not run: ..." (honest); per-process window :1-4 (looser with several containers); :35 regex on RPC path name (code identifier, not human text) |
| contracts/src/recruiting-employment.ts | 45 | 0/0/45/0 | P4 check: `countingRule: complete_calendar_months` :36 is a fixed rule vocabulary, `minimumMonths` and definition come from the recruiter :35,:37 (ok) |
| core/src/messaging-prompts.ts | 44 | 0/30/0/14 | (b) :6-8, :15-18 instruction text in code (privacy + "finish silently") |
| core/src/memory-tidy.ts | 35 | 0/28/0/7 | (b) skill body :9-15 with fixed staleness windows (2 wk / 3 mo / 1 yr) and literal `NO_RESPONSE` sentinel :15 that code reads (adapters/silent-reply.ts); routine prompt :26-27 carries a `precondition:` text line parsed by adapters/routine-precondition.ts:22 |
| core/src/recruiting-reply-sorting.ts | 34 | 34/0/0/0 | P9 regex on candidate sender/subject :22-26 (EN+ZH) -> verdict :27-33; consumer packages/adapters/src/recruiting-checkin.ts:436-445 drops those replies before the model sees them ("only automatic replies" -> run skipped, log line only) |
| core/src/thread-history.ts | 33 | 0/0/0/33 | 60 s total / 15 s per page timeout :1-2 throws on expiry (UI) |
| core/src/barge-in.ts | 32 | 32/0/0/0 | P9 word set :6 (`stop`, `wait`, `no`...) decides interrupt; same callers |
| core/src/send-instruction.ts | 29 | 0/0/29/0 | send guard: recipients = every address in tool args except sender keys :10-28 (fails closed); email regex on tool args is structured data, fine |
| contracts/src/recruiting-reply.ts | 25 | 0/0/25/0 | no flag |
| contracts/src/recruiting-candidate-filters.ts | 21 | 0/0/21/0 | sort enum includes both `tier` and `ranking` :19 (overlap) |
| contracts/src/run-triggers.ts | 21 | 21/0/0/0 | P10 `recruiting_grade` :18 retired; 19 triggers = own routing vocabulary |
| core/src/messaging-commands.ts | 13 | 0/0/0/13 | P9: exact typed `YES`/`NO`/`LEAVE` :7-12 approves a channel invite or agent connection (apps/api/src/messaging-inbound.ts:102,:408-418); not an outside send, but a typed word decides an approval |
| core/src/short-question.ts | 10 | 10/0/0/0 | regex trims the agent's own question by dropping leading sentences :4-8 (P9); callers adapters executor.ts, session-tools.ts |
| contracts/src/recruiting-identifiers.ts | 7 | 0/0/7/0 | no flag |

## 3. Pure (d), nothing to flag (68 files, 4074 lines)

message-quote.ts 200, avatar-shape.ts 187, bot-avatar-colors.ts 179, board.ts 159, desktop.ts 151, list-pages.ts 151, bot-sections.ts 137, node/terminal-server.ts 129, voice-chat-groups.ts 125, featured-connectors.ts 109, node/screen-proxy.ts 106, echo.ts 103, http-response.ts 97, node/document-text.ts 97, index.ts 95, signup-policy.ts 95, avatar-motion.ts 94, teach-recording.ts 93, mcp.ts 83, runs.ts 82, composer-mention-picker.ts 80, list-pagination.ts 70, time-separators.ts 69, search.ts 67, message-replies.ts 59, response-bytes.ts 55, attachments.ts 51, model-probe.ts 50, bot-avatar.ts 48, hosted-staging.ts 47, auth.ts 46, message-time.ts 45, history.ts 44, node/novnc-html.ts 42, computer-commands.ts 41, bot-avatar-shapes.ts 41, node/screen-proxy-response.ts 41, thread-message-updates.ts 41, ai-consent.ts 40, message-reactions.ts 38, integration-settings.ts 36, markdown-text.ts 36, node/pdf-text.ts 34, canvas.ts 33, cloudflare-ai-gateway.ts 31, terminal.ts 31, node/html-text.ts 31, screen-lease.ts 30, cloud-agent.ts 28, sandbox-command.ts 27, thread-message-metadata.ts 26, call-nonce.ts 26, composer-slash.ts 26, artifact-sandbox.ts 24, node/load-root-env.ts 24, format-file-size.ts 19, text-direction.ts 16, async.ts 15, openai-compatible-ui.ts 13, conversation-limits.ts 12, remote-images.ts 12, attachment-references.ts 11, thread-scroll.ts 11, web-csp.ts 11, mcp.ts 10, reactions.ts 5, tool-activity.ts 5, local-settings.d.ts 4.

Notes on these: avatar-shape/-colors/-shapes/-motion, message-quote, bot-sections, time-separators, voice-chat-groups, composer-*, list-pages, list-pagination, csv, formatters are UI or pagination helpers; node/terminal-server (Python PTY, per-session Unix socket, 1 MiB frame cap :10,:82), node/screen-proxy (fails closed, 2 s authority check :32, recheck :81-101), screen-proxy-response (CSP sandbox :4), pdf-text (10 s timeout, kill :16), document-text (32 MiB inflate cap :16, :64) are bounded and raise on limit, none silent; hosted-staging/load-root-env/web-csp/artifact-sandbox/sandbox-command are config guards (sandbox timeout 5 min default, 60 min max :1-2, set per call).

## 4. New vs first reader (13-db-core-line-by-line.md)

First reader scanned these files ("Files 2-120 LOC marked (d) were scanned, not read"). Everything below is either a new row, a corrected class, or detail on a row it already had.

New rows:
1. P9 consumer effect, reply sorting: recruiting-reply-sorting.ts:22-33 is used by adapters/recruiting-checkin.ts:436-445 to remove replies from what the model is shown; if all fresh replies match, the check-in run is skipped (`skipped("only automatic replies")`) and only a log line is written. Scenario: a candidate's out-of-office that says "back Monday, call my mobile" never reaches the agent or the recruiter. First reader only said "REPLACE: provider flags or model".
2. P9 approval by typed word: messaging-commands.ts:7-12 + apps/api/src/messaging-inbound.ts:102,:408-418, exact `YES`/`NO`/`LEAVE` approves the newest pending channel invite or agent connection (not an outside send). First reader listed messaging-commands only as (d).
3. P2 second grade words: recruiting-candidate-ranking.ts:3-10, :42-48. Groups `strong_match/worth_talking/partial/uncertain/unreviewed/unscored` run beside Strong/Promising/Partial/Uncertain; unknown grade falls to `uncertain` without record. Also a second filter/sort axis (`rankingGroup`, `sort` has `tier` and `ranking`, recruiting-candidate-filters.ts:18-19).
4. P5 second counts in recruiter-visible results: recruiting-account.ts:123-124 (`savedPeople`, `shortlisted`), recruiting-analytics.ts:33-36 and :83-93 (observed*/shown/goodExample/notFit), work-estimate.ts:279 (`people`). First reader flagged only db/recruiting-search-quality.ts:259-266 -> adapters bot-messages found count.
5. P10 dead code with proof: run-state.ts `isConversationalRun`, `NON_CONVERSATIONAL_RUN_TRIGGERS` (:11-27,:111-114) have no caller outside run-state.test.ts; group-mentions.ts `inferHandoffTargetBotId` (:66-81) has no non-test caller and `inferHandoffTargetName` is used only by the scripted test runtime; `recruiting_grade` still in run-state.ts:24,37,55,101 and run-triggers.ts:18 (first reader had it only for contracts); approval-effect-key.ts:79-88 `legacyScoped...` ("pre-fix rows") still called by executor.ts.
6. Bug, match-score.ts:35-44 with core/recruiting-candidates.ts:175-176: scale is guessed per saved result from the plain numbers. A result whose scores are on 0-100 but all <=10 is displayed x10; a result that mixes strings like "8/10" with plain numbers uses the plain ones only. First reader: "left in" under (c).
7. Code-written model-facing steering: bot-messages.ts:125-126,:130-131 ("Never decline...", "check this roster", "Never bounce work between members") lives in core code, not an instruction file; recruiting-playbook.ts:344,:354,:405 error texts ("Reuse the full unchanged reference...", "Add its rule...") and :419 fallback question reach the model; contracts `.describe` steering at recruiting-scheduling.ts:94,100-103,111,119. First reader covered C3/C8 as rows but not the contract describes or bot-messages.ts:125-131.
8. Text-literal coupling: user-error.ts:8-18 maps four English strings to recovery actions; two of them are separate literals in adapters/pi-oauth.ts:845 and session-models.ts:38. Changing copy silently changes behaviour. Not human text, but still code reading words.
9. Class corrections: secrets-guard.ts (149) is (d) env hygiene, first reader had (c); thread-tail.ts (66) is own status composition, first reader (d); model-backups.ts contracts (76) are own UI for the fallback chain, first reader (d); bot-messages.ts split own 110 / (b) 73; ai-consent.ts (98) is a client checkpoint before user actions (privacy disclosure; server enforces in apps/api/src/ai-consent.ts), first reader (d) with no note.
10. Honest-record check (P11): no silent cap found in this set. Caps that exist all report: csv.ts `truncated`, rate-window.ts "Not run: ...", run-state.ts budget reply, backfill `skipped[]`. Caps that reject without a record: contracts/search.ts:36,:52 (`max(25)`, `max(16)`), thread-history.ts timeouts (UI throws).

Rows first reader had that I confirm line by line: run-state.ts 1-114 own and 115-148 spend (verified, also the 5 USD/120 min values), stuck-work.ts, work-estimate.ts, recruiting-playbook.ts C3, group-mentions.ts G1, recruiting-reply-sorting G3, farewell/barge-in G4, short-question D10, send-retry (idempotent, correct), echo.ts (signal processing, no decision on meaning).

## 5. Not verified

None for the code in the 117 files. Three items depend on something outside them, all read-only:
- thread-subscription.ts reconnect behaviour vs Supabase Realtime / EventSource defaults: web docs not fetched, so no DIVERGENCE claimed (UI transport only).
- Whether `recruiting_grade` rows still exist: needs staging read `SELECT count(*) FROM "Run" WHERE trigger = 'recruiting_grade'` (table name per prisma schema not opened; the enum use is proven by grep).
- Whether the messaging YES/NO path is live on any deployment: needs staging read of `MessagingChannelMember` rows with status `invited`/`approved` or `AgentConnection` pending; code path itself is proven.
