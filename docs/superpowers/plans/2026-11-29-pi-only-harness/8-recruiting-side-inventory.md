# Recruiting-side code: item-by-item inventory (is it really needed?)

Code read: rakazo 853a66a (stage), headhunter-agent fcc3f80. Read only; nothing run or changed. Rule applied (user decision 11-29): we own only recruiting domain logic (roles, candidates, search, outreach, email conversations, scheduling) as tools, skills and their data, plus four guardrails (send confirmation, spend limits, data isolation, no supplier names). Everything else is Pi / Workloop / Agent Skills as it is.

References: Pi 0.87.1 `pi-agent-core/dist/agent-loop.js:466-534` (tool `prepareArguments`, schema validation, errors returned as the tool result), Pi lane steer/followUp (as read in 0-own-harness-inventory sec.1, `session-host.ts:410-439`), Workloop PRD `docs/handoff/2026-10-23/workloop-prd-zh.md` (M12 automation :44, :52, :98; cron probe -> follow_up :565-567; parked run 2.11), Anthropic memory tool (client-side handler, per 1-context-memory-skills), Agent Skills spec (SKILL.md). Sibling files used and not repeated: 0-own-harness-inventory (O-numbers), 1-context-memory-skills, 5-search-scheduling, 6-email-evals (D-numbers), 7-info-checks-cards, handoff-session-behaviour, duplicate-mechanisms.

Evidence: **R** = body read this session; **H** = header comments, exports and structure read, body skimmed (verdict INFERRED where marked); **G** = callers checked by grep only. DEAD rows are all proved by grep (non-test callers = 0). Area 6 rows are NEEDED only if the old CRM link is kept: whether `FIRST_PARTY_MCP_URL` is set on staging or production is **NOT VERIFIED** (secrets not readable here); without it the CRM tools are not installed (recruiting-bootstrap.ts:86-109) and autosync reads no CRM (apps/api/src/recruiting-crm-autosync.ts:154-156).

## Totals (rakazo non-test LOC)

| Area | NEEDED | REPLACE | REPLACE (adopted, keep) | DUPLICATE | MOVE TO SKILL | DEAD | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 Reading email | 6,347 | 465 |  | 1,457 | 95 |  | 8,364 |
| 2 Attribution to a role | 1,194 | 519 |  |  | 198 |  | 1,911 |
| 3 Role background/context | 4,470 | 1,958 |  |  | 134 | 15 | 6,577 |
| 4 Memory and taught skills | 34 | 1,377 | 600 | 189 |  | 24 | 2,224 |
| 5 Other recruiting tools | 19,844 | 1,098 |  |  | 60 | 222 | 21,224 |
| 6 Legacy CRM + headhunter-agent | 4,262 |  |  |  |  |  | 4,262 |
| **All** | **36,151** | **5,417** | **600** | **1,646** | **487** | **261** | **44,562** |

Removable or movable out of our code (REPLACE + DUPLICATE + MOVE TO SKILL + DEAD): **7,811** of 44,562 lines. Area 6 (legacy CRM, 4,262 lines in rakazo) is a maintainer decision: keep the old-CRM link, or drop it and the whole area goes.

headhunter-agent: `headhunter-agent supabase/functions/mcp/**` 1,619 lines NEEDED; `headhunter-agent apps/** packages/** (non-test)` 13,033 lines DEAD.

Not counted: executor.ts branches for these tools (recruiting_reply :3570-3640, :3850-4060, :4166-4180, :5383-5392; role-save retry :7360-7374) - they are in 0-own-harness-inventory O40-O42; semantic-memory clients (1,660 lines, see area 4).

## Biggest removable items

- 742 lines, REPLACE: `adapters/src/schedule-tools.ts:30-771`. routines (schedule_create/list/update/cancel): generic harness, not recruiting.
- 644 lines, REPLACE: `adapters/src/teaching-session.ts:1-644`. desktop teaching recorder that turns a demonstration into a skill.
- 594 lines, DUPLICATE: `adapters/src/recruiting-reply.ts:1-594`. recruiting_reply preflight.
- 567 lines, REPLACE: `apps/api/src/taught-skills.ts:1-567`. the API service for the same recorder.
- 530 lines, REPLACE: `db/src/recruiting.ts:3592-4121`. approvalAnswerProof, requireRoleDelegation, requireReportedDelegation, requireResearchHandoff, savedResearchAction, requireResearchAdoption, createResearchArtifact: proofs that a save came through a hand-off chain from a human message.
- 379 lines, DUPLICATE: `db/src/recruiting.ts:7189-7567`. nativeReplyContext/replyContext/resolveRecruitingReply: the db half of recruiting_reply (callers only in executor's replySelection branch, executor.ts:3570-3640).
- 365 lines, REPLACE: `adapters/src/role-start.ts:1-365`. new_role hand-off: opens a role group, copies the recruiter's message (callers delegate-work.ts, child-jobs.ts).
- 300 lines, REPLACE: `db/src/recruiting.ts:3161-3460`. fillRecruitingRoleArgs: server fills roleId/expectedRoleRevision/sourceRefs.
- 273 lines, REPLACE: `adapters/src/recruiting-tools.ts:42-314`. repairSourceRef/currentMessageSourceRef/runMessageCitation/repairSourceRefs/normalizeRecruitingRoleArgs: rewrites the model's role-save arguments (citations, readAt, JSON-string criteria) before validation.
- 240 lines, REPLACE: `adapters/src/recruiting-context.ts:1-240`. loadRecruitingRunContext: per-operation role snapshot + memory, saved as an artifact and an adoption record; nothing places it in the session (1-context-memory-skills rows 5, 10).
- 223 lines, DUPLICATE: `db/src/recruiting.ts:7644-7866`. RecruitingReplyNative/admitRecruitingReply/claimRecruitingReply: used only when replySelection is set (executor.ts:4166-4180, :5383-5392).
- 206 lines, REPLACE: `adapters/src/recruiting-agent-run-wait.ts:1-206`. re-arms a wake every minute to collect an Exa run.
- 202 lines, REPLACE: `db/src/recruiting.ts:2959-3160`. validateReadSources: read-receipt proof for each citation.
- 189 lines, DUPLICATE: `adapters/src/memory-provider-factory.ts:1-189`. semantic memory providers (Supermemory/Serenity) behind recall_memory, a second memory path; builtin-tools.ts:956-957 says it only reads facts saved before the memory tool and nothing new is saved.

Grouped by cause:
- **Second reply path for CRM people** (recruiting_reply): recruiting-reply.ts 594 + db recruiting.ts 7189-7567 and 7644-7866 (602) = 1,196, plus its executor branches. reply_to_email is the path the skills use.
- **Role-save provenance and argument repair** (citations proven by read receipts and hand-off chains, args rewritten and silently retried): recruiting-tools.ts 42-314, 1145-1172; db recruiting.ts 1796-1959, 2959-4121 minus 3461-3591; recruiting-playbook.ts 6-86 = about 1,600. Pi already stores every message and tool call; slips go back to the model as a tool error.
- **Run-start role snapshot and memory text**: recruiting-context.ts, recordRecruitingContextAdoption, getRecruitingRoleSnapshot, memory-context.ts = about 550.
- **Mail check-in delivery** (sweep, busy re-offer, own wake, call scanning): about 415 in recruiting-checkin*.ts (REPLACE plus the two MOVE TO SKILL rows). The mail reads themselves stay.
- **Inbox has four writers** to `recruiting_inbox_messages` (check-in, per-read job, periodic re-index, import backfill): the last two (261) duplicate the per-read job.
- **Teaching recorder** (teaching-session.ts + taught-skills.ts, 1,211): not reachable by recruiting agents (computer tools disabled), skills are SKILL.md files.

## Area 1 Reading email

| Location | LOC | Verdict | What it is / where it belongs (tool, skill, or harness mechanism) | Evidence |
|---|---:|---|---|---|
| `adapters/src/recruiting-checkin.ts:1-120` | 120 | REPLACE | 5-min sweep that offers roles to a job. Workloop M12 automation (event/cron trigger -> one follow_up, PRD :52, :565-567) fed by Instantly webhooks / Gmail users.watch (6-email-evals class C). Also O74. | R |
| `adapters/src/recruiting-checkin.ts:121-153` | 33 | MOVE TO SKILL | recruitingCheckinPrompt: wake text says 'you are writing first', 'treat them as information' (:139-143). Keep the facts (who, when, subject, id); the how-to goes in skill 'Answer candidate replies' (Dev std 7; 6-email D13). | R |
| `adapters/src/recruiting-checkin.ts:154-213` | 60 | REPLACE | conversationBots/checkinBots: code picks which bot reads and which speaks. The automation targets the role's session; the agent reads with its own assigned tools (Workloop automation_fire.go, PRD :567). | R |
| `adapters/src/recruiting-checkin.ts:214-265` | 52 | NEEDED | mailboxRepliesSince: received mail of a role since a time. Inbound-mail read (tool: Instantly list_emails / recruiting_candidates replies). | R |
| `adapters/src/recruiting-checkin.ts:266-345` | 80 | REPLACE | busy check, re-offer every 30 s (:319-329), CRM-target pick. Pi lane.steer/followUp delivers into a running lane (agent.js steering/followUp queues; 0-inventory sec.1 shows the lane already has them). | R |
| `adapters/src/recruiting-checkin.ts:346-429` | 84 | NEEDED | the actual reads (CRM / one-off campaigns / role mailbox / Gmail) and storing rows for the Inbox. Keep as the webhook-miss backstop read. | R |
| `adapters/src/recruiting-checkin.ts:430-457` | 28 | MOVE TO SKILL | sets automatic replies aside with automaticReplyVerdict (regex on subject); the model reads the mail and decides (P9). Use provider event type / RFC 3834 header as a structured field instead (6-email D7). | R |
| `adapters/src/recruiting-checkin.ts:458-495` | 38 | REPLACE | own wake transaction + thread lock + nonce. Pi followUp on the lane with Workloop idempotency key (wakeKey). | R |
| `core/src/recruiting-reply-sorting.ts:1-34` | 34 | MOVE TO SKILL | BOUNCE_SENDER/BOUNCE_SUBJECT/AUTO_SUBJECT regex word lists on human subjects ('out of office','自动回复') decide whether the agent is woken. P9 forbids; only caller recruiting-checkin.ts:436-437 (grep). | R |
| `adapters/src/recruiting-checkin-mail.ts:1-206` | 206 | NEEDED | readTool + one-off campaign reads (directCampaigns/directRepliesSince) + saved-call parsing. Inbound-mail read for mail sent outside a role. | R |
| `adapters/src/recruiting-checkin-mail.ts:243-298` | 56 | REPLACE | conversationCalls/seenEmailIds: scans the last 200 saved tool calls to learn which emails the agent already read. The Pi session holds every tool call and result (StorageBackedSession, session-driver.ts:181); dedupe by the wake key. | R (INFERRED that Pi session can answer it) |
| `adapters/src/recruiting-checkin-mail.ts:362-466` | 105 | NEEDED | gmailRepliesSince: Gmail thread read. Fix caps GMAIL_THREADS=20 / SAVED_CALLS=200 (:30-31, silent, P11) and sender filter :409-411 (6-email D6, D8). | R |
| `adapters/src/recruiting-reply.ts:1-594` | 594 | DUPLICATE | recruiting_reply preflight. Second reply path beside reply_to_email (instantly-native-writes.ts:1717-1886, which the skill uses: recruiting-defaults.ts:479). Its input requires crmImportEffectId (contracts/src/recruiting-reply.ts:10), so it works only for CRM-imported people; no skill or prompt names recruiting_reply (grep: only tool lists :199, :255). Also a stage word list ('hold','pass','not a fit'... :229-238) on CRM pipeline text (P9). | R |
| `db/src/recruiting.ts:7189-7567` | 379 | DUPLICATE | nativeReplyContext/replyContext/resolveRecruitingReply: the db half of recruiting_reply (callers only in executor's replySelection branch, executor.ts:3570-3640). | R |
| `db/src/recruiting.ts:7644-7866` | 223 | DUPLICATE | RecruitingReplyNative/admitRecruitingReply/claimRecruitingReply: used only when replySelection is set (executor.ts:4166-4180, :5383-5392). | R |
| `adapters/src/instantly-reply.ts:1-207` | 207 | NEEDED | Instantly email/reply schemas and anchor matching, used by the native reply path, reads and attachments. | R |
| `adapters/src/mail-reply.ts:18-128` | 111 | REPLACE | readMailReplyOutcomeReport: a child's card + receipt read back for the hand-off (caller child-jobs.ts). Hand-off final answer carries the result (handoff-session-behaviour doc; out of scope here). | H |
| `adapters/src/mail-reply.ts:1-17` | 17 | NEEDED | imports/helpers. | R |
| `adapters/src/mail-reply.ts:129-326` | 198 | NEEDED | Guardrail: send confirmation. The reply card's content (from/to/subject 'Re:'/body/thread) for Instantly and Gmail. | R |
| `db/src/mail-replies.ts:1-529` | 529 | NEEDED | Guardrail: send confirmation. Reply/campaign card state, one-time edit of the approved request, per-email lock against two cards for one email. | H |
| `adapters/src/recruiting-live-correspondence.ts:1-722` | 722 | NEEDED | Live read of a role's mail and calendar into Inbox/Interview rows (email conversations, scheduling). Has its own calendar cache (:45-63). | H |
| `adapters/src/recruiting-reads.ts:165-525` | 361 | NEEDED | correspondence provider/call/allows helpers + nativeRecruitingCorrespondence: which assigned source can be read for a view. | H |
| `adapters/src/recruiting-reads.ts:1100-1115` | 16 | NEEDED | phaseTimer (latency timing for account view). | H |
| `adapters/src/recruiting-reads.ts:1116-2701` | 1,586 | NEEDED | getRecruitingCorrespondence: Inbox/Interview/Contacts view rebuilt from (a) replay of saved tool receipts (:1599-2701), (b) live reads, (c) CRM reads. Recruiting data, but 1,586 lines in one function; the receipt replay is the reason the Inbox needs 4 writers (below). Simplify to one store written at read/send time. | H (comments + structure read, body skimmed) |
| `adapters/src/recruiting-reads.ts:4524-4644` | 121 | DUPLICATE | indexSavedRecruitingInbox: periodic full-pass re-index of stored mail for every owner (recruiting-crm-autosync.ts:169-180 runs it for all roles, not only CRM). Same rows the per-read projection job writes (recruiting-reads.ts:4654-4670 enqueues one per mail read). | R (callers); overlap INFERRED |
| `adapters/src/recruiting-reads.ts:4645-4950` | 306 | NEEDED | isRecruitingInboxRead/deferRecruitingInboxReceipt/projectRecruitingInboxJob: the one per-read writer of Inbox rows. Keep this as the single writer. | H |
| `db/src/recruiting-global-inbox.ts:1-145` | 145 | NEEDED | put/projectRecruitingInboxMessages: the Inbox row store (role or conversation owned). | R |
| `db/src/recruiting-global-inbox.ts:146-285` | 140 | DUPLICATE | backfill + indexRecruitingInboxBatch: third and fourth writer of the same table (from import receipts / CRM autosync). | H; overlap INFERRED |
| `db/src/recruiting-global-inbox.ts:286-672` | 387 | NEEDED | account Inbox read, search, summary. | H |
| `db/src/recruiting-inbox.ts:1-90` | 90 | NEEDED | Inbox unread/read cursors and overview snapshot (UI). | R |
| `adapters/src/recruiting-global-inbox.ts:1-197` | 197 | NEEDED | account Inbox API; refreshSendingRoles re-reads sending roles on open because sent mail is stored only when read (:133-139) - a symptom of the receipt-projection design. | R |
| `adapters/src/email-attachments.ts:1-262` | 262 | NEEDED | inbound attachments saved as files (artifact_read). | H |
| `adapters/src/mcp-connector.ts:325-434` | 110 | NEEDED | local Instantly read tools (get_thread_history, search_contact_emails, list_mailbox_emails) over REST. Their descriptions open 'Local native REST integration ... not a remote MCP tool' (implementation talk the model does not need). | R |
| `adapters/src/mcp-connector.ts:488-586` | 99 | NEEDED | Gmail send_message tool and schema (one recipient per send = P17). | R |
| `adapters/src/mcp-connector.ts:1820-2123` | 304 | NEEDED | writeInstantly + sendGmail (send/receive). Fix outcome on post-send errors and Gmail threading (6-email D1-D4). | H |
| `adapters/src/mcp-connector.ts:2464-2827` | 364 | NEEDED | readInstantlyEmails, scoped to this user's campaigns in the shared account (data isolation). Contains the unresolvedContactEmailError gate (:2476), see area 2. | H |

## Area 2 Attribution to a role

| Location | LOC | Verdict | What it is / where it belongs (tool, skill, or harness mechanism) | Evidence |
|---|---:|---|---|---|
| `adapters/src/recruiting-checkin-mail.ts:207-242` | 36 | NEEDED | recentGmailSenders: which conversation sent from the recruiter's Gmail (from the send record). | R |
| `adapters/src/recruiting-checkin-mail.ts:299-361` | 63 | NEEDED | recipientNames/gmailSends: names and Gmail thread ids of what a conversation sent. | R |
| `db/src/mail-replies.ts:530-692` | 163 | NEEDED | SQL over send receipts: otherCampaignsThatEmailed, confirmedSendRecipients, roleRepliesCampaignMailbox (a reply filed under another campaign is the role's when the role emailed every sender), earlierConfirmedSends (duplicate first email = send guardrail). Role association is stored as JSON inside external_effects rows, not as a column. | R |
| `adapters/src/mcp-connector.ts:2273-2463` | 191 | NEEDED | instantlyCampaignScope/roleCampaignScope/assertInstantlyScope (data isolation on the shared Instantly account) + roleCandidateReply (attribute a reply filed under a newer campaign). | R |
| `adapters/src/instantly-native-writes.ts:749-838` | 90 | NEEDED | role<->campaign binding keys, activeRoleId, default/last mailbox. | H |
| `adapters/src/instantly-native-writes.ts:1206-1248` | 43 | NEEDED | readRoleCampaignBinding/roleCampaignIds. | H |
| `adapters/src/instantly-native-writes.ts:1249-1384` | 136 | NEEDED | bindImportedCampaigns: binds campaigns from a legacy history import (kind recruiting_history_import) to roles; caller router.ts. Needed only while the legacy import is kept (see area 6). | R |
| `adapters/src/instantly-native-writes.ts:2383-2418` | 36 | NEEDED | recordBinding, hasLeads. | H |
| `adapters/src/instantly-native-writes.ts:2419-2460` | 42 | MOVE TO SKILL | sameTitleCampaigns: finds a role's campaign by matching the campaign NAME to the role title (:2440-2453). Code reading words (P9). A role's campaign is its binding record; an unbound campaign is the model's call to the recruiter. | R |
| `adapters/src/instantly-native-writes.ts:2461-2480` | 20 | NEEDED | bindCreatedCampaign: a campaign created in a role conversation becomes the role's. | R |
| `adapters/src/campaign-own-emails.ts:1-50` | 50 | NEEDED | shows each recipient's real first email instead of a variable-only step (fact in a tool result). | R |
| `adapters/src/global-role-writes.ts:1-62` | 62 | MOVE TO SKILL | otherRoleWriteRefusal: code refuses a campaign write for another role (added after sim 11-20). Not one of the four guardrails (P8); the rule 'change only this role's emails' belongs in the instructions. Check 7-info-checks file before editing. | R |
| `adapters/src/global-role-writes.ts:63-152` | 90 | REPLACE | delegatedRequestMessage/newestRecruiterWords/newestRecruiterMessage: hand-off text. Hand-off layer (handoff-session-behaviour doc). | H |
| `adapters/src/role-start.ts:1-365` | 365 | REPLACE | new_role hand-off: opens a role group, copies the recruiter's message (callers delegate-work.ts, child-jobs.ts). Hand-off layer, out of scope here. | H |
| `db/src/recruiting-referents.ts:1-37` | 37 | REPLACE | roleReferents for delegate-work (hand-off). | H |
| `adapters/src/thread-role-link.ts:1-27` | 27 | REPLACE | patch: re-reads the thread's role because the run read it once at start (comment :1-8). With tools reading current state per call (Pi tool execute), the patch has no job (Dev std 7 'no patches'). | R |
| `adapters/src/role-links.ts:1-23` | 23 | NEEDED | role card blocks for the main chat. | R |
| `adapters/src/open-recruiting-roles.ts:1-13` | 13 | NEEDED | open-role filter. | R |
| `adapters/src/role-contact-batch.ts:1-61` | 61 | NEEDED | next 50 people of a role for find_emails next_from_role. | H |
| `adapters/src/recruiting-tools.ts:654-736` | 83 | NEEDED | matchRecruitingContacts/personNameMatches: resolve a named person to the role's records (recruiting_candidates resolve). | R |
| `adapters/src/recruiting-tools.ts:737-754` | 18 | MOVE TO SKILL | rememberResolvedContactEmails/unresolvedContactEmailError: an in-process per-run map that blocks a mail READ unless the address was resolved earlier in this run (mcp-connector.ts:2476). A checkpoint on a read; 'never guess an address' is an instruction. | R |
| `adapters/src/recruiting-tools.ts:755-869` | 115 | NEEDED | roleCampaignLeadEmails/resolveRecruitingContact. | R |
| `adapters/src/recruiting-tools.ts:1074-1144` | 71 | NEEDED | resolveRecruitingContactAcrossRoles. | H |
| `db/src/recruiting.ts:7568-7643` | 76 | MOVE TO SKILL | resolveRecruitingCampaignLead feeds the gate 'This address is not a candidate or lead of this role' on reply_to_email (executor.ts:3850-3922). The send card is the guardrail; 'reply only to this role's people' is policy. | R |

## Area 3 Role background/context

| Location | LOC | Verdict | What it is / where it belongs (tool, skill, or harness mechanism) | Evidence |
|---|---:|---|---|---|
| `adapters/src/recruiting-context.ts:1-240` | 240 | REPLACE | loadRecruitingRunContext: per-operation role snapshot + memory, saved as an artifact and an adoption record; nothing places it in the session (1-context-memory-skills rows 5, 10). Pi before_run (agent-harness.d.ts:486) or just the recruiting_role read result. | R |
| `adapters/src/recruiting-context.ts:241-316` | 76 | MOVE TO SKILL | searchQualityText ('latest round has more people turned down than praised') + verdictPatternText (company/title/school/major counts, PATTERN_MIN_PEOPLE=2). Code-made analysis that steers the next search; the 'Find more people' skill already says to look at what liked and turned-down people share, from the people read (P1, P2, Dev std 7). | R |
| `adapters/src/recruiting-context.ts:317-325` | 9 | REPLACE | fingerprint/sha for the snapshot. | R |
| `db/src/recruiting.ts:1179-1194` | 16 | REPLACE | getRecruitingRoleSnapshot (only caller recruiting-context.ts). | G |
| `db/src/recruiting.ts:2844-2958` | 115 | REPLACE | recordRecruitingContextAdoption (only caller recruiting-context.ts). | G |
| `db/src/recruiting-search-quality.ts:58-115` | 58 | MOVE TO SKILL | readRecruitingVerdictPatterns (only caller recruiting-context.ts). | G |
| `db/src/recruiting-search-quality.ts:1-57` | 57 | NEEDED | readRecruitingSearchQuality (also the feedback screen, router.ts / CandidateFeedback.tsx). | G |
| `db/src/recruiting-search-quality.ts:116-349` | 234 | NEEDED | what the recruiter already saw, verdicts, people found since, Results marks (P5, P7). | H |
| `adapters/src/recruiting-tools.ts:1-41` | 41 | NEEDED | imports. | R |
| `adapters/src/recruiting-tools.ts:42-314` | 273 | REPLACE | repairSourceRef/currentMessageSourceRef/runMessageCitation/repairSourceRefs/normalizeRecruitingRoleArgs: rewrites the model's role-save arguments (citations, readAt, JSON-string criteria) before validation. Pi tool prepareArguments + validation error returned as the tool result (pi-agent-core agent-loop.js:466-478, :490, :528-534). | R |
| `adapters/src/recruiting-tools.ts:315-355` | 41 | NEEDED | executeRecruitingRoleTool (recruiting_role). | R |
| `adapters/src/recruiting-tools.ts:1145-1172` | 28 | REPLACE | repairedRoleSave: server silently retries a refused save with citations stripped (executor.ts:7360-7374). Same as above: the error goes back to the model. | R |
| `db/src/recruiting.ts:1796-1959` | 164 | REPLACE | requireCurrentHumanSource...: every role save must cite a human message proven by records. Provenance = the Pi session log (every message and tool call stored). Not one of the four guardrails. | H (INFERRED from names/comments) |
| `db/src/recruiting.ts:2959-3160` | 202 | REPLACE | validateReadSources: read-receipt proof for each citation. | H (INFERRED) |
| `db/src/recruiting.ts:3161-3460` | 300 | REPLACE | fillRecruitingRoleArgs: server fills roleId/expectedRoleRevision/sourceRefs. Pi prepareArguments (agent-loop.js:466-478). | H (INFERRED) |
| `db/src/recruiting.ts:3592-4121` | 530 | REPLACE | approvalAnswerProof, requireRoleDelegation, requireReportedDelegation, requireResearchHandoff, savedResearchAction, requireResearchAdoption, createResearchArtifact: proofs that a save came through a hand-off chain from a human message. Hand-off + provenance machinery. | R (first two) / H (rest) |
| `core/src/recruiting-playbook.ts:6-86` | 81 | REPLACE | validateRecruitingBrief: citation-id consistency and 'read' state of every source (same provenance layer). | R |
| `db/src/recruiting.ts:1-745` | 745 | NEEDED | types, errors, role materials (JD files), create/open/bind role, workspace role id. | H (INFERRED) |
| `db/src/recruiting.ts:1195-1795` | 601 | NEEDED | getRecruitingWorkspace, revise role, editRecruitingCriteria, archive, merge update (recruiting_role). | H |
| `db/src/recruiting.ts:2608-2843` | 236 | NEEDED | executeRecruitingRoleMutation (recruiting_role write). | H |
| `adapters/src/recruiting-reads.ts:1-164` | 164 | NEEDED | imports, authenticated(), notifyRecruitingChange. | H |
| `adapters/src/recruiting-reads.ts:526-1099` | 574 | NEEDED | getRecruitingRoleCampaign (Sequence tab, recruiting_candidates sequences) + recruitingReplyOutcomes. | H |
| `adapters/src/recruiting-reads.ts:2702-2945` | 244 | NEEDED | thin authenticated wrappers over db functions for router and tools. | R |
| `adapters/src/recruiting-reads.ts:4101-4523` | 423 | NEEDED | linkedinIdentity, mergeRoleCandidates, getRecruitingRoleCandidates, reminders/notes/round/activity wrappers. CRM merge part is conditional (area 6). | H |
| `adapters/src/recruiting-account.ts:1-561` | 561 | NEEDED | account-wide view: role statuses, interviews, replies, sequences, contacts (main chat reads via recruiting_candidates, Dashboard). | H |
| `core/src/recruiting-defaults.ts:79-83` | 5 | DEAD | creditEstimateNote: no caller outside its test (grep). | G |
| `core/src/recruiting-defaults.ts:1-78` | 78 | NEEDED | disabled tools, base tool list, base skills, agent scope type (Claude Code subagent tools:). | R |
| `core/src/recruiting-defaults.ts:84-554` | 471 | NEEDED | instruction files and skill bodies (RECRUITER_LANGUAGE, RECRUITING_RESPONSIBILITIES, 4 bots, 10 skills, account-wide instructions). This IS the instruction/skill layer; fix format (spec names, SKILL.md) and two contradictions: :493 'replies are in the role's mailbox ... not Gmail' vs Route 2 (6-email D14); :461 and builtin-tools.ts:1239 cite a 'working state' that no code produces (grep: no producer) = remnant text (P10). | R |
| `core/src/recruiting-candidates.ts:37-46` | 10 | DEAD | RECRUITING_CANDIDATE_OUTPUT_INSTRUCTIONS: referenced only by its test (grep). | G |

## Area 4 Memory and taught skills

| Location | LOC | Verdict | What it is / where it belongs (tool, skill, or harness mechanism) | Evidence |
|---|---:|---|---|---|
| `adapters/src/memory-tools.ts:1-415` | 415 | REPLACE (adopted, keep) | Already the Anthropic memory tool's client-side handler (view/create/str_replace/insert/delete/rename, :30-38, one tool). Keep as is; fix the description's false 'loaded into every run' (:49; 1-context row 1). Note: 0-own-harness-inventory O59 calls this 'six memory write tools' - not true at 853a66a. | R (adopted, keep) |
| `memory/src/index.ts:1-185` | 185 | REPLACE (adopted, keep) | MarkdownMemoryStore: storage behind the memory tool, scoped by user/space/bot/group (data isolation). Keep. | R (adopted, keep) |
| `db/src/recruiting.ts:2574-2607` | 34 | NEEDED | authorizeRunMemoryCommit: memory write must match the run's own thread/bot/group (data isolation guardrail). | R |
| `adapters/src/memory-context.ts:1-166` | 166 | REPLACE | loadAgentMemoryContext: per-operation memory text that only reaches the model inside the role tool result. Memory tool 'view first' / Claude Code MEMORY.md at session start via Pi before_run (1-context class A; O58). | R |
| `adapters/src/memory-context.ts:167-190` | 24 | DEAD | lastingPreferenceNote + its judge question: only memory-context.test.ts calls it (grep). | G |
| `adapters/src/memory-provider-factory.ts:1-189` | 189 | DUPLICATE | semantic memory providers (Supermemory/Serenity) behind recall_memory, a second memory path; builtin-tools.ts:956-957 says it only reads facts saved before the memory tool and nothing new is saved. P10 leftover. The clients (serenity-*/supermemory-*, 1,660 lines) are not counted here. | R |
| `adapters/src/teaching-session.ts:1-644` | 644 | REPLACE | desktop teaching recorder that turns a demonstration into a skill. Generic computer feature; recruiting agents have computer tools disabled (recruiting-defaults.ts:5-15). Skills are SKILL.md files written with write_file / 'Write or improve a skill' (Agent Skills spec). O91. | H |
| `apps/api/src/taught-skills.ts:1-567` | 567 | REPLACE | the API service for the same recorder. | G |

## Area 5 Other recruiting tools

| Location | LOC | Verdict | What it is / where it belongs (tool, skill, or harness mechanism) | Evidence |
|---|---:|---|---|---|
| `adapters/src/recruiting-candidates-tool.ts:56-70` | 15 | MOVE TO SKILL | ROLE_STATUS_NOTE / ONE_OFF_REPLIES_NOTE: tool result tells the model which tool to use next ('search_contact_emails on that person's address finds it'). Dev std 7. | R |
| `adapters/src/recruiting-candidates-tool.ts:1-55` | 55 | NEEDED | imports. | R |
| `adapters/src/recruiting-candidates-tool.ts:71-787` | 717 | NEEDED | recruiting_candidates: resolve, activity, contacts, roles/interviews/shortlist/replies/sequences, list, round; peopleToShow drops turned-down/shown people (P7). | H |
| `adapters/src/recruiting-tools.ts:356-653` | 298 | NEEDED | CSV import, saveRecruitingPeopleSearch (search results to Results, grade kept, P2). | H |
| `adapters/src/recruiting-profiles.ts:1206-1269` | 64 | DEAD | keepSearchHistory: only recruiting-profiles.test.ts calls it (grep). | G |
| `adapters/src/recruiting-profiles.ts:1-1205` | 1,205 | NEEDED | profile parsing from search/lookup results and recruiting_profiles tool, profile projection. | H |
| `adapters/src/recruiting-profiles.ts:1270-1433` | 164 | NEEDED | fillRecruitingRoleProfiles (router). | G |
| `adapters/src/recruiting-research.ts:1-931` | 931 | NEEDED | search messenger: agent_run schema and exclude list (P1, P7), cost record and cap (spend guardrail), FullEnrich job ownership (data isolation), paid lookup reuse (P18), research report reader. | R (to :250) / H |
| `adapters/src/contact-lookup.ts:1-428` | 428 | NEEDED | find_emails providers in order; fix pending lookups paid again (6-email D12). | H |
| `adapters/src/instantly-native-writes.ts:1-748` | 748 | NEEDED | outreach tool schemas, tool list, REST client, enrolment, bodies, variables, campaign schedule/create. | H (names/comments) |
| `adapters/src/instantly-native-writes.ts:839-1205` | 367 | NEEDED | send-time computation for the card (P17: time), role lock, owned REST on the shared account (data isolation). | H |
| `adapters/src/instantly-native-writes.ts:1385-2382` | 998 | NEEDED | recipients and send plan, describeCampaignActivation (send card), reply describe/ready/send, ensureRoleCampaign, saved emails, own emails. | H |
| `adapters/src/instantly-native-writes.ts:2481-3890` | 1,410 | NEEDED | add leads, activate/send campaign, delivery states, sequence drafts, runInstantlyWrite dispatcher. | H |
| `adapters/src/instantly-senders.ts:1-916` | 916 | NEEDED | ensure_sender: read/propose/adopt sending mailboxes, daily count (P18 channels). | H |
| `adapters/src/outreach-stops.ts:1-259` | 259 | NEEDED | do-not-contact and hold/pass stops read from records (P17). Fix: uses lead DELETE, not Instantly block list (6-email D10). | H |
| `adapters/src/own-mailbox-sends.ts:1-172` | 172 | NEEDED | Gmail send checks from records + 50/day cap (guardrail). | H |
| `adapters/src/campaign-send-card.ts:1-110` | 110 | NEEDED | Guardrail: send card content read live. | H |
| `adapters/src/campaign-send-record.ts:1-86` | 86 | NEEDED | Guardrail: who confirmed what; cross-campaign duplicate check. Text at :36-42 steers (6-email D13). | H |
| `adapters/src/product-sends.ts:1-45` | 45 | MOVE TO SKILL | tool text 'say plainly that nothing was sent ... keep that answer when the recruiter insists' (:43). Dev std 7; 6-email D13. | R |
| `adapters/src/recruiting-sequences.ts:1-328` | 328 | NEEDED | web sequence drafts (cannot send). | H |
| `adapters/src/recruiting-campaign-details.ts:1-53` | 53 | NEEDED | campaign detail shapes. | H |
| `adapters/src/recruiting-scheduling.ts:1-167` | 167 | NEEDED | booking args from a reviewed plan. | H |
| `adapters/src/calendar-approval.ts:1-121` | 121 | NEEDED | Guardrail: invite card labels. | H |
| `adapters/src/calendar-preflight.ts:1-224` | 224 | NEEDED | Cal.com booking slot checks. | H |
| `adapters/src/google-calendar-approval.ts:1-151` | 151 | NEEDED | Guardrail: invite card facts (busy shown, never blocks). | H |
| `db/src/recruiting-scheduling.ts:1-1331` | 1,331 | NEEDED | interview scheduling plans (recruiting_scheduling). | H |
| `adapters/src/recruiting-criteria-check.ts:1-355` | 355 | NEEDED | Jev per-requirement judge (P3). Fix silent caps (5-search rows 8-12). | H |
| `adapters/src/recruiting-round-check.ts:1-426` | 426 | NEEDED | rounds without repeats (P7). Head counts (5-search row 13). | H |
| `adapters/src/recruiting-feedback.ts:1-255` | 255 | NEEDED | recruiting_feedback helpers. | H |
| `adapters/src/recruiting-agent-run-wait.ts:1-206` | 206 | REPLACE | re-arms a wake every minute to collect an Exa run. Workloop background job ends with one followUp (PRD 1.6); O73; 5-search row 2. | R (via 0/5) |
| `adapters/src/recruiting-question-nudge.ts:1-128` | 128 | REPLACE | re-surfaces waiting cards and emails the recruiter. A waiting card is a message; Workloop parked run (PRD 2.11); O75. | H |
| `adapters/src/recruiting-contact-backfill.ts:1-151` | 151 | DEAD | whole file: no non-test importer (grep for 'recruiting-contact-backfill' finds only its test). | G |
| `adapters/src/schedule-tools.ts:23-29` | 7 | DEAD | SCHEDULE_TOOL_NAMES: only schedule-tools.test.ts uses it (grep). | G |
| `adapters/src/schedule-tools.ts:1-22` | 22 | REPLACE | imports and header of the routine tools (next row). | H |
| `adapters/src/schedule-tools.ts:30-771` | 742 | REPLACE | routines (schedule_create/list/update/cancel): generic harness, not recruiting. Workloop M12 automation (cron/event, PRD :44, :98, :565) / Claude Code scheduled tasks. Belongs to 0-own-harness-inventory. | H |
| `db/src/recruiting.ts:3461-3591` | 131 | NEEDED | recordRecruitingWebMaterial (reference material for a role). | H |
| `db/src/recruiting.ts:4122-5898` | 1,777 | NEEDED | research reads and reuse, CSV/people-search saves, Results pages, candidate index. | H |
| `db/src/recruiting.ts:6115-6177` | 63 | NEEDED | readNativeReplyEmailProof: the reply's original email must be read in this task and match (recipient correctness of the send). | R (caller executor.ts:3944) |
| `db/src/recruiting.ts:6855-7188` | 334 | NEEDED | readRecruitingNativeCorrespondence (role mail from receipts). | H |
| `db/src/recruiting.ts:8072-9442` | 1,371 | NEEDED | listRecruitingCandidates, shortlist, fit keys, sources, calibration rounds, profile activity. | H |
| `db/src/recruiting.ts:1960-2573` | 614 | NEEDED | candidate hold/pass/resume decisions, feedback context and list. | H |
| `db/src/recruiting-bootstrap.ts:1-1429` | 1,429 | NEEDED | new-account setup of the recruiting crew, services, skills (AGENTS.md 'New-account recruiting setup is a product capability'). Installs the CRM connection when FIRST_PARTY_MCP_URL is set (:86-109). | H |
| `db/src/recruiting-contacts.ts:1-625` | 625 | NEEDED | contacts. | H |
| `db/src/recruiting-candidate-notes.ts:1-197` | 197 | NEEDED | recruiting_notes. | H |
| `db/src/recruiting-reminders.ts:1-152` | 152 | NEEDED | recruiting_reminders. | H |
| `db/src/recruiting-saved-profiles.ts:1-348` | 348 | NEEDED | saved profiles. | H |
| `db/src/recruiting-sequences.ts:1-268` | 268 | NEEDED | sequences. | H |
| `db/src/recruiting-analytics.ts:1-245` | 245 | NEEDED | Dashboard analytics. | H |
| `db/src/recruiting-role-delete.ts:1-15` | 15 | NEEDED | role delete. | H |

## Area 6 Legacy CRM + headhunter-agent

| Location | LOC | Verdict | What it is / where it belongs (tool, skill, or harness mechanism) | Evidence |
|---|---:|---|---|---|
| `db/src/recruiting.ts:746-1178` | 433 | NEEDED | CRM role references, attached CRM target, openVerifiedRecruitingCrmWorkspace. CONDITIONAL: only with FIRST_PARTY_MCP_URL. | H |
| `db/src/recruiting.ts:5899-6114` | 216 | NEEDED | nativeMcpReadProof, readNativeCrmWriteApproval (CRM). | H |
| `db/src/recruiting.ts:6178-6854` | 677 | NEEDED | CRM target binding and candidate import (recruiting_crm_target / recruiting_crm_import). | H |
| `db/src/recruiting.ts:7867-8071` | 205 | NEEDED | crmSourceSync, getRecruitingCrmCandidateSyncs. | H |
| `adapters/src/recruiting-reads.ts:2946-4100` | 1,155 | NEEDED | getRecruitingCrmData (1,115-line function) for the CRM workbench. | H |
| `adapters/src/recruiting-tools.ts:870-1073` | 204 | NEEDED | CRM role contacts / correspondence / readRecruitingRoleRepliesSince (check-in CRM path). | H |
| `adapters/src/mcp-connector.ts:2241-2272` | 32 | NEEDED | crmBinding. | H |
| `db/src/recruiting-crm-sync.ts:1-525` | 525 | NEEDED | CRM -> product tables sync. | H |
| `apps/api/src/recruiting-crm-sync.ts:1-587` | 587 | NEEDED | CRM sync API. | G |
| `core/src/recruiting-crm.ts:1-149` | 149 | NEEDED | CRM target/import receipt parsing. | G |
| `db/src/recruiting-history-import.ts:1-79` | 79 | NEEDED | imported correspondence from the old tool's history import. | G |
| `headhunter-agent supabase/functions/mcp/**` | 1,619 | NEEDED | the CRM MCP server rakazo calls (whoami, list_crm_*, get_crm_*, crm_import_candidate; recruiting-bootstrap.ts:77-105). Release pins its sha and two migrations (infra/release/headhunter.json, release.py:86, :109). | R |
| `headhunter-agent apps/** packages/** (non-test)` | 13,033 | DEAD | not imported or called by rakazo (no package dependency, no URL; 5-search-scheduling row 19 VERIFIED). Its own loop/score.ts scoring violates P2 if anything ran it. | G |

## Notes for whoever changes this

- **Where role association lives.** A role's campaign, a send's recipients and a reply's role are all read back with SQL over JSON inside `external_effects` (tool-call receipts): kind `instantly_role_campaign`, `%activate_campaign`, `send_message` results (mail-replies.ts:553-663, recruiting-checkin-mail.ts:207-361, global-role-writes.ts:15-47). The recruiting data is real; storing it as receipt JSON is why attribution needs this much code. A role id column on the send/campaign/inbox row is the plain form. INFERRED, not measured.
- **Reading email.** There are four readers of new replies (CRM, one-off campaigns, role mailbox via the Inbox view, Gmail threads; recruiting-checkin.ts:373-416) and the agent's own tools (get_email, list_emails, search_contact_emails, list_mailbox_emails, Gmail). Event delivery (Instantly reply webhooks, Gmail watch) replaces the sweep; the reads stay as tools and as a backstop (6-email class C).
- **Instruction text.** recruiting-defaults.ts is the instruction/skill layer and stays; what to fix there is listed in its row. Tool results that tell the model what to do (rows marked MOVE TO SKILL in areas 1, 2, 5) move into those skills, per Dev standard 7.
- **Guardrail code that stays**: send cards and duplicate-send checks (mail-reply.ts, db mail-replies.ts, campaign-send-*.ts, own-mailbox-sends.ts, calendar approval files), spend caps (recruiting-research.ts recordAgentRunCost, AGENT_RUN_FIND_MAX_COST_USD), data isolation on the shared Instantly account (mcp-connector.ts:2191-2463, instantly-native-writes.ts ownedInstantlyRest) and memory scopes (authorizeRunMemoryCommit, MarkdownMemoryStore), supplier names (RECRUITER_LANGUAGE).
- **Gates that are not one of the four** and are listed MOVE TO SKILL here: other-role campaign refusal (global-role-writes.ts:48-62), resolved-address read gate (recruiting-tools.ts:737-754), reply-only-to-role-people gate (db recruiting.ts:7568-7643 + executor.ts:3850-3922). 7-info-checks-cards may list the same gates as CHECKPOINT; one change should remove each once.
- **NOT VERIFIED**: live value of FIRST_PARTY_MCP_URL; whether the teach UI can open for a recruiting bot; whether the periodic Inbox re-index covers mail the per-read job misses (if it does, it is a backstop, not a duplicate).
