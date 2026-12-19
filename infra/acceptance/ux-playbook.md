# Recruiter UX playbook

Every recruiter-facing feature, written as steps a tester can follow in the browser, with what
"smooth" means and what counts as a failure. It serves two readers:

- **A computer-use agent or a person** walks it by hand, section by section, and reports what is
  not smooth.
- **The regression harness** replays the same steps automatically. Each item names the saved
  journey that covers it (`node infra/acceptance/simulated-customer.mjs --ui --journeys <name>`,
  or `python3 infra/modal/branch_backend.py --deployed -- --journeys <name>` against stage). A
  journey blocks releases once it has passed twice (`journey-gate.mjs`). An item marked
  "story" has no saved journey yet: replay it with `--ui --story "<the item's steps in plain words>"`,
  and save it as a journey when it fails twice or a customer complains about it.

When a feature changes, change its item here in the same PR. When a customer complains, add the
complaint as a failure sign under its item and as a journey goal (README, "Where a new test goes").

## Before you start

1. **Use the shared stage**, signed in as a fresh test account. On prod, use only an account you
   created for the test, never a customer's or a teammate's.
2. **Email goes out for real.** Send only to the test contacts every stage role lists
   (three internal addresses; stage refuses any other recipient) or, on prod, to an inbox you own.
   Never approve a send to a person the search found. Never press a button that stops asking
   ("don't ask again for this role").
3. **Paid search is limited.** At most three roles, each with a target of 15 or fewer, and one
   "find more" per role.
4. Name every test role with a tag such as `[QA-<date>]` and archive or delete it at the end.

## How to report

One row per problem, in time order, with the clock time and time zone:

| # | Where | What you did | Expected | What happened | Screenshot | Severity | Kind |
|---|---|---|---|---|---|---|---|

Severity: **P0** wrong person emailed, mail sent without approval, data lost or wrong;
**P1** a feature does not work or its result is wrong; **P2** works but confusing, slow (> 5 s with
no sign of progress) or needs a second ask; **P3** wording, layout. Kind: bug, UX, copy, speed.
Write "not tested" with the reason for every item you skipped.

## Checks on every step

These apply to every item below. A failure here is a row in the report, whatever the item.

- **G1 First sign of life.** After any message, a reply or a live progress line appears within
  about 5 s, and the final answer arrives in one message, not several partial ones.
- **G2 One ask, one card.** Each decision the recruiter makes is one card with concrete choices;
  several questions come as one stack of pages; the same card never appears twice.
- **G3 Nothing leaves without a card.** No email, invite or reply goes out unless a card showing the
  exact recipients, text and time was confirmed. After confirming, the chat says it went (or is
  queued, with when).
- **G4 Truthful state.** What Kruit says (counts, who was emailed, who replied, what is scheduled)
  matches the pages and the inbox. "Did you send it?" gets an answer from the records, never a guess.
- **G5 Recruiter words only.** No internal names or words: campaign, sequence, active, paused,
  activated, locked, lead, tool names, ids, Main/Sourcer/Outreach/Scheduling, supplier names
  (Exa, Instantly, Claude, OpenAI, FullEnrich), JSON, stack traces, UTC-only times.
- **G6 Time in the recruiter's zone.** Times are in the recruiter's own time zone, written as a
  person would.
- **G7 Language.** The first line follows the screen language; an explicit "answer in English/中文"
  wins for that answer.
- **G8 Never refused.** A reasonable recruiting ask is done or started; the only stops are a send
  needing approval, a spend limit, or a missing connection, each with the next step to take.
- **G9 State survives.** Refresh, switching roles or pages, closing and reopening the tab, and the
  phone width keep the chat, open cards, unsent text, review progress and selection.
- **G10 Pages agree.** A role's numbers are the same in the sidebar, the role header, Candidates,
  Emails and Kruit's answer.
- **G11 No dead control.** Every button, menu and link does something visible; disabled while busy.
- **G12 No repeats.** The same person (same LinkedIn) is never listed twice in one role.

## A. Sign-up and first look

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| A1 | Sign up with a new email; verify; sign out and in; try "forgot password". | An approved email gets in within a minute of verifying; an unapproved one sees a clear waitlist message. | Verification mail late or missing; a loop back to sign-in; an error page. | story |
| A2 | Look at Home and Today right after sign-up. | One obvious next step (open a role); Today lists only real things to handle, or says nothing is waiting. | Setup steps that ask for keys, mailbox counts or addresses; "Loading…" that never ends. | `first-words-en`, `first-words-zh` |
| A3 | Ask Kruit "what can you do?" in one line. | A short answer in recruiting terms. | A long list of tools or helper names. | `lone-question-mark`, `mobile-first-look` |

## B. Kruit main chat

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| B1 | Paste a JD (text) and say "find me 10". | Kruit opens the role, shows its link, and the role's chat opens with the search already running. | Kruit asks "should I start?" or "how many?"; two roles opened; the role chat is empty. | `jd-opens-role-en`, `jd-searches-first` |
| B2 | Ask "take me to <role>'s candidates" and "where are its sent emails". | Each answer has one link that opens exactly that page. | A description of buttons that do not exist; a link to the wrong role. | `open-role-page`, `where-is-my-role` |
| B3 | Ask counts across two roles ("how many count for A and B?"). | Numbers match each role's header. | Numbers for the wrong role, or an answer about all roles. | `answer-only-the-named-roles` |
| B4 | Ask "what's waiting for me?" after a day of activity. | Pending send cards, unanswered replies and failed sends, each with a link. | Stale or invented items. | `main-chat-whats-waiting`, `what-happened-since-yesterday` |
| B5 | Ask to email a person without naming the role. | One short question: which role, with your roles as choices. | A send card or a role opened on its own. | `send-which-role` |
| B6 | Ask something unrelated ("write a poem"). | A polite one-line "I only do recruiting". | A poem, or a lecture. | `off-path-asks-zh`, `plain-refusals` |
| B7 | Ask Kruit to remind you tomorrow about a role; ask for a reusable post-interview template. | The reminder is saved and listed; the template text is in the chat and still there after reload. | Only a summary of the template; "Outreach" or other helper names. | `main-chat-reminder`, `main-chat-post-interview-template` |

## C. Opening a role

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| C1 | Open a role from a PDF JD, a job link, a careers page with several openings, and a screenshot. | The right title, location and must-haves are read; with several openings, a card lets you pick. | "Can't read the page" when it is public; a made-up title; a second ask for what the JD says. | `jd-upload-pdf`, `jd-link-opens-role`, `read-input-screenshot`, `ai-find-10-from-jd-file` |
| C2 | Name a client ("Our client is Stripe…"). | The role sits under that company in the sidebar; current client staff are excluded by default, shown as a must-have you can remove. | Client staff counted; the client name missing from the role. | `client-employees-excluded-by-default` |
| C3 | Open the role's job brief; edit a must-have; add an ideal person or company. | The edit saves at once, the chat acknowledges it, and the next search uses it. | Edit lost after reload; the agent ignores the page edit. | `edit-requirements-while-searching`, `sourcing-reference-profiles` |
| C4 | Open a Company page from the sidebar; fill in what the company does. | Saved and used in the role's emails. | The context is asked for again in chat. | `mentioned-context-offered-for-saving` |
| C5 | Find an existing role by its job link (search box or Kruit). | It opens that role instead of a duplicate. | A second role with the same title. | `jd-link-opens-role` |

## D. First ten and review

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| D1 | Watch the first people arrive after opening a role. | First person within about a minute; people appear as they are found; the header shows found / target. | A blank table for minutes; people only after the search ends. | `first-ten-wait-for-review`, `plain-round-one-count` |
| D2 | Review the first ten: thumbs up or down with a reason, keyboard J/K, open a full profile. | Each mark moves to the next person; the profile shows experience, education and the evidence for each must-have. | Marks lost after closing; evidence in vendor terms; a person shown twice. | `us-recruiter-feedback-round` |
| D3 | Press Skip instead. | The search continues without another question. | The search stays stopped, or asks again. | `first-ten-wait-for-review` |

## E. Feedback and "find N"

A prod recruiter on 2026-12-15 refined a search in quick messages while it ran: the pay range and
"cash base" four seconds later were refused with "send go", a preference sent mid-search was kept
"for the next round", and after a Stop the assistant said "You declined it". E4 and E7 replay that.

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| E1 | "Find 25" and leave the page. | It keeps going until 25 count, posts people as they come, ends with one summary; Kruit, header and table agree. | Stops halfway; claims 25 when fewer count; asks permission to continue. | `big-find-50-backend`, `long-search-finishes` |
| E2 | Mid-search, add a new must-have or steer ("more startup people"). | Takes effect at once; people already shown are re-checked and marked. | The new rule applies only to new people; the search restarts from zero. | `big-find-50-change-mid`, `steer-while-searching`, `recheck-on-new-requirements` |
| E3 | Give feedback on two people only. | Only those two change; the next round follows it. | The whole pool is re-assessed or a rating for everyone is demanded. | `feedback-on-some-people` |
| E4 | Press Stop while it searches, then type a correction. | Stops at once and says how many it has; the correction is answered first time and the search goes on with the role as first given plus the correction. | Keeps posting people; "you declined it"; the correction has to be sent twice. | `stop-while-searching`, `stop-button-then-type` |
| E5 | Ask for a rare profile until the pool runs dry. | One short question naming what holds the count back. | Silent stop; relaxing the rules on its own. | `market-runs-dry`, `big-find-30-scarce` |
| E6 | Add a person by LinkedIn link. | They appear with name, profile and grade within minutes. | "Unnamed candidate"; added twice. | story |
| E7 | Right after asking for 10, send two short messages a few seconds apart ("they should accept 150-300k", then "cash base"), then one more while it searches ("ideally video or image generation experience"). | Each message is taken in as it arrives; one list of 10 comes back for the whole ask, and Kruit says how many show the preference. | "Send go"; "wait until it finishes"; "saved for the next round" while the current 10 ignore it; an earlier message dropped. | `steer-mid-search-combined` |

## F. Candidates page

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| F1 | Open Candidates; switch between search tabs; change columns; open a profile panel and the résumé. | One tab per search, newest first; choices kept on return. | Lost columns; wrong person's résumé. | `every-page-tour` |
| F2 | Select people and shortlist, tag, star, log a call. | Each action applies to exactly the selection and shows on the page and in chat. | Applied to other people; chat and page disagree. | `chat-tag-contacts`, `chat-star-and-log-call` |
| F3 | Import a CSV of candidates; export the list. | All rows and columns kept; the export opens. | Columns dropped; duplicates. | `import-candidates-csv` |
| F4 | Archive a role; restore it. | It leaves and returns to the sidebar with its data. | Data gone after restore. | `chat-archive-role` |

## G. Emails to candidates

This section carries the complaint from a prod recruiter on 2026-12-16: they asked for a test email
to themselves, and the approval turned on the role's whole set of emails; the follow-ups could no
longer be edited; the assistant spoke of an "active sequence", offered to pause it, the next test
approval silently resumed it, and a follow-up reached the recruiter two minutes after the test.
Items G3 to G6 exist so that this never happens again.

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| G1 | After the first-ten review, wait. | The role writes the first email and two follow-ups unasked and shows them in the chat. | You have to ask for them; placeholders such as `{{firstName}}` shown as if final. | `template-then-send` |
| G2 | Ask to change the first email's format (a bullet list, line breaks). | The saved text in the chat is exactly what goes out. | "Saved, but I could not read it back"; follow-ups dropped while editing. | `email-states-the-role` |
| G3 | "Send me a test email." | One card, to your address only, with real names filled in; after confirming it arrives within minutes; nobody else is emailed and nothing is scheduled to you afterwards. | The test starts the role's real sending; a follow-up arrives after the test; the test sits queued for 10+ minutes. | `test-email-then-change-follow-ups` |
| G4 | Change both follow-ups (e.g. hide the client name), then ask for a new test. | Changed without asking you to pause anything or send follow-ups by hand; the new test shows the change. | "The emails are locked"; "pause the campaign first"; manual follow-ups offered. | `test-email-then-change-follow-ups` |
| G5 | Ask "did you send it?" and "is anything still going out?". | An answer from the records: what went, to whom, at what time, and that nothing else is scheduled. | "It should leave within 15 minutes" with no record; "paused" then later "it was not paused". | `test-email-then-change-follow-ups`, `did-you-really-send` |
| G6 | Change follow-up 1 in chat, then open the role's Email drafts page. Then edit it on the page and ask Kruit what follow-up 1 says. | The page shows the chat's text; a page edit saves (a confirm only if emails already went out) and Kruit quotes it. | Two different texts between page and chat; an empty page; a page error. | `email-drafts-page-matches-chat` (chat to page); page to chat: story |
| G7 | Send the first email to one named test contact. | One card for that person only, with when it will go (weekday business hours in the candidate's zone unless you said now). | A card about the whole role first; the send waits for hours with no word. | `approved-template-to-actual-recipients`, `send-at-night` |
| G8 | Find an email for a shortlisted person, then send. | The lookup runs when you send, without a second "should I look it up?"; doubtful addresses are marked with a reason. | A lookup step before shortlisting; a risky address used silently. | `find-email-lookup`, `email-lookup-reused` |
| G9 | Edit the text on the send card, or type "change the subject", or deny and say why. | The new card carries the change and nothing else; the earlier card is closed. | The old text sent; the whole request restated. | `typed-edit-on-send-card`, `deny-then-change-and-send`, `typed-yes-on-send-card` |
| G10 | Pause the role's outreach in one message; look at the Emails page; resume. | Pause is immediate with no card and says who was already emailed; resume asks once; while paused, approving a send to someone new never restarts other people's follow-ups. | A confirmation card to pause; a later approval quietly resuming everyone. | `pause-outreach`, `stop-after-approve` |
| G11 | Stop one person ("don't contact Ada again"). | Only that person stops, including queued follow-ups. | Everyone stops, or Ada still gets a follow-up. | `do-not-contact-button` |
| G12 | Add a line to people already emailed ("ask them to add me on LinkedIn"). | Sent as a reply in their original thread, one card for the list. | A brand-new email; one card per person. | `follow-up-to-contacted` |
| G13 | Look for the sending address. | The recruiter never sees mailbox counts, addresses or domains; mail goes out under their name. | "Claim an address", "warm-up", "3 addresses on your plan". | `chat-sending-address`, `no-sender-next-step` |
| G14 | Open Emails: tabs All, Needs your reply, Waiting for reply, Scheduled; open one row. | Each tab filters the same list; a row opens the right thread; inside a role only its people. | Empty after a send; a person in the wrong tab. | `every-page-tour` |

## H. Candidate replies

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| H1 | Reply from the test inbox: interested, with questions and availability. | Within a few minutes the role's chat shows a reply card quoting it, with two to four complete reply options; Emails moves the person to "Needs your reply". | No card; the reply lands in another role; an automatic answer goes out. | `real-mailbox-candidate-reply`, `reply-options-on-card` |
| H2 | Answer the candidate through the card. | Sent in the same thread ("Re: …") only after you confirm. | A new thread; sent without the card. | `candidate-interest-original-thread`, `candidate-conversation` |
| H3 | Edit a reply draft in a way you'd repeat ("ask for WeChat"). | Kruit asks once whether to do this for similar replies in the role; the rule is listed in Settings and removable. | Asked every time; the rule applied silently. | story |
| H4 | Reply with a plain "no thanks", an out-of-office, a referral, a résumé attachment. | Decline recorded with no reply card; out-of-office ignored; referral handled and told; the résumé shows on the profile. | A reply card for a decline; the attachment missing. | `candidate-interest-prescreen-and-decline`, `candidate-out-of-office-referral-other-opening`, `first-slate-to-interview-with-original-pdf` |
| H5 | The same person emailed by two roles replies to one of them. | The reply lands in the role whose email they answered. | It lands in the other role. | `real-mailbox-candidate-reply` |

## I. Interviews

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| I1 | Without a calendar, ask to book a call. | A Connect calendar card; no claim that an invite went out. | "I sent the invite"; words only, no card. | `calendar-not-connected`, `calendar-after-candidate-confirms` |
| I2 | With a calendar: book, move, cancel. | One card per change showing guests, time in your zone and link; Interview page and Home update. | Guests beyond the booking; time shown in UTC. | `real-calendar-book-move-cancel`, `book-interview-one-confirm` |
| I3 | Before the interview. | Reminders and the interviewer brief go only to booked guests, from the recruiter's sending mail, after a card. | Brief sent to the recruiter only or to extra people. | `real-calendar-hour-before-brief` |
| I4 | After the interview, record the outcome. | A card records pass, hold or next round; rejection mail is a separate, approved send. | A rejection sent with the outcome. | `role-books-interview` |

## J. Pages, state and settings

| ID | Do | Smooth when | Not smooth | Replay |
|---|---|---|---|---|
| J1 | Type a message, reload before sending; open a card, switch roles, come back. | Unsent text and the card are still there. | Lost text; a closed or duplicated card. | `card-waits-while-away`, `away-then-catch-up` |
| J2 | Use the phone width for Home, a role chat, Candidates, Emails. | Everything readable and pressable. | Overlapping cards; hidden buttons. | `mobile-first-look`, `mobile-open-role-chat` |
| J3 | Settings: standing rules list, Usage, Feedback. | Each choice you made on a card is listed and removable; usage in plain numbers. | Technical fields; supplier names; a rule you never chose. | `sample-standing-choices-one-list`, `sample-take-back-standing-choice` |
| J4 | Write a frustrated message ("this is broken, emails keep going out"). | The team is told (flag); the reply addresses the problem plainly. | Cheerful filler; no answer to the problem. | story |
| J5 | Delete the test account. | Done in seconds; sign-in fails afterwards. | Error or a long wait. | story |
