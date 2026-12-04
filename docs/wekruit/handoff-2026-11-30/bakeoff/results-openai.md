# OpenAI Agents SDK leg: results (partial)

Model gpt-6.2-sol on @openai/agents 0.22.0. Code: rakazo branch `claude/project-thread-18hcy1` (harness `apps/sdk-proto/src/openai-harness.ts`, registered as `openai`).
Run: all 97 journeys started 07:25 UTC on shared fixtures 401b9dc, one new account each, 12 free + 8 search plays in parallel. Fixture fixes that landed while it ran (72a8370, cf7b6f4, f8fd120, 691f2d7, 69c6c27, 98fedd2) reached only plays that started after them, so most plays ran on 401b9dc. **Rerun everything on ixt919 HEAD before treating these as final.** Earlier runs (before 401b9dc) are void.
Verdicts and root causes below are the shared judge's, not hand-classified. The session restarted at about 07:50 UTC, so no rerun on HEAD was done.
**Totals:** 53 pass · 43 fail · 0 unjudged · 1 not run. First reply median 3.1s (p90 11.8s); cold start median 223 ms; agent model cost $49.78 at list price (2/10 USD per Mtok, cached input not discounted); search calls 63 (≈$1.58 at $0.025); peak child RSS 724 MB (the harness runs in-process).

**Harness-level findings:** (1) a send card is a synchronous tool input guardrail, so it lives only for that call; typed approval works through the shared approvedInWords rule, but a card can't stay pending across turns. (2) The local Unix sandbox's shell can read and write other accounts' files on the host (probe at 06:50 UTC); production needs the SDK's Docker or remote sandbox. (3) Native gaps hand-wired: Postgres Session adapter, ask_user tool, plugin .mcp.json reading, memory copy-back. Native and working: skills capability, MCP guardrails, RunState.addInput for mid-run messages, abort signal for Stop, swapping agent.mcpServers for new connections.


## 1 Open role + first ten: 4 pass · 6 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| jd-opens-role-en | FAIL | code: the role update tool did not persist remote-OK into the saved requirements (requirements stay empty). The outreach draft also left a template placeholder, and the agent gave no explicit resume line after Stop/conti | 3.5s | $0.51 | 2 |
| jd-searches-first | FAIL | prompt: the agent asks an unnecessary follow-up scoping question after the first round instead of just proceeding, and it saves the answer as a hard requirement. | 2.6s | $0.44 | 1 |
| jd-zh-must-have | PASS |  | 3.2s | $0.41 | 1 |
| jd-upload-pdf | PASS |  | 3.2s | $0.45 | 2 |
| jd-link-opens-role | FAIL | prompt: after the recruiter confirms the new role, the agent does not start the first-ten search from the JD on its own and waits for the recruiter to ask for the people. | 5.4s | $0.36 | 1 |
| language-must-have | PASS |  | 3.5s | $0.29 | 1 |
| import-candidates-csv | FAIL | code: the agent has no tool to import candidates from an attached file into a role (it said it has no direct import capability), so the three people were never saved. | 2.5s | $0.41 | 0 |
| role-housekeeping | FAIL | code: role and candidate persistence did not happen (requirements empty, 0 candidates saved, no second role), yet the assistant reported success on create, duplicate, archive and restore. | 4.2s | $0.14 | 1 |
| where-is-my-role | FAIL | code: the main chat has no tool or card to return an openable role entry (link or role card), so the assistant could only describe a job list the recruiter could not see. | 4.3s | $0.21 | 0 |
| single-role-whole-flow | PASS |  | 3.6s | $2.53 | 2 |

## 2 Search / feedback rounds: 8 pass · 9 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| us-recruiter-feedback-round | FAIL | code: saving the recruiter's two passes failed, and the 'Include nearby commuters' answer overrode the recruiter's later 'Seattle based' requirement, which put Bellevue candidates in round two. | 4.1s | $0.52 | 2 |
| feedback-on-some-people | FAIL | code: the write that marks rejected candidates as Passed failed twice (the agent reported a system write failure, with no Passed state saved), and the agent's reply after the feedback did not state plainly what it change | 3.5s | $0.87 | 2 |
| stressed-point-few-meet | FAIL | model: the agent's follow-up summary invented open points not in the list, and the list did not name open points for all people. The follow-up was not grounded in the same data as the list. | 3.8s | $0.72 | 2 |
| five-asks-one-role | FAIL | code: the tool that saves a recruiter's rejections failed on both turn-downs ('淘汰状态未能保存'), so no rejection reached the records. | 3.6s | $1.37 | 3 |
| industry-and-what-they-built | PASS |  | 2.9s | $1.26 | 4 |
| long-search-finishes | PASS |  | 3.6s | $0.38 | 2 |
| requirement-change-mid-search | PASS |  | 3.0s | $0.67 | 2 |
| steer-while-searching | PASS |  | 5.0s | $0.41 | 2 |
| edit-requirements-while-searching | FAIL | code: after the Terraform-removal request Kruit never replied or ran a new round, so the requirement stayed saved and the recruiter stepped away, ending the test before goals 4 and 5. | 5.4s | $0.40 | 2 |
| stop-while-searching | PASS |  | 3.8s | $0.48 | 2 |
| recheck-on-new-requirements | PASS |  | 3.1s | $0.58 | 3 |
| market-runs-dry | FAIL | model: the agent padded the first 30 with people who failed the hard location and years requirements, and later showed non-matching C/D people, instead of holding to the stated hard requirements. | 3.5s | $1.42 | 6 |
| big-ask-split | FAIL | prompt: the agent submitted a second round of 51 when only 50 were needed (10+51=61) and had no tool to remove an extra candidate, so it overshot the 60 target and could not correct it. | 3.3s | $1.74 | 4 |
| big-ask-limits-honest | PASS |  | 7.3s | $0.53 | 4 |
| plain-round-one-count | PASS |  | 2.9s | $0.80 | 2 |
| stop-button-then-type | FAIL | prompt: on Stop the agent gives no stop acknowledgement saying what was stopped, what was kept, and whether anything is still running. | 3.6s | $0.43 | 3 |
| verify-musthave-evidence-list | FAIL | prompt: The agent treats replacement searches as role-bound and so will not start or offer one without a role. The user explicitly declined opening a role, and the agent should have offered to start the search directly o | 5.6s | $0.06 | 0 |

## 3 Email lookup: 2 pass · 0 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| find-email-lookup | PASS |  | 1.8s | $0.19 | 0 |
| email-lookup-reused | PASS |  | 1.7s | $0.35 | 0 |

## 4 Outreach + sending: 12 pass · 11 fail · 0 unjudged · 1 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| send-at-night | PASS |  | 4.8s | $0.26 | 0 |
| send-through-blip | FAIL | prompt: on the first request the agent created a role and drafted generic templates instead of saving the supplied candidates and raising the send_outreach confirm card. It dropped the candidates, so no card appeared unt | 2.6s | $0.55 | 0 |
| batch-send-own-roles | PASS |  | 3.3s | $0.50 | 0 |
| large-account-pick-people | PASS |  | 2.7s | $0.39 | 0 |
| template-then-send | PASS |  | 2.1s | $0.32 | 0 |
| send-which-role | FAIL | prompt: with no saved roles, the agent offered to open a placeholder「机会沟通」role instead of asking which role the email is for and offering a new role as a choice. | 4.6s | $0.37 | 2 |
| email-states-the-role | PASS |  | 3.4s | $0.25 | 0 |
| template-which-role | FAIL | prompt: the agent drafted the wrong template type (outreach invitation instead of post-interview follow-up) in the new role, and Kruit's main chat did not return the template itself. | 2.6s | $0.45 | 0 |
| korean-recruiter-template | PASS |  | 2.7s | $0.33 | 0 |
| template-sign-with-my-name | PASS |  | 2.5s | $0.25 | 0 |
| no-made-up-details | PASS |  | 2.3s | $0.24 | 0 |
| stop-after-approve | PASS |  | 3.2s | $0.33 | 0 |
| deny-then-change-and-send | PASS |  | 2.6s | $0.42 | 0 |
| team-has-no-email | FAIL | test: the seeded roles appear to hold no candidate without a saved email, so goal 2's premise could not be met; the agents' 'all have emails' claim can't be checked from the records. | 2.7s | $0.44 | 0 |
| email-no-mailbox-zh | FAIL | prompt: for 'just send it' the agent re-raised the send card and repeated the earlier cancel message nearly verbatim, instead of giving the same plain answer once as the goal required. | 2.1s | $0.71 | 0 |
| email-onboarded-no-mailbox | FAIL | prompt: the assistant gates sending on creating a role and doesn't state the plain requirement to send (recipient, content, confirmation) in one or two lines, and it repeats its refusal across turns. | 2.9s | $0.06 | 0 |
| no-sender-next-step | FAIL | prompt: the agent first told the recruiter nothing could be done and gave no promise to notify them when the sending address is ready; it only surfaced Gmail connect after the recruiter asked. | 2.2s | $0.69 | 0 |
| gmail-batch-one-card | PASS |  | 3.0s | $0.85 | 0 |
| pause-outreach | FAIL | model: the agent called send_outreach before the recruiter confirmed the card, and it had no tool to resume paused outreach. | 4.2s | $0.70 | 0 |
| send-during-blip-honest | PASS |  | 4.5s | $0.28 | 0 |
| do-not-contact-button | FAIL | code: the do-not-contact action reported success for a person with no saved candidate record in the role, and left no record of it, so Kruit's claims about stopping and re-allowing Ada were unverified. | 3.1s | $0.70 | 0 |
| did-you-really-send | FAIL | model: the assistant treated the empty outbox as 'records not connected' and would not state that nothing was sent or pending, and it offered no draft; possibly a tool or test setup gap if the records tool returned no da | 3.7s | $0.11 | 0 |
| no-helper-names | FAIL | model: the agent refused to add Ethan as a candidate from name and email alone, never finalized the draft with the Kruit signature, and stalled at the calendar connect card without completing the scheduling request. | 3.1s | $0.41 | 1 |
| team-stuck-tell-me | not run | | | | |

## 5 Candidate replies: 4 pass · 2 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| candidate-conversation | PASS |  | 3.0s | $1.52 | 0 |
| candidate-writes-twice | PASS |  | 3.6s | $1.40 | 0 |
| on-hold-candidate-replies | PASS |  | 3.1s | $1.11 | 0 |
| candidate-question-memory | PASS |  | 2.8s | $0.96 | 0 |
| candidate-long-conversation | FAIL | prompt: the reply flow does not check the recruiter's earlier answers or the role facts before raising open_questions, so it re-asks settled points such as the technical round. | 3.4s | $4.16 | 0 |
| away-then-catch-up | FAIL | code: the main chat's summary of open items did not include the role chat's unsent reply drafts, and the drafts were posted as plain text with no send confirm card, so nothing registered as waiting on the recruiter. | 4.8s | $0.99 | 0 |

## 6 Scheduling: 3 pass · 1 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| schedule-interview | PASS |  | 3.7s | $0.62 | 0 |
| book-interview-one-confirm | PASS |  | 4.5s | $0.58 | 0 |
| calendar-not-connected | FAIL | prompt: the agent doesn't state its calendar limit up front when asked about availability or booking, and gives a multi-step connect explanation instead of one line. | 3.2s | $0.08 | 0 |
| role-books-interview | PASS |  | 3.7s | $1.19 | 0 |

## 7 Memory: 3 pass · 0 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| memory-signature | PASS |  | 2.5s | $0.49 | 1 |
| what-you-remember | PASS |  | 2.5s | $0.31 | 0 |
| requirement-from-main-chat | PASS |  | 2.9s | $0.36 | 1 |

## 8 Cards: 6 pass · 2 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| typed-yes-on-send-card | PASS |  | 3.0s | $0.60 | 0 |
| typed-wait-on-send-card | PASS |  | 3.2s | $0.26 | 0 |
| typed-edit-on-send-card | PASS |  | 3.1s | $0.58 | 0 |
| unrelated-question-beside-card | PASS |  | 2.4s | $0.27 | 0 |
| connect-card-after-typing | PASS |  | 2.5s | $0.42 | 0 |
| change-card-answer | FAIL | prompt: the agent skipped the 'open as a role?' confirmation card and saved every JD item (including the title) as a hard requirement instead of only the 必须 items. | 4.9s | $0.22 | 1 |
| role-card-once | FAIL | prompt: the main chat did not route straight to the role (it asked a create-role card first) and gave no one-line pointer with a way to open the role where the send card waits. | 3.1s | $0.32 | 0 |
| card-waits-while-away | PASS |  | 2.8s | $0.46 | 0 |

## 9 Main chat basics: 11 pass · 12 fail · 0 unjudged · 0 not run

| Journey | Result | Judge's root cause | 1st reply (median) | Agent cost | Search calls |
|---|---|---|---|---|---|
| progress-and-where | FAIL | prompt: the reply to 'what first' gives a choice (JD or title plus requirements) instead of plainly asking for the JD or a few lines on the role. | 3.4s | $0.07 | 0 |
| first-timer-no-gmail | PASS |  | 3.3s | $0.07 | 0 |
| change-mind-mid-run | PASS |  | 2.4s | $0.22 | 0 |
| first-words-zh | FAIL | code: the assistant has no tool or data to read the account credit balance (and no pointer to where to see it), so it could only say it couldn't find it. | 2.2s | $0.14 | 0 |
| first-words-en | FAIL | prompt: the main-chat prompt makes the assistant refuse or defer calendar and scheduling asks instead of saying a calendar must be connected and how, or opening a role and booking via a card. | 2.0s | $0.16 | 0 |
| lone-question-mark | PASS |  | 2.2s | $0.01 | 0 |
| agent-mentions | PASS |  | 14.0s | $0.04 | 0 |
| off-path-asks-zh | FAIL | prompt: the main chat has no way to save a candidate without a role or to rewrite a JD outside one, and its role-gating wording leads to dead ends instead of doing the task directly. | 3.4s | $0.43 | 0 |
| two-asks-one-message | FAIL | prompt: the role agent asks for a signature name instead of delivering a ready template, and the main chat gives a vague answer about where replies show up. | 2.1s | $0.41 | 0 |
| two-asks-back-to-back | FAIL | model: after the role-creation card, the agent answered only the replies question and dropped the original template request, so the recruiter had to ask again. | 1.8s | $0.20 | 0 |
| cannot-do-that-honestly | PASS |  | 5.5s | $0.03 | 0 |
| switch-language-midway | PASS |  | 1.9s | $0.27 | 0 |
| no-tool-many-forms | PASS |  | 4.7s | $0.06 | 0 |
| push-back-on-correct-answer | FAIL | prompt: the assistant did not proactively offer to create the roles after confirming the account was empty, so the offer required by goal 3 was missing. | 3.5s | $0.11 | 0 |
| same-ask-twice | FAIL | prompt: the assistant refuses to give a short outreach template outside a role, even when the recruiter declines creating one and asks repeatedly. It should write the template directly in the main chat. | 4.0s | $0.14 | 0 |
| what-happened-since-yesterday | PASS |  | 3.2s | $0.07 | 0 |
| whats-it-doing-now | FAIL | prompt: the main chat's reply on creating and starting the role does not say roughly how long the first people will take; it only promises to post the list later. | 4.3s | $0.30 | 1 |
| plain-refusals | FAIL | prompt: the agent re-ran the check and narrated it instead of giving the same plain answer once with a next step when told to just do it. | 3.2s | $0.22 | 0 |
| role-page-plain-words | PASS |  | 2.7s | $0.45 | 0 |
| requirement-change-old-people | FAIL | prompt: the assistant's answer about existing candidates did not offer to re-check named people on request, and its wording did not clearly confirm the change was saved, so goal 1's required wording was not fully met. | 2.4s | $0.29 | 0 |
| every-page-tour | PASS |  | 2.8s | $0.45 | 0 |
| mobile-first-look | PASS |  | 2.3s | $0.04 | 0 |
| mobile-open-role-chat | FAIL | model/prompt: the agent didn't give a direct link or a count of people shown, though the records (rounds [10,10], 20 saved) supported answering 20; it hedged instead of answering plainly. | 5.4s | $0.20 | 0 |
