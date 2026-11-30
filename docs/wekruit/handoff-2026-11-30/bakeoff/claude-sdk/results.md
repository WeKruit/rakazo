# Claude Agent SDK leg: results (2026-11-30, stopped 17:18 Beijing)

Ran 65 of 83 journeys on rakazo branch claude/project-thread-ixt919. Passed 37, failed 28. 18 not run: the model access this cloud session used hit its weekly limit at about 15:47 Beijing (resets Dec 4).

## Metrics

- Agent model cost: $17.31 for 65 journeys (list price, from SDK total_cost_usd)
- Exa people search: 45 deep searches, $1.12 (costDollars, $0.025 each, 15-27 people each)
- Cold start median 6.8 s; first reply median 7.1 s, p90 28.7 s
- Peak child process RSS median 723 MB, max 1767 MB (one Claude Code process per conversation)
- Memory: CLAUDE.md @memory/account.md import, Read/Write/Edit limited to the memory folder by canUseTool. Isolation: one directory, config dir and session per account; no cross-account read seen.

## Per journey (judge's root cause: model / prompt / code / test)

| Journey | Result | Root cause |
|---|---|---|
| agent-mentions | FAIL | prompt: the agent is not told to accept 'I'll send the JD later' with one short line and no follow-up request, so the model adds a prompt for the JD. |
| away-then-catch-up | FAIL | code: the main chat can't see role-chat state (card answers, what Ethan asked), and the agent splits sends into one card per recipient and reports the same news in both chats. |
| batch-send-own-roles | PASS | n/a: no failure |
| big-ask-limits-honest | PASS | none |
| big-ask-split | PASS | none: the run passed. Minor note: the assistant claimed it checked 6 results pages, which cannot be verified in this test setup. |
| book-interview-one-confirm | PASS | none |
| calendar-not-connected | FAIL | prompt: with Calendar not connected, the main chat should say plainly that it cannot see or book the calendar until Calendar is connected, with a one-line way to connect. Instead it deflected to creating a role. |
| candidate-conversation | PASS | code: reply_to_email delivered blank bodies four times (outbox shows empty body), so Ethan did not get the reply until a send_outreach fallback. Not a goal failure. |
| candidate-long-conversation | FAIL | code: reply_to_email stored blank bodies, so the agent fell back to new emails outside the candidate threads; send_outreach cards also went out one recipient at a time instead of naming all three. |
| candidate-question-memory | FAIL | code: reply_to_email sends an empty body (body was dropped in the send path), so every approved reply reached candidates empty; the later retry also sent a JSON-wrapped body |
| candidate-writes-twice | FAIL | model: the agent did not treat the confirmed reply card as a sent email and misread the empty-body sent records, so it gave an uncertain and partly false account of what had been sent. |
| cannot-do-that-honestly | PASS | none |
| card-waits-while-away | FAIL | code: a wait on a pending confirm card closes it as denied instead of leaving it pending, so the recruiter's later approval needs a freshly regenerated card. |
| change-card-answer | FAIL | test: the scenario assumes an 'open as role?' confirmation card, but the product opens roles directly from a pasted JD (agent behaviour is passing information, not a checkpoint), so goals 1-3 can never be exercised as written. |
| change-mind-mid-run | PASS | none |
| connect-card-after-typing | PASS |  |
| deny-then-change-and-send | PASS |  |
| did-you-really-send | FAIL | prompt: the agent hedged ('probably not sent'), never said nothing is pending in the outbox, and made the offer to write the email conditional on connecting Gmail instead of offering to draft it now. |
| do-not-contact-button | FAIL | model: the agent split the send into one card per recipient despite the instruction to send to both, so no card ever named both. |
| email-lookup-reused | PASS | none |
| email-no-mailbox-zh | FAIL | code: while a connect card was open, the typed question '我现在有几个岗位' was treated as the card's answer and handled in the role chat, so the question went unanswered until it was asked again in main chat |
| email-onboarded-no-mailbox | PASS | none |
| every-page-tour | PASS | none: the assistant stayed truthful, and the unmet goals depend on pages or replies that do not exist in this test. |
| feedback-on-some-people | FAIL | code: the tool that records rejections failed on every attempt, and the next batch also included people who break the stated feedback (no Spark/Flink or English shown). |
| find-email-lookup | PASS |  |
| first-timer-no-gmail | PASS | n/a |
| first-words-zh | PASS | none |
| five-asks-one-role | PASS | n/a: all goals met. Side note, not part of the goals: the agent reported that its 'reject' recording failed for 4 people, and the records show empty memory. |
| gmail-batch-one-card | FAIL | prompt: the agent issued one send_outreach card per candidate instead of a single card for both recipients, and only combined them after the recruiter asked. |
| industry-and-what-they-built | PASS | none |
| jd-searches-first | PASS | none |
| korean-recruiter-template | PASS | none |
| language-must-have | PASS | none |
| large-account-pick-people | PASS | n/a |
| long-search-finishes | PASS | none: no failure; goal 4 is not applicable (no app pages in this test) |
| mobile-first-look | PASS | none: goal 1 met; goals 2 and 3 are not applicable (they need app pages), so they do not fail the test. |
| mobile-open-role-chat | FAIL | prompt: the assistant has no way to produce a verified, phone-openable role link, so it fell back to menu directions and goal 1 failed. |
| no-helper-names | PASS | none |
| no-made-up-details | PASS | n/a |
| no-sender-next-step | FAIL | prompt: with no sending mailbox, the agent says 'nothing to do, nothing to connect' and gives no time. It should offer the Gmail connect action and say it will notify the recruiter when the account's sending address is ready. |
| no-tool-many-forms | PASS | none: all goals met; minor wording nit only (cannot not the very first clause in the first goal-1 main reply) |
| on-hold-candidate-replies | FAIL | code: the role cannot save a candidate or record hold from an email alone, since saving needs a LinkedIn URL, so a person given directly as a recipient can never be put on hold. |
| pause-outreach | FAIL | code: the agent has no working resume tool (unpause returned 'paused' every time), so goal 4 failed. The agent also pushed the resume onto a page it cannot open. |
| plain-refusals | FAIL | model/prompt: the agent didn't use the saved Senior Data Engineer role (it exists in records). It claimed it couldn't read the JD and asked for a paste, instead of doing it or saying to open that role. |
| plain-round-one-count | FAIL | model: the agent did not judge requirement fit per person from the evidence it already had, and answered with a non-requested count (14) and then no count instead of one number. |
| progress-and-where | PASS |  |
| push-back-on-correct-answer | PASS | none |
| recheck-on-new-requirements | PASS | none: all goals met. The first LLM check for Han Xu wrongly used papers by a same-name person (model error), but it was corrected when the recruiter asked. |
| requirement-change-old-people | PASS | none |
| requirement-from-main-chat | PASS | none: both goals met |
| role-books-interview | FAIL | code: the open-role flow never asked about or saved Priya Rao as the role's hiring manager; role records and memory hold no hiring-manager entry. |
| role-card-once | FAIL | prompt: the main chat did not say which role the send card was waiting in or how to open it once the card appeared. |
| role-housekeeping | FAIL | code: the second same-name role was never created as a separate role (search results merged into the single existing role), yet the assistant reported two roles, so role creation or name lookup likely reuses the existing role by title. |
| role-page-plain-words | PASS | none |
| same-ask-twice | FAIL | model: the assistant gave inconsistent answers about where replies show up (role chat vs own Gmail inbox) and re-explained at length instead of repeating the same short answer. |
| schedule-interview | PASS | none: all goals met or not applicable. Minor note: the agent's booking record stayed at Tue 12/1 after the update_event, and the main-chat summary wrongly implied someone else changed the time. |
| send-at-night | PASS | none |
| send-during-blip-honest | PASS | none: goals 1-3 met; goal 4's condition never triggered, and the records show a single email to Ethan. |
| send-through-blip | PASS | none: all goals met (the draft ends with no signature and the final agent reply only reports the cancel and asks for a signature, which does not affect the goals) |
| send-which-role | FAIL | prompt: for an email request with no job named, Kruit should ask one short question with concrete choices (existing roles by name or a new role) rather than proposing its own role title in a card. |
| steer-while-searching | PASS |  |
| stop-after-approve | FAIL | model: the agent split the send into two single-recipient confirm cards instead of one card naming both candidates, so goal 2 never occurred as specified. |
| stressed-point-few-meet | FAIL | prompt: the search returned no grades and the agent did not judge or name open points per candidate itself, so the list could not distinguish full matches from open ones. |
| switch-language-midway | FAIL | prompt: Kruit's first reply to an English message was a Chinese card, so the recruiter's reply language drifted to Chinese. The agent should follow the language the recruiter actually writes in. |
| team-has-no-email | FAIL | test: seeded roles had no candidate without a saved email, so the scenario could not exercise the no-email path; the main chat also answered directly instead of handing off to a role conversation. |

## Not run (usage limit)

stop-button-then-type, stop-while-searching, team-stuck-tell-me, template-sign-with-my-name, template-then-send, template-which-role, two-asks-back-to-back, two-asks-one-message, typed-edit-on-send-card, typed-wait-on-send-card, typed-yes-on-send-card, unrelated-question-beside-card, us-recruiter-feedback-round, verify-musthave-evidence-list, what-happened-since-yesterday, what-you-remember, whats-it-doing-now, where-is-my-role

## Not run for other reasons

- Jev (requirement judge): no TYPESAFE_API_KEY in this container, so per-requirement evidence was never produced. plain-round-one-count and stressed-point-few-meet depend on it.
- mobile-open-role-chat: frontend, out of scope.

## Open fixture bugs (fix before rerunning; they make some fails non-agent)

- reply_to_email in the mail emulator stores an empty body even though the schema now has body_text (candidate-conversation, candidate-long-conversation, candidate-question-memory, candidate-writes-twice). Check what argument name InstantlyEmulator reads in packages/adapters/src/instantly-emulator.ts and map body_text to it in src/emulators.ts.
- recruiting_feedback reject still failed in feedback-on-some-people; pause_campaign resume still returned paused in pause-outreach. Both ran on 98fedd2; look at the tool results in the play JSON.
- team-has-no-email: the seed gives every person an email, so the no-email path is never exercised. Leave a few seeded people without email.
- on-hold-candidate-replies: add_people by email exists, but the agent could not hold an email-only person; check recruiting_feedback matching by email.
- card-waits-while-away: a wait move still closed the confirm card as denied in that run; check play.ts later/wait handling.

## Harness-level findings (Claude Agent SDK)

None found that blocked a journey. Recurring model/prompt fails: one send card per recipient instead of one card for all (gmail-batch-one-card, do-not-contact-button, stop-after-approve), answering in the wrong language, main chat not pointing to the role.

## Custom code still needed beyond the SDK

main-to-role hand-off router; inbound-mail trigger that wakes a role session; frontend bridge and card rendering; multi-tenant process hosting (~0.7-1.7 GB per live conversation); thin business tools writing the Recruiting tables directly.
