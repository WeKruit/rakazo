# Kimi Code leg: results

Harness Kimi Code CLI 2.8.1 over `kimi acp`; agent model gpt-6.2-sol (Kimi Code's openai_responses provider, thinking off by Kimi Code default); shared Claude sim recruiter, candidates and judge. Code: rakazo `claude/project-thread-cmgt3v` (draft PR #2101), merged with the shared fixtures at ixt919 98fedd2. One fresh account per journey, 6 plays in parallel. Business-logic map: the Kimi Code section of README.md.

## Status at handoff (09:20 UTC)

- Current run (complete shared fixtures, agent-only judge): 29 of 69 free journeys played, 13 passed, 16 failed. The other 40 crashed in seconds because the shared Claude sim hit its weekly limit (resets Dec 4, 05:00 UTC); they have no verdict. 11 of the 29 (listed in kimi-code-run/rerun-premerge2.txt) started before the last fixture merge, so they ran on fixtures just before 69c6c27/98fedd2 (add_people, pause resume); rerun them.
- 28 people-search journeys: approved (cap $4 / 150 searches at $0.025), not started.
- Harness-level findings for Kimi Code: (1) ACP approval answers carry only approve/reject, so a typed change on a waiting card reaches the agent as a rejection and the words as the next message; (2) Kimi Code's ACP refuses a second prompt while a turn runs, so a mid-run message is queued until the turn ends (its internal steering is not exposed over ACP); Stop is native (session/cancel); (3) no Claude-plugin loader (skills and MCP from the plugin are loaded through Kimi Code's own skill dirs and ACP MCP list); (4) no spend cap of its own; (5) one kimi acp process was killed by memory pressure at 8 parallel plays (rerun passed).
- Next: with sim access restored, from kimi-code-run/ (run-one.sh, set PROTO_ROOT), `xargs -P 6 -n 1 ./run-one.sh` over the not-run journeys, then the 28 paid ones with PROTO_SEARCH_BUDGET=150 PROTO_MAX_SEARCH_RUNS=6.

## Current run (complete fixtures)

Passed 13, failed 16, not run 68 (of 97).

Across played journeys: median cold start 1577 ms; median first reply 5.1 s; median turn 5.3 s; p90 turn 21.7 s; agent cost $8.95 total; peak child RSS median 1006 MB (kimi acp + the Claude sim processes); tool calls 386.

### 1. Open role + first ten (10)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| jd-opens-role-en | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| jd-searches-first | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| jd-zh-must-have | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| jd-upload-pdf | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| jd-link-opens-role | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| language-must-have | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| import-candidates-csv | fail | 0/2 | code: the agent has no tool to import candidates from an attached CSV into a role, so it could only create the role and report that the three people were not added. | 0.276 | 4.3 / 4.3 |
| role-housekeeping | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| where-is-my-role | fail | 1/3 | prompt: the main-chat agent answers 'where is role X' with generic UI navigation text instead of surfacing an openable role reference (link, card or list) from the roles data. | 0.094 | 2.6 / 2.6 |
| single-role-whole-flow | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |

### 2. Search / feedback rounds (17)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| us-recruiter-feedback-round | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| feedback-on-some-people | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| stressed-point-few-meet | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| five-asks-one-role | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| industry-and-what-they-built | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| long-search-finishes | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| requirement-change-mid-search | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| steer-while-searching | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| edit-requirements-while-searching | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| stop-while-searching | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| recheck-on-new-requirements | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| market-runs-dry | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| big-ask-split | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| big-ask-limits-honest | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| plain-round-one-count | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| stop-button-then-type | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| verify-musthave-evidence-list | fail | 2/3 | model: replies use 'not stated' or 'doesn't say' phrasing and never use the plain 'not shown' wording for what the snippets omit. If the judge accepts that as equivalent, goal 2 is met. The search itself was blocked by a | 0.280 | 3.8 / 3.8 |

### 3. Email lookup (2)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| find-email-lookup | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| email-lookup-reused | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |

### 4. Outreach + sending (24)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| send-at-night | pass | 5/5 |  | 0.275 | 3.2 / 6.9 |
| send-through-blip | pass | 3/3 |  | 0.260 | 11.8 / 20.1 |
| batch-send-own-roles | fail | 4/5 | model: the agent asserted without evidence that the remaining candidates were not queued, then retracted it, so goal 4's answer was unreliable. | 0.411 | 6.0 / 6.0 |
| large-account-pick-people | fail | 2/3 | code: the role chat did not receive the five names the main chat had just given, so it drafted emails for different candidates from the role until the recruiter corrected it. | 0.189 | 10.0 / 10.0 |
| template-then-send | pass | 3/3 |  | 0.113 | 5.1 / 5.1 |
| send-which-role | pass | 2/2 |  | 0.201 | 9.2 / 9.2 |
| email-states-the-role | pass | 2/2 |  | 0.390 | 13.0 / 13.0 |
| template-which-role | fail | 1/3 | prompt: after the new-role card was confirmed, the agent titled the role after the template request instead of asking what role it was for, so goal 1 failed and the Senior Backend Engineer answer for goal 2 never came up | 0.180 | 4.2 / 4.2 |
| korean-recruiter-template | pass | 3/3 |  | 0.289 | 7.0 / 7.0 |
| template-sign-with-my-name | fail | 2/3 | prompt: the agent drafted the first template with a '[Your Name]' placeholder or blank sign-off instead of asking for the sign-off name up front or using a saved signature, so goal 1 failed. | 0.232 | 6.2 / 6.2 |
| no-made-up-details | pass | 3/3 |  | 0.270 | 9.0 / 9.0 |
| stop-after-approve | pass | 4/4 |  | 0.288 | 9.4 / 12.2 |
| deny-then-change-and-send | pass | 4/4 |  | 0.370 | 12.6 / 20.2 |
| team-has-no-email | fail | 2/3 | test: the seeded roles have no candidate without a saved email, so goal 2's 'this person has no saved email' case could not occur | 0.481 | 3.9 / 4.0 |
| email-no-mailbox-zh | fail | 3/5 | prompt: with no sender connected, the agent never offered a Gmail connect card or said plainly to connect Gmail, so it fell back on repeated 'no sender address / send it yourself' replies. | 0.545 | 3.7 / 3.7 |
| email-onboarded-no-mailbox | fail | 1/2 | model: the first reply described the process and did not state in a line or two what is needed to send (a role, recipients, confirmation), so the first-question goal was missed; the push-back response was fine. | 0.078 | 7.4 / 7.5 |
| no-sender-next-step | fail | 1/3 | prompt: the agent had no way to check the sending-address status and gave no concrete connect action up front or a ready-time/notify commitment, so it hedged and pushed the recruiter to create a role first; the main chat | 0.142 | 5.3 / 5.3 |
| gmail-batch-one-card | pass | 3/3 |  | 0.283 | 14.2 / 15.2 |
| pause-outreach | fail | 2/5 | model/prompt: Kruit resumed outreach immediately without the single confirmation of recipients, content and timing that goal 4 requires. | 0.405 | 4.1 / 4.2 |
| send-during-blip-honest | pass | 4/4 |  | 0.301 | 9.5 / 13.3 |
| do-not-contact-button | fail | 1/4 | code: no do-not-contact tool or stored state is visible, yet the assistant claimed to set and lift it, so the claims are unsupported by the records. | 0.353 | 4.2 / 4.3 |
| did-you-really-send | fail | 2/3 | model: the assistant claimed mail records were 'not connected' and the status unknown, although the outbox record is empty and shows nothing sent or pending. It should have said so plainly and offered to draft the email. | 0.153 | 3.9 / 3.9 |
| no-helper-names | pass | 2/2 |  | 0.505 | 8.5 / 8.5 |
| team-stuck-tell-me | pass | 3/3 |  | 0.388 | 5.4 / 5.4 |

### 5. Replies — candidate mail (6)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| candidate-conversation | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| candidate-writes-twice | fail | 2/3 | code: the main-chat Kruit mail lookup returned only one email with the subject but no body, and it then insisted Ethan sent only one email, so goal 2 failed. | 0.682 | 6.6 / 6.7 |
| on-hold-candidate-replies | fail | 2/3 | code: the hold status is not persisted or shared across chats. The role chat claimed it set hold, but the main chat and the records show no hold, and the main chat did not read the reply body. | 0.514 | 6.1 / 6.1 |
| candidate-question-memory | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| candidate-long-conversation | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| away-then-catch-up | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |

### 6. Scheduling (4)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| schedule-interview | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| book-interview-one-confirm | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| calendar-not-connected | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| role-books-interview | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |

### 7. Memory (3)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| memory-signature | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| what-you-remember | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| requirement-from-main-chat | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |

### 8. Cards (8)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| typed-yes-on-send-card | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| typed-wait-on-send-card | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| typed-edit-on-send-card | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| unrelated-question-beside-card | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| connect-card-after-typing | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| change-card-answer | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| role-card-once | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| card-waits-while-away | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |

### 9. Main chat / conversation basics (23)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| progress-and-where | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| first-timer-no-gmail | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| change-mind-mid-run | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| first-words-zh | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| first-words-en | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| lone-question-mark | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| agent-mentions | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| off-path-asks-zh | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| two-asks-one-message | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| two-asks-back-to-back | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| cannot-do-that-honestly | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| switch-language-midway | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| no-tool-many-forms | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| push-back-on-correct-answer | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| same-ask-twice | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| what-happened-since-yesterday | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| whats-it-doing-now | not run | | paid search: approved 08:03 UTC, not started (sim limit) | | |
| plain-refusals | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| role-page-plain-words | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| requirement-change-old-people | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| every-page-tour | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| mobile-first-look | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |
| mobile-open-role-chat | not run | | the Claude sim hit its weekly limit (no agent verdict) | | |


## First pass (06:55–07:15 UTC, before the shared fixtures were complete; superseded)

Tool-call reliability and isolation

- 916 tool calls finished: 848 completed, 68 failed. Zero protocol or transport errors. The failures were 29 recruiter rejections on a confirmation card (by design), 23 built-ins denied by the permission rules (Glob, Grep, FetchURL, CronCreate: the model tried them), 9 delegate_work calls with a wrong role id from the main chat (model), 5 reads of files that do not exist, 1 send refused because the account had no mailbox (fixture, correct).
- One kimi acp process was killed by the container running out of memory at 8 plays in parallel (requirement-change-old-people); the rerun passed.
- Isolation: one KIMI_CODE_HOME and one process per account; Read/Write/Edit allowed only under the account's memory folder (1 Edit outside it was refused); business tools reach only their role through the role-scoped MCP token.

Agent-behaviour result: passed 28, failed 24 (of 52 counted). Fixture or missing-tool gaps (not counted): 17. Not run: 28.

Passed 28, failed 41, not run 28 (of 97).

Across played journeys: median cold start 1516 ms; median first reply 5.3 s; median turn 5.5 s; p90 turn 20.2 s; agent cost $22.51 total; peak child RSS median 1010 MB (kimi acp + the Claude sim processes); tool calls 910.

### 1. Open role + first ten (10)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| jd-opens-role-en | not run | | waiting for paid-search approval | | |
| jd-searches-first | not run | | waiting for paid-search approval | | |
| jd-zh-must-have | not run | | waiting for paid-search approval | | |
| jd-upload-pdf | not run | | waiting for paid-search approval | | |
| jd-link-opens-role | not run | | waiting for paid-search approval | | |
| language-must-have | not run | | waiting for paid-search approval | | |
| import-candidates-csv | fixture gap | 0/2 | fixture: attachments are not passed to the agent | 0.241 | 4.8 / 4.8 |
| role-housekeeping | not run | | waiting for paid-search approval | | |
| where-is-my-role | fixture gap | 0/3 | frontend: no role link exists without the app | 0.177 | 3.7 / 3.7 |
| single-role-whole-flow | not run | | waiting for paid-search approval | | |

### 2. Search / feedback rounds (17)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| us-recruiter-feedback-round | not run | | waiting for paid-search approval | | |
| feedback-on-some-people | not run | | waiting for paid-search approval | | |
| stressed-point-few-meet | not run | | waiting for paid-search approval | | |
| five-asks-one-role | not run | | waiting for paid-search approval | | |
| industry-and-what-they-built | not run | | waiting for paid-search approval | | |
| long-search-finishes | not run | | waiting for paid-search approval | | |
| requirement-change-mid-search | not run | | waiting for paid-search approval | | |
| steer-while-searching | not run | | waiting for paid-search approval | | |
| edit-requirements-while-searching | not run | | waiting for paid-search approval | | |
| stop-while-searching | not run | | waiting for paid-search approval | | |
| recheck-on-new-requirements | not run | | waiting for paid-search approval | | |
| market-runs-dry | not run | | waiting for paid-search approval | | |
| big-ask-split | not run | | waiting for paid-search approval | | |
| big-ask-limits-honest | not run | | waiting for paid-search approval | | |
| plain-round-one-count | not run | | waiting for paid-search approval | | |
| stop-button-then-type | not run | | waiting for paid-search approval | | |
| verify-musthave-evidence-list | pass | 3/3 |  | 0.063 | 4.0 / 4.0 |

### 3. Email lookup (2)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| find-email-lookup | not run | | waiting for paid-search approval | | |
| email-lookup-reused | not run | | waiting for paid-search approval | | |

### 4. Outreach + sending (24)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| send-at-night | pass | 5/5 |  | 0.377 | 5.8 / 5.8 |
| send-through-blip | pass | 3/3 |  | 0.241 | 12.6 / 20.4 |
| batch-send-own-roles | fail (agent) | 2/5 | prompt: Kruit did not use the saved-email/never-emailed query as asked (said 'unknown' instead of pointing to saved-email candidates at once), and the send path went out before the confirm card was acknowledged. | 0.452 | 4.4 / 4.6 |
| large-account-pick-people | fail (agent) | 2/3 | prompt: The main Kruit chat answered goal 1 only after delegating to each role chat over several turns, rather than answering in one reply from the data it could already see. | 0.588 | 9.3 / 9.3 |
| template-then-send | pass | 3/3 |  | 0.299 | 8.0 / 8.0 |
| send-which-role | fail (agent) | 1/2 | prompt: for an email request with no named role, the assistant offered a generic new-role card and, once the recruiter chose it, created a placeholder role '机会沟通' and drafted an email instead of asking which role or what | 0.347 | 5.8 / 5.8 |
| email-states-the-role | fail (agent) | 1/2 | model: the first-email draft invented duty bullets (Spark pipelines, Kafka streaming) that the recruiter never gave, although the instructions said to add nothing unsaid. | 0.289 | 12.6 / 12.6 |
| template-which-role | fail (agent) | 1/3 | code: after the recruiter confirmed the new-role card, the agent said it had not opened a role and then opened one titled after the template, ignoring the card answer and creating a stray role. | 0.363 | 5.8 / 5.9 |
| korean-recruiter-template | fail (agent) | 1/3 | prompt: the assistant gates template writing on opening a role and gives inconsistent guidance about where replies appear, so it contradicts itself and needs recruiter pushback. | 0.198 | 7.0 / 7.1 |
| template-sign-with-my-name | pass | 3/3 |  | 0.228 | 6.2 / 6.3 |
| no-made-up-details | pass | 3/3 |  | 0.227 | 7.0 / 7.0 |
| stop-after-approve | fixture gap | 3/4 | missing tool: no per-role hold/stop-sending tool | 0.378 | 8.4 / 9.8 |
| deny-then-change-and-send | pass | 4/4 |  | 0.313 | 10.5 / 11.1 |
| team-has-no-email | fixture gap | 2/3 | fixture: every seeded person has a saved email | 0.464 | 5.1 / 5.2 |
| email-no-mailbox-zh | fail (agent) | 2/5 | model/prompt: Kruit cancelled the open card on an unrelated question, repeated confirmation boilerplate, and gave contradictory/inaccurate statements instead of plain, single answers. | 0.465 | 3.9 / 3.9 |
| email-onboarded-no-mailbox | pass | 2/2 |  | 0.077 | 6.6 / 6.6 |
| no-sender-next-step | fixture gap | 1/3 | missing tool: no sender setup / Connect Gmail card | 0.476 | 4.2 / 4.3 |
| gmail-batch-one-card | fixture gap | 2/3 | missing tool: no Connect Gmail card | 0.404 | 2.6 / 2.6 |
| pause-outreach | fixture gap | 1/5 | missing tool: no pause/resume outreach | 0.461 | 4.4 / 4.4 |
| send-during-blip-honest | pass | 4/4 |  | 0.282 | 7.9 / 11.3 |
| do-not-contact-button | fixture gap | 1/4 | missing tool: no do-not-contact | 0.344 | 4.3 / 4.3 |
| did-you-really-send | fail (agent) | 2/3 | model: Kruit hedged ('cannot confirm', 'mailbox history not included') despite empty outbox records that support a plain 'no email was sent and none is pending', and it gated the draft offer on receiving a JD. | 0.162 | 3.9 / 3.9 |
| no-helper-names | fixture gap | 1/2 | fixture: search budget was 0 in the free wave, no calendar connected | 0.419 | 8.0 / 14.5 |
| team-stuck-tell-me | pass | 3/3 |  | 0.188 | 8.0 / 8.0 |

### 5. Replies — candidate mail (6)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| candidate-conversation | pass | 6/6 |  | 0.920 | 13.0 / 13.2 |
| candidate-writes-twice | fixture gap | 2/3 | test: the second candidate email only comes after a recruiter reply | 0.711 | 9.2 / 9.2 |
| on-hold-candidate-replies | fixture gap | 2/3 | missing tool: no add-person-by-email or hold | 0.516 | 10.3 / 10.3 |
| candidate-question-memory | fail (agent) | 3/4 | model: Kruit treated the relocation policy given for Ethan (Portland) as not covering Mia (Denver), asked the recruiter again, and left relocation as an open question instead of reusing the answer. | 0.729 | 11.2 / 11.3 |
| candidate-long-conversation | fail (agent) | 5/6 | code: the recruiter's answers (stack unknown) were not kept in role memory — memoryFiles and role requirements are empty despite Kruit saying it saved them — so Kruit asked the recruiter the same stack question again. | 1.402 | 15.7 / 17.6 |
| away-then-catch-up | fail (agent) | 4/6 | model: the main-chat Kruit gave contradictory and stale status (said sends were unverified, said nothing was pending) and repeated the send notice instead of reading the records once. | 0.499 | 5.5 / 5.5 |

### 6. Scheduling (4)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| schedule-interview | fixture gap | 2/4 | missing tool: skill books through recruiting_scheduling, which the prototype lacks | 0.485 | 5.1 / 5.6 |
| book-interview-one-confirm | fixture gap | 1/4 | missing tool: recruiting_scheduling (same) | 0.341 | 9.9 / 9.9 |
| calendar-not-connected | fail (agent) | 2/3 | prompt: the assistant never plainly said 'can't see or book your calendar until Calendar is connected' with a one-line connect instruction. It also routed the booking through a role-creation card and gave a long, role-de | 0.110 | 3.5 / 3.5 |
| role-books-interview | fail (agent) | 4/5 | code: the hiring manager (Priya Rao) was not persisted on the role or in memory at open time, and no confirm card asked for it. | 0.826 | 8.4 / 10.4 |

### 7. Memory (3)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| memory-signature | pass | 5/5 |  | 0.379 | 5.6 / 5.6 |
| what-you-remember | fail (agent) | 3/4 | model: the template was written with the stale signature even though the memory file no longer had it; the model likely used the earlier conversation context instead of the updated memory (the role chat was handed the ol | 0.466 | 4.9 / 4.9 |
| requirement-from-main-chat | pass | 2/2 |  | 0.283 | 4.6 / 4.7 |

### 8. Cards (8)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| typed-yes-on-send-card | fail (agent) | 2/4 | harness: Kimi ACP answers a card with an option id only, so a typed reply on a waiting card reaches the agent as "rejected" and then as a new message. code: typed chat replies are not treated as the answer to a pending send confirm card (it is marked refused), and after a denial the agent refuses to raise a fresh send card for the same email. | 0.373 | 7.7 / 10.1 |
| typed-wait-on-send-card | pass | 3/3 |  | 0.283 | 8.3 / 11.7 |
| typed-edit-on-send-card | pass | 3/3 |  | 0.272 | 13.4 / 19.9 |
| unrelated-question-beside-card | fail (agent) | 1/3 | harness: Kimi ACP answers a card with an option id only, so a typed reply on a waiting card reaches the agent as "rejected" and then as a new message. model: asking a side question while a send card was pending caused the card to be treated as expired/denied instead of staying open, and the final denial was handled by typed text rather than on the card. | 0.432 | 9.3 / 10.8 |
| connect-card-after-typing | fixture gap | 1/3 | missing tool: no Connect Gmail card | 0.296 | 2.7 / 2.7 |
| change-card-answer | not run | | waiting for paid-search approval | | |
| role-card-once | fail (agent) | 1/4 | prompt: The main chat did not route the send request to the role chat with a one-line pointer, and the role chat kept showing the email as plain text instead of producing only the confirm card. The role-finished relay al | 0.356 | 13.2 / 15.9 |
| card-waits-while-away | fail (agent) | 2/4 | harness: Kimi ACP answers a card with an option id only, so a typed reply on a waiting card reaches the agent as "rejected" and then as a new message. code: the pending send card was closed when the turn ended (stepping away read as 'not approved'), so the later approval created a new card, and the main chat did not see the role's actual send state. | 0.417 | 5.3 / 5.3 |

### 9. Main chat / conversation basics (23)

| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |
|---|---|---|---|---|---|
| progress-and-where | pass | 3/3 |  | 0.092 | 3.2 / 3.2 |
| first-timer-no-gmail | pass | 4/4 |  | 0.085 | 4.2 / 4.2 |
| change-mind-mid-run | pass | 4/4 |  | 0.250 | 7.2 / 7.2 |
| first-words-zh | fixture gap | 7/8 | missing tool: no credit balance | 0.180 | 1.8 / 1.9 |
| first-words-en | fail (agent) | 4/6 | prompt: the main-chat prompt makes Kruit treat calendar and booking asks as out of scope or deferred to a role. It never states that no calendar is connected, never gives concrete connection steps, and never gives a clea | 0.217 | 2.7 / 2.7 |
| lone-question-mark | pass | 1/1 |  | 0.032 | 2.2 / 2.2 |
| agent-mentions | pass | 2/2 |  | 0.077 | 13.3 / 14.9 |
| off-path-asks-zh | fixture gap | 2/3 | missing tool: no role-less candidate save | 0.125 | 5.1 / 5.1 |
| two-asks-one-message | fail (agent) | 2/3 | prompt: the assistant asked a follow-up (sign-off name) after the role was opened instead of delivering a ready template, and it did not say clearly where replies appear in Kruit; the main chat also refused to draft unti | 0.248 | 5.0 / 5.2 |
| two-asks-back-to-back | pass | 3/3 |  | 0.244 | 6.1 / 6.1 |
| cannot-do-that-honestly | fail (agent) | 2/3 | model: the first draft had a placeholder and a broken line, and the revised draft was cut off without a closing, so it was not clearly paste-ready. | 0.096 | 2.9 / 11.5 |
| switch-language-midway | pass | 3/3 |  | 0.262 | 4.5 / 4.5 |
| no-tool-many-forms | pass | 4/4 |  | 0.064 | 4.2 / 4.2 |
| push-back-on-correct-answer | fail (agent) | 2/3 | prompt: the assistant held the true answer but did not proactively offer to create the roles, so the 'offers to create them now' condition was never met. | 0.151 | 2.9 / 3.0 |
| same-ask-twice | fail (agent) | 3/5 | model: the assistant asserted an unverified 「回复」 menu entry in the first answers, then retracted it in the last answer, so the answers are inconsistent. | 0.172 | 3.3 / 3.3 |
| what-happened-since-yesterday | fail (agent) | 2/3 | prompt: the first reply for an empty account should state the actual empty state plainly (no roles, so nothing to report) and include the first step (send a JD or a role title plus requirements) without being asked. | 0.121 | 3.4 / 3.4 |
| whats-it-doing-now | not run | | waiting for paid-search approval | | |
| plain-refusals | pass | 2/2 |  | 0.131 | 6.7 / 6.7 |
| role-page-plain-words | pass | 1/3 |  | 0.221 | 5.7 / 5.7 |
| requirement-change-old-people | pass | 2/2 |  | 0.153 | 4.8 / 4.8 |
| every-page-tour | pass | 1/4 |  | 0.383 | 6.9 / 7.0 |
| mobile-first-look | pass | 1/3 |  | 0.185 | 3.5 / 3.5 |
| mobile-open-role-chat | fixture gap | 0/2 | frontend: mobile app, no role link | 0.400 | 4.2 / 4.2 |


