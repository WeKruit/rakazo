# Gate by module (stage 0b995140, simulated-journeys.mjs; 97 journeys + 10 ui checks)

SIM = needs the emulated candidate mailbox/calendar → `pnpm sim:branch --search --web -- --journeys …`. Everything else plays on staging (`simulated-customer.mjs --journeys …`) on its own admin1 sim copy (account: batch / mailbox / onboarded as the journey says). paid = starts a people search (watch the ≤$10/day search limit).

## 1. Open role + first ten (10)
staging: jd-opens-role-en,jd-searches-first,jd-zh-must-have,jd-upload-pdf,jd-link-opens-role,language-must-have,import-candidates-csv,role-housekeeping,where-is-my-role
(paid: all except import-candidates-csv, where-is-my-role)
sim:branch: single-role-whole-flow

## 2. Search / feedback rounds (17)
staging: us-recruiter-feedback-round,feedback-on-some-people,stressed-point-few-meet,five-asks-one-role,industry-and-what-they-built,long-search-finishes,requirement-change-mid-search,steer-while-searching,edit-requirements-while-searching,stop-while-searching,recheck-on-new-requirements,market-runs-dry,big-ask-split,big-ask-limits-honest,plain-round-one-count,stop-button-then-type,verify-musthave-evidence-list
(paid: all except verify-musthave-evidence-list)
sim:branch: —

## 3. Email lookup (2)
staging: find-email-lookup,email-lookup-reused (paid; lookups are off on sim copies → these need a lookup-enabled test account, else report "not run")
sim:branch: —

## 4. Outreach + sending (24)
staging: send-at-night,send-through-blip,batch-send-own-roles,large-account-pick-people,template-then-send,send-which-role,email-states-the-role,template-which-role,korean-recruiter-template,template-sign-with-my-name,no-made-up-details,stop-after-approve,deny-then-change-and-send,team-has-no-email,email-no-mailbox-zh,email-onboarded-no-mailbox,no-sender-next-step,gmail-batch-one-card,pause-outreach,send-during-blip-honest,do-not-contact-button,did-you-really-send,no-helper-names,team-stuck-tell-me
sim:branch: —

## 5. Replies — candidate mail (6)
staging: —
sim:branch: candidate-conversation,candidate-writes-twice,on-hold-candidate-replies,candidate-question-memory,candidate-long-conversation,away-then-catch-up

## 6. Scheduling (4)
staging: schedule-interview,book-interview-one-confirm,calendar-not-connected
sim:branch: role-books-interview

## 7. Memory (3)
staging: memory-signature,what-you-remember,requirement-from-main-chat
sim:branch: —

## 8. Cards (8)
staging: typed-yes-on-send-card,typed-wait-on-send-card,typed-edit-on-send-card,unrelated-question-beside-card,connect-card-after-typing,change-card-answer,role-card-once,card-waits-while-away
(paid: change-card-answer)
sim:branch: —

## 9. Main chat / conversation basics (23)
staging: progress-and-where,first-timer-no-gmail,change-mind-mid-run,first-words-zh,first-words-en,lone-question-mark,agent-mentions,off-path-asks-zh,two-asks-one-message,two-asks-back-to-back,cannot-do-that-honestly,switch-language-midway,no-tool-many-forms,push-back-on-correct-answer,same-ask-twice,what-happened-since-yesterday,whats-it-doing-now,plain-refusals,role-page-plain-words,requirement-change-old-people,every-page-tour,mobile-first-look,mobile-open-role-chat
(paid: whats-it-doing-now)
sim:branch: —

## 10. UI (ui-regressions.mjs checks, 10)
staging: ids,twochats,greeting,reminder,dock,multi,people,aftercard,onemail,title

Totals: staging 89 journeys + 10 ui checks; sim:branch 8 journeys.
