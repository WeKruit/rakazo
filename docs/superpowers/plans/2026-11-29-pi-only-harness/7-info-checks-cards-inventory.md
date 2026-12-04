# Information passing, review steps and cards: inventory vs harness (2026-11-29)

Code read: rakazo 853a66a (branch claude/project-thread-s66edx = origin/stage); headhunter-agent fcc3f80 (CRM MCP only). Read only; nothing run.

References:
- Pi 0.87.1 `pi-agent-core/dist/harness/hooks.js:108-130` (`before_tool`: first `block` wins, a thrown hook becomes `block {reason}`, may rewrite `args`), `harness/runtime/drive/tools.js:304-331` (blocked call becomes a synthetic tool result; Pi has no approval/interrupt of its own).
- Claude Code hooks (code.claude.com/docs/en/hooks, fetched): PreToolUse `deny` "blocks the tool call, and shows Claude the reason"; `additionalContext` is inserted as a system reminder next to the tool result. AskUserQuestion and permission prompts: answer = tool result; a reply typed at a permission prompt rejects the call with those words (as cited in session-host.ts:334; AskUserQuestion page not re-fetched).
- OpenAI Agents JS human-in-the-loop (fetched): `needsApproval` pauses the run with `interruptions`; `approve`/`reject` then resume; "the rejection text goes back to the model as the tool's output"; `alwaysApprove` is sticky. Guardrail tripwires and default tool-error text ("try again"): not re-fetched, from the 11-28 audit.
- Project rules: AGENTS.md P1–P27, Dev standard 7 (code text the model reads = facts only), P9 (no regex/keywords on human text), P17 (only outside sends need confirmation; internal actions never).

Verdicts: **OK** = fact-only or a real instruction surface (system prompt / tool description / skill) / **STEERS** = code text tells the model what to do next / **CHECKPOINT** = code blocks or re-gates something other than an outside send, paid spend, data isolation or secrets (a checkpoint on those is marked OK-gate) / **DUP** = same card or text by two mechanisms / **REGEX** = regex or word list on human-written text deciding something (P9) / **OWNED** = covered by handoff-session-behaviour-20261129.md or the hand-off thread's PR A/B. "M" = model sees it, "R" = recruiter sees it. Rows are VERIFIED (both sides read) unless marked INFERRED.

## 1. Information passing (code-written text the model reads)

| # | Where | What it says / does | Who | Verdict | Reference |
|---|---|---|---|---|---|
| I1 | agent-session/system-prompt.ts:25-310, session-load.ts:242-279 | System prompt pieces: computer/browser/secrets/MCP/untrusted-data rules, account name, plugin line, skills line | M | OK (instruction) | Claude Code system prompt; Pi `systemPrompt` |
| I2 | core/recruiting-defaults.ts:135-157, :392, :467, :498, :524 | Kruit instructions (RECRUITER_LANGUAGE, card rules, sender route, scheduling, main-chat routing) | M | OK (instruction file defaults) | P8 instruction file |
| I3 | core/recruiting-defaults.ts:79 creditEstimateNote; :91-101 menuNames/screenNote via session-load.ts:276 | Credits left and typical cost; screen language and menu names | M | OK | Claude Code language setting is a prompt fact |
| I4 | system-prompt.ts:338-349; core/messaging-prompts.ts:4-20 | Routine silent-reply rule, ticket rule, messaging DM/channel privacy | M | OK (instruction) | — |
| I5 | executor.ts:1131-1137 VOICE_CALL_INSTRUCTION | Added to the turn prompt: "Reply in one to three short spoken sentences... do not use ask_user unless..." | M | STEERS (policy in a per-turn note) | Claude Code: modes and output styles live in the system prompt |
| I6 | executor.ts:1105 NO_RECRUITING_ROLE_CONTEXT | "No recruiting role is selected; earlier role snapshots do not apply." | M | OK | — |
| I7 | agent-session/run-context-notice.ts:132-141 | "Memory changed: ..., view /memories..."; "Skills changed"; "New tools available ... (from the next run)" | M | OK (fact + pointer) | Claude Code system reminders |
| I8 | agent-session/legacy-history.ts:69-72; pi-runtime.ts:1346 | Compaction wrappers: "untrusted ... read it with search_history before relying on it" / "Read exact history and artifacts before relying on omitted facts" | M | STEERS (mild) | Pi `createCompactionSummaryMessage` wraps the summary with no instruction |
| I9 | agent-session/session-config.ts:30-38 | Compaction template given to the summarizer | summarizer | OK | Workloop anchored template |
| I10 | scratchpad-context.ts:20-47 | Open scratchpad items, "data, not instructions" | M | OK | Claude Code TodoWrite reminder |
| I11 | pi-runtime.ts:1719 | Cleared tool result: "...to use its details again, call the tool again rather than recalling them" | M | STEERS | Anthropic context editing replaces with a plain placeholder |
| I12 | pi-runtime-limits.ts:156, :251 | Clipped output: saved, read rest with artifact_read from offset N | M | OK (pointer to saved file) | Claude Code: large output saved to a file, path + preview |
| I13 | pi-runtime.ts:162-165, :697-704 | Injected user turn after an empty reply: "Continue the original task... Do not stop after a tool call" (legacy PiAgentRuntime loop; INFERRED still used by nested runs) | M | STEERS | Pi agent loop ends on a text-only turn; no nudge |
| I14 | takeover-resume.ts:10, :26, :32 | After takeover: "Continue from where you left off. Do not request takeover again." | M | STEERS | Claude Code: the tool result is the outcome only |
| I15 | computer-control.ts:91; ticket-wake.ts:37; cloud-agent-poll.ts:302; core/polls.ts:64-73 | Wakes: "The person handed the computer back."; "Ticket X is assigned to you."; "Cloud agent ... is <status>"; poll result | M | OK | Claude Code background-task notification |
| I16 | recruiting-agent-run-wait.ts:51-63 | Exa run still working; countdown restarted | M | OK | same |
| I17 | recruiting-checkin.ts:135-152 | Candidate replies hook, "treat them as information" | M | OK | same |
| I18 | apps/api/src/router.ts:842-843 BOT_INTRO_PROMPT | Synthetic wake: "In one reply, say what you understood your role to be... and ask for anything you need" | M | STEERS | Claude Code: no synthetic user turns |
| I19 | core/answerable-ask.ts:304-307 waitingApprovalNote (group-handoff.ts:149, child-jobs.ts:273); bot-messages.ts:142, :466; core/bot-messages.ts:167; agent-connections.ts:372-398; delegate-work.ts:188-244 | Hand-off end notices, team progress, approval-card record, "already sent" notes | M | OWNED | handoff doc rows 3, 5, 7 |
| I20 | agent-session/session-host.ts:273-330 cardAnswerPrompt | Card answer = the paused call's result: `{answer}` / form result / approved: the tool's own output / denied: `{approved:false, answer, ran:false}`; if the tip moved, the answer is the recruiter's words | M | OK | Claude Code AskUserQuestion + permission prompt; OpenAI approve/reject + resume |
| I21 | session-host.ts:332-360 messageAnswersCards | Typed message while cards wait: each waiting call's result is the message; an approval as not approved | M | OK | Claude Code typed reply at a prompt |
| I22 | session-tools.ts:609, :665, :690 | Placeholders: "Takeover requested." / "Waiting for the user's answer." / "Protected input requested." | M | OK | — |
| I23 | core/answerable-ask.ts:70-96 closedAskAnswer, used by router.ts:3262-3305 | Press on a card whose call is gone: sent as the recruiter's message ("Connected X.", choice label) | M+R | OK; DUP with I20's "tip moved" fallback (two fallbacks for one case; card-answer PR) | Claude Code: one answer path |
| I24 | approval-effect.ts:208-225; run-turns.ts:151; executor.ts:9191-9200 | "The user denied this action on its card; nothing was done." + cancelled subject; "The approved action did not run."; notTaken | M | OK | OpenAI reject message |
| I25 | executor.ts:9396-9410 + reply-open-questions.ts:97-99 | After a sent reply: sent body + "It answered these questions the card listed as open" | M | OK (fact); the run is kept open by code so the model saves them (P9 adjacent) | — |
| I26 | builtin-tools.ts (ask_user :376, create_poll :384, recruiting_candidates :681 5.1k chars, recruiting_feedback :745 2.4k, recruiting_scheduling :715, delegate_work :1228) | Tool descriptions with policy | M | OK (instruction surface); DUP where the same rule is in three places: ask_user rules in builtin-tools.ts:378, recruiting-defaults.ts:144 and contracts/events.ts:333 (`question` describe) | Claude Code tool descriptions carry policy |
| I27 | completion-email.ts:22; recruiting-role-tool.ts:14; reply-open-questions.ts:14 | Tool/field descriptions: when to offer the email, how to fix schema rejections, which questions are open | M | OK (instruction); completion-email policy INFERRED duplicated in skill text | — |
| I28 | session-tools.ts:643 | ask_user schema error: "Add two to four short options ... and ask again; never ask in plain text instead." | M | STEERS | Claude Code schema error names the failing field only |
| I29 | memory-tools.ts:123, :186 | "view the file first"; "old_str was not found ... View it and use its exact text." | M | OK (matches the reference error) | Anthropic memory tool / Claude Code Edit |
| I30 | context-selection.ts:193, :246, :308 | "Retry the same request with limit 1"; "Never repeat writes." | M | STEERS | — |
| I31 | executor.ts:594 | "Not run: ... would send a saved credential ... continue without it." | M | STEERS (gate itself OK, secrets) | Claude Code deny reason states why |
| I32 | executor.ts:3919, :3955, :3980, :5261-5262, :5646-5647; recruiting-scheduling.ts:77-118 | Proof errors: "Read the role's campaign leads ... before proposing the reply"; "Read the candidate with list_crm_candidates ... before saving" | M | STEERS (+ R17) | — |
| I33 | executor.ts:5144-5165 | Errors with an appended `${retry}` sentence (INFERRED wording) | M | STEERS (INFERRED) | — |
| I34 | executor.ts:8045 | Secret result note: "To reuse a website login, save it with auth type login and fill it with browser_act fill_secret; otherwise use request_takeover." | M | STEERS | — |
| I35 | executor.ts:6558, :7779, :7885-7886, :8351, :8361, :8545, :3168, :3501 | render_plot help note; history budget "Retry with limit 1"; end_call facts; progress cut at 500 chars; stop_work note; poll posted; lookup next_step; candidate never wrote | M | OK except :6558 and :7779 STEERS (mild) | — |
| I36 | product-sends.ts:41-45 productSendsNote | "say plainly that nothing was sent ... and keep that answer when the recruiter insists" | M | STEERS (strong: scripts the reply) | Dev standard 7 |
| I37 | provider-credits.ts:21-35 | Out-of-credits note and "Not run" for later calls | M | OK (spend) | — |
| I38 | work-estimate.ts:349-386 | Big search/lookup countdown facts | M | OK | — |
| I39 | email-attachments.ts:261; recruiting-candidates-tool.ts:63, :92-93, :278, :495, :551, :654 | Attachment note; one-off replies pointer; role list facts; repeat facts | M | OK | — |
| I40 | recruiting-candidates-tool.ts:677; recruiting-research.ts:389 | "Name the people to read with candidateKeys."; "Copy one unchanged, or start a new run with query." | M | STEERS (mild) | — |
| I41 | recruiting-profiles.ts:870; recruiting-tools.ts:613, :750 | "Look the person up first with the people search ... then save."; "resolve the contact first, never guess an address" | M | STEERS (+ CHECKPOINT R17) | — |
| I42 | mcp-connector.ts:281-286, :310-317, :327; :1350 | Campaign choice error (lists ids: OK); PATH_REFUSAL_NOTE (OK); "Not run: contact lookups go through find_emails" | M | OK / OK / STEERS | — |
| I43 | instantly-native-writes.ts:1472-1620, :2128-3121 (`next:` texts) | Send/queue states in plain words, "send_now sends them now" pointers; :1620 "try again" | M | OK (facts); :1541 and :1620 mild STEERS | — |
| I44 | outreach-stops.ts:152, :257; campaign-send-record.ts:41; executor.ts:5751, :5766 | Send refusals: who and why (OK) plus "A stop is lifted with pause_campaign allow_again"; "save it with ensure_role_campaign steps, then activate again"; "Add the people ... with add_shortlist_leads, then activate again" | M | STEERS (gate itself OK, outside send) | Claude Code deny reason |
| I45 | own-mailbox-sends.ts:92, :113 | Daily limit; already emailed, follow-up with replyThreadId | M | OK | — |
| I46 | connector-safety.ts:10-12 | "...was not done. Nothing is wrong with the request: run the same step again." | M | STEERS (mild; OpenAI default tool error also says try again) | OpenAI default tool error |
| I47 | core/action-approval.ts:291, :346, :449 | External-trigger refusal ("a human must review and send it from an attended conversation"), memory refusal, owner block | M | :291 STEERS (mild); others OK | Claude Code deny reason |
| I48 | computer-lifecycle-guard.ts:39; global-role-writes.ts:56 | Command not run (why); campaign belongs to another role | M | OK | — |
| I49 | browser-tools.ts:145 | "Inspect the current state before continuing with computer_act ..., otherwise request_takeover. Do not replay ..." | M | STEERS | — |
| I50 | core/run-state.ts:139-146; executor.ts:9869, :9950 | Budget stop reply; failure notification; slow start | R (M sees the stop line as its own reply) | OK | — |
| I51 | thread-target.ts:1276-1288; core/stuck-work.ts:64-99; routine-precondition.ts:233; db/expire-stuck-run.ts:92 | Meta lines: stopped (resume), "The answer wait expired. Reply to continue.", routine paused, stuck notices | R | OK | — |
| I52 | turn-end-guard.ts:81-174 (via executor.ts:2863, :7063) | Product-written round list with the judge's open requirements | R+M | OK (P16) | — |
| I53 | reply-suggestion.ts:12-20 | Small model writes the recruiter's likely next message; also fills the newest card's answer box (ShellConversation.tsx:288-303) | R | OK | Claude Code prompt suggestions |
| I54 | headhunter-agent supabase/functions/mcp/tools/crm.ts:1036, :1078, :1091, :1160, :1213 | CRM errors: "Read the current review before retrying"; "already bound to a different canonical role ... do not replace it" | M | STEERS (mild; result.ts:20 asks for "actionable") | MCP isError results |

## 2. Review and check steps (anything that can refuse a call or an answer)

| # | Where | What it checks / does | Who | Verdict | Reference |
|---|---|---|---|---|---|
| R1 | agent-session/tool-gate.ts:65-101 → guardrails.ts:93-101 | Pi `before_tool`: disabled tool, owner block rule, unattended memory write, then TOOL_CHECKS; the reason becomes the result | M | OK (the right home) | Pi before_tool; Claude Code PreToolUse |
| R2 | executor.ts:4236, :4277 | "This tool is disabled for this bot." checked again inline | M | DUP of R1 | dup doc class 9 |
| R3 | executor.ts:4489-4502 | Owner block rule checked again inline | M | DUP of R1 | same |
| R4 | executor.ts:4282-4292 + core/action-approval.ts:375-394 | Unattended memory write checked again; in a `recruiting_checkin` run after outside text it shows a memory approval card | M+R | DUP of R1; the card is a CHECKPOINT on memory, kept by the user's 11-27 choice | — |
| R5 | tool-checks.ts:33-40 | Shell would stop the desktop/browser (regex on the model's command) | M | OK (sandbox safety) | Claude Code deny rules |
| R6 | tool-checks.ts:43-54 → global-role-writes.ts:40-56 | A role conversation may change only its own role's campaigns | M | CHECKPOINT (role scope inside one user; not P20) | — |
| R7 | tool-checks.ts:57-79 → own-mailbox-sends.ts:78-113 | Own Gmail: 50/day limit, already emailed this address | M | OK-gate (outside send) | — |
| R8 | guardrails.ts:56-75; core/run-state.ts:121-135 | Run cost $5 / 120 min abort | R | OK-gate (spend) | Claude Code / Agents SDK max_turns |
| R9 | guardrails.ts:102-104 | Card tool success ends the run | — | OK | AskUserQuestion pause; OpenAI interruptions |
| R10 | core/action-approval.ts:174-221, used at executor.ts:4462-4473 | Any connector tool whose NAME matches create/update/add/... (regex on tool names) needs approval by default, unless on the internal-write allow list (executor.ts:4444-4448) | R | CHECKPOINT (internal writes outside the list get a card; P17) | Claude Code asks for writes by default, but P17 overrides for internal actions |
| R11 | core/action-approval.ts:29-40 | Builtins needing approval: destination.write, archive/delete_bot, secret_request, forget_secret, allow_computer_site, cloud_agent_* | R | CHECKPOINT (non-recruiting; keep or drop per product) | — |
| R12 | core/action-approval.ts:48-70, :223-271 | One-time approval: replies, activate, lead enrollment, Gmail send, calendar writes, ensure_sender confirm/select, create_space | R | OK-gate (outside send / paid order); create_space CHECKPOINT (privacy boundary, not a send) | OpenAI needsApproval |
| R13 | approval-ask.ts:39-84, :116-137 | Card variants for internal records: shortlist, hold/pass/resume, CRM bind/stage/note/import/target, memory, routine change | R | CHECKPOINT if reached; INFERRED reachable only through an owner "require approval" rule (CRM writes bypass via executor.ts:4444) — then dead code (P10) | P17 |
| R14 | auto-review.ts:1-80, auto-review-factory.ts:29, scripted-auto-review.ts; executor.ts:4534-4560, :4919-5084; core/action-approval.ts:538-565 | A second model reviews consequential calls (env RAKAZO_AUTO_REVIEW, 1.5 s); "ask" or any error → card | R | CHECKPOINT (our own reviewer layer, P8); off by default | Claude Code auto-mode classifier; OpenAI guardrails |
| R15 | core/action-approval.ts:286-319, executor.ts:4450-4461 | Run opened by an external message: no sends or irreversible writes (regex on tool names) | M | OK-gate (prompt-injection safety) | — |
| R16 | core/action-approval.ts:273-284 | Webhook run: non-safe tools need approval | R | OK-gate (security) | — |
| R17 | executor.ts:3919, :3955, :3980 (reply proofs), :4230 (CRM import only via recruiting_crm_import), :4900-4917 and :5567 (calendar evidence hash), :5261, :5646 (CRM change needs a prior read); recruiting-scheduling.ts:77-118; recruiting-profiles.ts:870, recruiting-tools.ts:613 (save needs a lookup in this run) | Read-before-write proofs, inline in the executor | M | OK-gate for sends and invites; CHECKPOINT for CRM writes and saving people (internal, P17); DUP: inline, not in R1 | Claude Code Edit refuses a file not Read first (validator in the tool) |
| R18 | executor.ts:5715-5772; instantly-native-writes.ts:1463-1620, :2553, :2801-2809; mcp-connector.ts:499-506 and instantly-native-writes.ts:54-60 (placeholder refine) | Send preflight: stops, repeat first email, no campaign, unknown {{field}}, no recipients; checked at card time and again at send time | M | OK-gate (outside send); DUP: placeholder check in three places | — |
| R19 | named-address.ts:9-11, :20-95, :119; request-connection.ts:110-115 (core/send-instruction.ts:18) | Regex finds e-mail addresses in the recruiter's messages (and up to two delegating chats) to allow a read/send; regex adds addresses from recruiter text to the connect card's reason | M+R | REGEX (P9) | P9: model passes the structured field, code checks it against records |
| R20 | provider-credits.ts:7-44; executor.ts:8899-8923 | Out-of-credits regex on provider error text; later calls answered "Not run" | M | OK-gate (spend; machine text) | — |
| R21 | executor.ts:2488, :2606, :2640-2652, :9956 | Connect card refused when the recruiter typed mid-run and the agent has written no text yet (`assembled.trim()`): "Not shown yet: the recruiter wrote ..." | M | CHECKPOINT + P9 (code judges what the agent said this turn) | Claude Code: a typed message answers the waiting prompt (session-host I21 already does) |
| R22 | executor.ts:1081-1099, :8888-8899 takesBackHandoff/handedOff | Code decides whether a turn still owns the request after a hand-off | — | OWNED (executor-handoff-quiet) | handoff doc |
| R23 | agent-session/session-tools.ts:344-386; executor.ts:9483 | `firstRoundPending`: code derives "role has no round yet" and hides the deferred connector catalog and routes the model | M | CHECKPOINT + P9 (code derives stage) | Claude Code / Pi: tool set fixed by config, not by stage |
| R24 | contracts/events.ts:326-347 AskUserInputSchema; session-tools.ts:518-532, :639-645 | ask_user: 2-4 unique options or a form; long text trimmed before the check | M | OK (schema) | AskUserQuestion 1-4 options |
| R25 | db/events.ts:701-940 commitAnswerRunInput; contracts/events.ts:250-271 parseAskFormResponse | Press validation: action id must exist, mail reply must be send/deny, form must validate, secret only by its owner, login needs username, calendar evidence re-hashed; a refused press falls back to text (router.ts:3262) | R | OK (only a secret is refused) | MCP elicitation |
| R26 | executor.ts:9205-9219 applyApproved | Approved call meets the before_tool checks again before it runs | M | OK | Pi before_tool on replay |
| R27 | executor.ts:5776-5790 findWaitingCampaignSend; db/connect-asks.ts:90-118; approval-key-after-denial.ts:9 | One card per send/connection; a denied card stands until the recruiter writes | R | OK (dedupe) | — |
| R28 | recruiting-round-check.ts:37-60 | A recorded round refuses anyone already shown or turned down | M | OK (P7 by records) | — |
| R29 | builtin-tools.ts:745 (expectedRoleRevision), session-tools.ts:500-512 | Stale-revision refusal on role/feedback writes; server fills missing ids | M | OK | Claude Code Edit stale-file check |
| R30 | headhunter-agent crm.ts:1078 | Refuses binding a candidate already bound to another role | M | OK (data integrity) | — |
| R31 | routine-precondition.ts:22-27 | Regex `precondition: new_activity` in the routine's prompt text decides whether the routine runs | — | REGEX (P9; the prompt is written by a person or the model) | — |
| R32 | core/speech-text.ts:221-230 + web lib/call-session-engine.ts:333, :352 | Voice: a word list turns a spoken reply into "yes"/"no" for a card; `isFarewell` hangs up the call | R | REGEX (P9) | Claude Code: words go to the model |
| R33 | core/messaging-commands.ts:7-13; messaging-inbound.ts:408, :690-703; agent-connections.ts:106 | Exact YES/NO/LEAVE owner commands over SMS/chat | R | REGEX (exact token protocol; low) | — |
| R34 | core/vendor-names.ts:99-140, run-projection.ts:416-430, :557; thread-target.ts:1280 screenIsChinese | Supplier names rewritten in the agent's text for recruiters (allowed guardrail), language picked by a CJK regex on the text | R | REGEX (guardrail allowed by P8, but P9 wants a structured field; uiLocale exists) | — |
| R35 | turn-model.ts:57 | Short human text routes the turn to the fast model | — | OK (length, low) | — |
| R36 | apps/api/src/team-chat-judge.ts | Model decides whether the bot speaks in a team channel | — | OK (model, not regex; outside recruiting) | — |
| R37 | mcp-connector.ts:227-2524 IsolationError + scopeRefusal; :1355 shared Instantly allowlist; :1343-1352 enrich_bulk → find_emails | Scope, shared account, paid-lookup reuse | M | OK-gate (isolation / P18) | — |
| R38 | executor.ts:2996 + apps/api/src/mcp-approval.ts | Agent-added MCP server needs the user's approval/OAuth | R | OK-gate (credentials) | — |
| R39 | delegate-work.ts openRoleCard; group-handoff.ts:137 hand-back refusal | — | — | OWNED | handoff doc rows 4, 6 |
| R40 | router.ts:4454 approveCalibrationRound + recruiting_feedback `target:"round", operation:"approve"` (builtin-tools.ts:745) | Two ways to record "round accepted" (web button + model tool) | R+M | DUP; no code gates scaling on it (INFERRED) | — |

## 3. Cards (every kind the backend emits and the web renders)

| # | Kind / emitter | Shown where | Answered by press / typed | What the model gets back | Verdict |
|---|---|---|---|---|---|
| C1 | `ask` + options (ask_user): session-tools.ts:640-664 → executor.ts:9561-9610 | AskCard.tsx in the conversation; push "needs an answer"; completion email (if opted in); question-nudge email after 10 min | Press → threads.answer (router.ts:3228) → db/events.ts commitAnswerRunInput → session input. Typed → session-host.ts:336 answers every waiting call | `{answer: label}` as the paused call's result (I20/I21) | OK (= AskUserQuestion). Notifications DUP (see C24). Copy in the main chat OWNED (PR B) |
| C2 | `ask` + requestedSchema (form) | AskCard form fields | Accept/decline/cancel; validated (R25) | `{action, content}` / form text | OK (MCP elicitation) |
| C3 | `ask` input:"secret" (request_secret): executor.ts:8131-8156 | Masked AskCard; push "needs a code" | Owner only; never text | `{ok, submitted, connected?}` + I34 note | OK-gate (secrets); note STEERS |
| C4 | `ask` + connection (request_connection): executor.ts:2638-2690, db/connect-asks.ts:119 | AskCard connection → OAuth | connected / not_connected; runtime re-verifies | result / "Connected X." | OK-gate; R19 regex on its reason; R21 refusal |
| C5 | `ask` approval (Allow once / Always allow / Deny): approval-ask.ts:113-171, executor.ts:5905 | AskCard approval | Press allow/always/deny; typed → not approved (I21) | Approved: the tool's own output; denied `{approved:false, answer, ran:false}` | OK (= needsApproval / permission prompt) for sends; CHECKPOINT for R10/R11/R13 uses |
| C6 | Send confirmation (Instantly activate): approval-ask.ts:126, :214-262 | AskCard "Confirm and send / Cancel", full recipients and bodies | Press only (typed = not sent) | Send outcome / denied | OK-gate (outside send); one card per send (R27) |
| C7 | Mail reply (`mailReply`): mail-reply.ts, MailReplyAskContent.tsx, events.ts:226-253 | Editable body + cc, open questions | Send (with edits) / Deny | Reply outcome + I25 | OK-gate |
| C8 | Sending address (ensure_sender): approval-ask.ts:150-158 | "Use this address / Change the address" | Press | outcome | OK-gate (paid order) |
| C9 | Calendar booking/change/cancel: approval-ask.ts:271-300, google-calendar-approval.ts:83 | Card with candidate, time, busy times | Press | booking outcome | OK-gate (invite) |
| C10 | Internal-record approvals (shortlist, hold/pass/resume, CRM bind/stage/note/import/target, memory, routine, create_space): approval-ask.ts:116-137 | AskCard | Press | as C5 | CHECKPOINT (P17), INFERRED mostly unreachable (R13); memory card kept (R4) |
| C11 | Takeover (request_takeover): session-tools.ts:603-612 | Screen hand-over in Shell | Finish / skip | takeover-resume.ts texts (I14) | OK; result text STEERS |
| C12 | `poll`: executor.ts:8522 | PollCard (message-cards.tsx:596), votes live | Vote (rpc.threads.votePoll); run does not pause | Wake with pollWakePrompt (I15) | OK |
| C13 | `mcp_approval`: executor.ts:2996, api/mcp-approval.ts | McpApprovalCard (message-cards.tsx:335) | Approve / dismiss | INFERRED: next run sees the server; system prompt says "tell the user to click Authorize" (system-prompt.ts:301) | OK-gate |
| C14 | `choice` + `app_connect` (onboarding): api/onboarding.ts:130, :273 | ChoiceCard / AppConnectCard | rpc.onboarding.choose / connections.begin | none (no run) | OK |
| C15 | `skill_draft`: teaching-session.ts:339, api/taught-skills.ts:271 | SkillDraftCard | Save / add routine | — | DUP (dup doc class 7, two skill systems) |
| C16 | Calibration round panel on the newest choice card: ShellConversation.tsx:270-286, CalibrationRound.tsx:156-250 | Votes and reasons per person in the card | Votes → text "Round N feedback: ..." as the card answer; Approve → rpc approveCalibrationRound + text | text answer | DUP (R40) |
| C17 | `role_link`: executor.ts:8393, role-links.ts, db/mirrored-asks.ts:76 | RoleLinkCard | open | — | OWNED |
| C18 | Mirrored card (`answerTarget`): db/mirrored-asks.ts; router.ts:3240-3260 | Copy in the main chat | answers the source card | — | OWNED (PR B) |
| C19 | `meta` resume line: thread-target.ts:1276 | ShellMessage.tsx:451 "continue" | Press sends a continue message | the message | OK |
| C20 | Expired card (`status:"expired"`): db/expire-stuck-run.ts:83-92, InactiveAsk.tsx; reopened by reopenedAskMessageIds (ShellConversation.tsx:262) | Closed card that still takes a press | as C1 | as C1 | DUP (dup doc class 2: stuck clocks) |
| C21 | `subagent`, `child_bot`, `cloud_agent`, `handoff`, `bot_message_*`, `channel_message` | ShellMessage.tsx:380-570 | — | — | OWNED / dup doc class 4 |
| C22 | `card` (k→v lines) and `connect` (name/initial/color) | ShellMessage.tsx:737 renders `card`; no emitter found for either outside contracts | — | — | INFERRED dead (P10) |
| C23 | `view`, `chart`, `canvas`, `image`, `file`, `computer`, `voice_call`, `steps`, `progress` | Display blocks | canvas saves its own state | canvas_read | OK (not cards) |
| C24 | Nudges for one waiting card: executor.ts:9596-9608 push + completion email `question:true`; core/stuck-work.ts:93 push "still needs an answer"; recruiting-question-nudge.ts:85-125 unread flag + email after 10 min | Push, email, sidebar | — | — | DUP (up to four nudges for one card) |
| C25 | headhunter-agent packages/core/src/cards.ts:5-92 (Question, SpecPlayback, Candidate, RuleProposal, OutreachApproval cards) | headhunter-agent's own gateway, not rakazo | — | — | n/a (separate product) |

## Classes (one change each)

1. **Steering text → facts** (I5, I8, I11, I13, I14, I18, I28, I30, I31, I32, I33, I34, I35 partly, I36, I40, I41, I42 :1350, I43 partly, I44, I46, I47 :291, I49, I54). One rewrite: each string keeps what happened and why; the how-to moves into the instruction file or the skill the tool belongs to (Dev standard 7; Claude Code deny reason / OpenAI rejection message carry the outcome). Voice and bot-intro instructions move to the system prompt for that trigger; I13's nudge is deleted (Pi ends on text). Files: executor.ts (string constants only), pi-runtime.ts, pi-runtime-limits.ts untouched, takeover-resume.ts, legacy-history.ts, context-selection.ts, product-sends.ts, browser-tools.ts, recruiting-*-tool/research/profiles/tools.ts, outreach-stops.ts, campaign-send-record.ts, connector-safety.ts, core/action-approval.ts, session-tools.ts:643, apps/api router.ts:842, headhunter-agent crm.ts. Risk: low; check with the journeys that produced each sentence.
2. **Every refusal in the before_tool hook** (R2, R3, R4 dup, R17, R18 dup, R21). Same as dup doc class 9: move the inline checks into TOOL_CHECKS; tools only do the work; the placeholder check lives once. Files: executor.ts (4230-4502, 3919-3980, 5261, 5646, 5715-5772), tool-checks.ts, mcp-connector.ts, instantly-native-writes.ts. Waits for the card-answer PR (same executor lines).
3. **Approval only for outside sends, spend, credentials** (R10, R11, R13, R14, C10, plus R6 to decide). One approval list = R12's explicit set; delete the tool-name regex default for connector writes, the internal-record card variants in approval-ask.ts, and the auto-review layer (or keep it for sends only). Reference: OpenAI `needsApproval` per tool. Files: core/action-approval.ts, approval-ask.ts, executor.ts approval block (4462-5100), auto-review.ts, auto-review-factory.ts, scripted-auto-review.ts. Risk: medium (owner "require approval" rules must still work).
4. **No regex on human text** (R19, R31, R32, R33, R34). Sends and reads take the recipient as a structured argument the model sets from the recruiter's words, checked against saved contacts and records (P9 guardrail pattern); routine precondition becomes a schedule field; voice answers go as text like typed answers (I21 already handles them); language from `uiLocale` only. Files: named-address.ts, request-connection.ts, core/send-instruction.ts, routine-precondition.ts + schedule-tools.ts, core/speech-text.ts, web lib/call-session-engine.ts, core/vendor-names.ts (CJK only), thread-target.ts. R33 (SMS YES/NO) may stay as a protocol command; say so in the PR.
5. **No code-derived stage or judging the agent's text** (R21, R23; R22 is OWNED). Delete `steeredUnanswered`/connectAnswerFirst and `firstRoundPending` tool hiding; the tool set comes from config. Files: executor.ts (2488-2652, 9483), agent-session/session-tools.ts:344-386.
6. **One mechanism per card job** (I23, I26 dup rules, R40/C16, C15, C20, C22, C24). One answer fallback (card-answer PR); ask rules stated once (instruction file), the schema keeps only limits; one "round accepted" record (the button calls the same service the tool does, or one of them goes); one nudge per waiting card; delete dead `card`/`connect` kinds. Files: router.ts (3262-3305, 4454), session-host.ts, contracts/events.ts, builtin-tools.ts:376, CalibrationRound.tsx, ShellConversation.tsx, recruiting-question-nudge.ts, completion-email.ts, core/stuck-work.ts, ShellMessage.tsx.

## Kept on purpose
- Memory write in a `recruiting_checkin` run after outside text asks on a card (core/action-approval.ts:369-371, "the user's choice, 11-27").
- Send preflight runs at card time and again at send time (outreach-stops.ts:8-11): two checks of one outside send, by design.
- Supplier names hidden from recruiters (P8 guardrail list); only its CJK language guess is in class 4.

## Counts (rows: 54 information, 40 checks, 25 cards = 119)
- OK / OK-gate: 70 (information 31, checks 25, cards 14).
- STEERS: 26 (information 23 incl. mild; card result texts C3, C11 and I35 partly counted once).
- CHECKPOINT: 10 (R6, R10, R11, R13, R14, R17-CRM part, R21, R23, C5-nonsend use, C10).
- DUP: 13 (I23, I26, R2, R3, R4, R17-inline, R18-placeholder, R40, C15, C16, C20, C22-dead, C24).
- REGEX-ON-HUMAN-TEXT: 5 (R19, R31, R32, R33, R34).
- OWNED by hand-off thread: 7 (I19, R22, R39, C1-copy, C17, C18, C21).
Some rows carry two verdicts (e.g. R17 OK-gate for sends, CHECKPOINT for CRM; R21 CHECKPOINT + P9), so the verdict counts add up to more than 119.
