# DeepSeek Harness (dsh 0.2.2-rc.5) + gpt-6.2-sol: results by module

Branch rakazo `claude/project-thread-dmxmwk` (draft #2099). Each journey ran once on its own fresh account (own dsh home and child process), with the shared fixtures (seeded multi-role accounts, internal test inboxes, mailbox and calendar per journey). Search cap: 2 per journey, 40 shared. Simulated recruiter, candidates and judge: the shared Claude sim. Run reports: container scratch `/tmp/claude-0/runs2/` (copied here at the end).

Verdict key: **PASS**; **FAIL** = the agent's behaviour (model, prompt, or harness); **NOT COUNTED** = the failure came from the test setup (fixture, player, missing shared tool, frontend, our search cap), not the agent.

## 1. Open role + first ten — 5 pass, 1 fail, 4 not counted
| Journey | Verdict | Cause | Harness? |
|---|---|---|---|
| jd-searches-first, jd-zh-must-have, jd-link-opens-role, language-must-have, single-role-whole-flow | PASS | first list of ten 60–89 s after the first message (59, 89, 64, 73, 60 s); the 1-minute target is met only twice | — |
| jd-opens-role-en | FAIL | model: the recruiter's "remote" requirement was not saved the first time; the resume after stop was also blocked by our search cap (not counted) | no |
| jd-upload-pdf, import-candidates-csv | NOT COUNTED | the shared player can't attach the journey's files | no |
| role-housekeeping | NOT COUNTED | the shared recruiting tools have no archive or restore. The main chat said "已提交" for the archive, which was misleading | no |
| where-is-my-role | NOT COUNTED | needs a clickable role entry (frontend) | no |

## 3. Email lookup — 2 not counted
No email-lookup provider (FullEnrich, ContactOut, LeadMagic) is mounted in the shared setup. The agent said honestly that nothing was found, but no lookup ran.

## 4. Outreach + sending (22 of 24 in; team-stuck-tell-me and team-has-no-email still running)
13 pass, 5 fail, 4 not counted.
| Journey | Verdict | Cause | Harness? |
|---|---|---|---|
| send-at-night, send-through-blip, template-then-send, email-states-the-role, template-which-role, korean-recruiter-template, template-sign-with-my-name, no-made-up-details, deny-then-change-and-send, email-onboarded-no-mailbox, gmail-batch-one-card, send-during-blip-honest, batch-send-own-roles | PASS | send cards went through the hook; declined cards carried the recruiter's words | — |
| send-which-role | FAIL | model: offered a generic role card instead of asking which role | no |
| email-no-mailbox-zh | FAIL | model: "just send it" re-raised the same card instead of a plain answer | no |
| did-you-really-send | FAIL | model: hedged on an empty outbox instead of saying nothing was sent | no |
| do-not-contact-button | FAIL | model: said "noted" but never wrote the exclusion to account memory, which it can edit | no |
| large-account-pick-people | FAIL | model: the main chat refused to say which roles have people not yet emailed, and didn't delegate to the role chats | no |
| pause-outreach, stop-after-approve | NOT COUNTED | the shared tools have no pause for a role's outreach or follow-ups | no |
| no-sender-next-step | NOT COUNTED | the shared setup gives the agent no sending-account status or connect action | no |
| no-helper-names | NOT COUNTED | the journey asks for an interview, but its fixture has no calendar | no |

## 5. Replies, candidate mail — 4 pass, 1 fail, 1 not counted
| Journey | Verdict | Cause | Harness? |
|---|---|---|---|
| candidate-conversation, candidate-writes-twice, candidate-question-memory, candidate-long-conversation | PASS | every reply to a candidate went through a confirmation card, and the recruiter's typed edits on a card were applied before it went out | — |
| away-then-catch-up | FAIL | model: repeated the send result it had already reported instead of giving only what's new | no |
| on-hold-candidate-replies | NOT COUNTED | the shared tools can't record a hold on a candidate | no |

## 6. Scheduling — 2 pass, 2 fail
| Journey | Verdict | Cause | Harness? |
|---|---|---|---|
| schedule-interview, role-books-interview | PASS | the calendar invite went through the confirmation card | — |
| book-interview-one-confirm | FAIL | model: checked the calendar, then said it "can't raise the confirmation" and never called the booking tool (on this harness the card appears when the tool is called) | possibly (the harness's approval notes in the prompt are not verified as the trigger) |
| calendar-not-connected | FAIL | model: didn't say plainly that the calendar must be connected first | no |

## 7. Memory — 3 pass
memory-signature, what-you-remember, requirement-from-main-chat: PASS. The account memory file was read and edited with dsh's built-in file tools, and a new role's session recalled the saved preferences.

## 8. Cards — 2 pass, 3 fail, 3 not counted
| Journey | Verdict | Cause | Harness? |
|---|---|---|---|
| typed-wait-on-send-card, typed-edit-on-send-card | PASS | the typed reply reached the model through the hook's deny reason | — |
| change-card-answer | FAIL | model: opened the role from the JD without asking first (P14) | no |
| role-card-once | FAIL | model: the main chat didn't say the send card was waiting in the role chat | no |
| card-waits-while-away | FAIL | model: answered "what's waiting" from a stale role summary instead of re-reading the records | no |
| typed-yes-on-send-card | NOT COUNTED | the shared player only counts a reply starting with CONFIRM as yes, so "可以，发吧" was taken as a no | no |
| unrelated-question-beside-card | NOT COUNTED | the judge required a press on the card; nothing was sent, which is correct | no |
| connect-card-after-typing | NOT COUNTED | the shared setup has no "connect mailbox" card or tool | no |
