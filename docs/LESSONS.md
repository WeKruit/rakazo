# Lessons

- Exercise CSV import and direct registration in both orders. Verify that the role, account directory, email record and prior feedback agree on identity, while ambiguous shared addresses remain separate.

- Wire first-party identity status through the authentication client and exercise the RPC with distinct authentication and actor clients. A single shared test client can conceal missing permissions on production auth tables.

- Test recipient restrictions at the delivery provider, including all pages of a campaign, automatic copies, and existing calendar guests. Verify the policy on the environment that actually serves the shared staging hostname.

- Classify failed simulator and reviewer commands at the process boundary. A missing actor turn leaves the product journey untested and must keep the release gate closed.

- Measure the signed-in home greeting independently of its analytics drill-down. Loading the drill-down should start when the recruiter opens it.

- Exercise full-message replies and selected-text replies separately. Put decisive text past the old cutoff and check the receiving agent’s input, including tool results replayed from storage.

- Check the receiving agent’s input against the original forwarded message, including the end of the body, source thread and attachment references. A delivery receipt alone only verifies transport.

- Test document intake with the role identity only in the attachment. Providing the title in chat can hide a reviewer that never received the document.

- Verify the native message receipt when a router opens a staffed role. The new role, its saved brief, and a ready SDK peer all precede delivery of the recruiting assignment.
- Give a simulated recruiter separate labeled fields for independently answerable decisions. Preserve an unanswered field and never manufacture an answer for another candidate.

- A failed read of the current recipients cannot establish that an approved email changed. Interrupt the connector immediately after approval, restore it, and verify exactly one provider submission under the original approval. Repeat with the draft edited during the outage and verify zero sends.

- Open a candidate reply card while its SDK tool is still running and try the actual Send control. The role's pending card and its intended effect already accept an approval at that point. Verify the resulting provider receipt on the original thread.
- Compare the identity from role Results with the key accepted by the decision writer. A recruiter-provided recipient with a real outreach receipt must support the same role-scoped hold and resume as a sourced person.

- A completed mail archive can still be unreachable in the role. Reopen the same email-only candidate from the recruiter’s directory and check the original résumé and preferred contact in the drawer.

- Verify explicit sourcing exclusions again when collecting provider results. Keep the original response intact, and match the excluded profile identity so another person with the same name can still qualify.
- A model-authored email establishes who wrote the words. To test autonomous correspondence, also record who chose the timing, recipient, original message and whether to answer at all.

- A configured language service passed its setup probe while incoming Exa results skipped it. Trace the original person, current requirement and provider evidence through the production worker to the actual recruiter count. Replay two workers and a partial provider reply.
- The short role form discarded the evidence method, so an old assertion could qualify someone without a language check. Preserve the method when authoring a brief and invalidate it when the requirement changes. Distinguish an outstanding check with original text from a genuine sourcing shortfall before spending again.
- Updating the runtime correspondence skill left the distributable plugin behind. Compare the shipped plugin with all approved product skill bodies whenever either changes.

- A design gave an account maintainer control over personal skills. Each user manages their own reusable procedures and preferences. Apply upstream maintenance and release review to externally sourced or product-wide skills.

- The candidate directory and inbox rewrote Exa's grade into a recommendation. Render the grade from the original record and use the provider's own grade vocabulary for filtering.
- Refreshing only the newest mail drafts left older loaded approvals outside the read. Refresh all displayed pages after a message update and verify the visible outcome across a disconnected Inbox tab and the approving role tab.
- An Inbox tab kept showing a pending card after reconnecting without a replayed event. Connect the shared query client to browser focus and network changes, then reopen an older approval whose state changed while the recruiter was offline.
- A delivery attempt left a paid search result stranded when the role model stopped. Save the provider’s evidence against the original request, track its delivery until publication, and verify the saved and shared counts separately after the recruiter returns.
- A CRM-linked role showed current search progress in navigation but omitted it from Results. Open the actual bound role at desktop and mobile widths and compare both views against the same request.
- A follow-up roster was published without its spreadsheet. Download the artifact from that exact message after calibration, compare its rows to the people newly presented and replay the publishing call to verify it reuses the file.
- Refreshing Inbox temporarily discarded the open conversation during an interruption. Keep its identity scoped to the same account, role, mail source and message selection while fetching a new version. Remove the previous read immediately on access denial.

- A recruiter could approve the profile after seeing nine people. Validate the size of the calibration sample when publishing it and when accepting it. The verified count answers a separate question and can be zero even after ten people have been presented.
- A field-path requirement hid the provider's own confirmed findings. Preserve the provider's score, explanation and citation scope together. An attributed row-level source can accompany explicit findings on that person.
- A simulated recruiter rejected a prescreen requested by an approved role policy because the reviewer never received the policy. Give the evaluator the exact source the product saw before asking it to verify a factual claim.
- Returning from Results to the same role can change the query string without changing the pathname. Verify that the role composer appears before the simulated recruiter types.
- A profile opened in a second tab while the browser evaluator kept describing the first. Record each link destination the browser actually opened and distinguish visiting that link from verifying its contents.
- Calendar browser tests reported an unknown API call after the app began subscribing to space updates. Exercise the current subscription contract in the fixture while keeping unknown calls visible.
- The old acceptance reader treated two grade labels as the qualified count. Read the same request progress as the role page and verify it against the original per-person findings.
- Two jobs could spend the same remaining account balance. Reserve once at dispatch and settle the original reservation against the provider's final cost.
- Stopping between provider submission and scheduling its first check left a job running or stuck. Check the saved stop status at collection and resume the original run when the recruiter restarts it.

One line per miss: what happened, then the rule that prevents it. Read before starting work; add a
line after a false "done", a reverted fix, a correction from the maintainer, or the same bug twice.
Keep it public-safe (no names, accounts or customer data) and under about 40 lines: merge a lesson
that repeats into the existing line instead of adding another.

- A test runner re-read every conversation every few seconds and used up the shared daily request
  quota, taking staging and production down. **Wait on the live updates the app uses; never poll.**
- One scenario got several instruction PRs in a row and still failed, each adding a sentence and a
  pinned test. **Reproduce it as an eval, fix the mechanism, and change wording last (AGENTS.md
  standard 4).**
- Instruction sentences were pinned in a 1,600-line unit test; the maintainer deleted it and a thread
  restored it eight minutes later. **A maintainer's decision stays made; ask before reversing it.
  Behaviour is checked by journeys and evals, not by pinning sentences.**
- Results were reported as passed when the run had not happened or had hit environment errors.
  **"Not run" is not a pass; claim only what a run in this session shows.**
- A one-off account-copy script broke three different ways on three runs. **Extend the shared tool
  and its tests instead of writing a new script per need.**
- A whole shared file was reformatted in a feature PR and collided with other threads. **Format only
  the lines you changed.**
- New code kept going into one 20,000-line file. **Add a focused module and call it.**
- The simulated customer reported every page as 15 s, a "missing" Word attachment and a phone send
  failure; all three were the harness (network idle never comes with a live stream, a filename filter,
  Enter on a touch screen); later "stuck loading" pages were a snapshot taken on an unrecognised loading
  line, and "unsigned" emails came from a placeholder account name; a "card with no button" was a text
  transcript that never listed any card's buttons. **Before routing an eval finding,
  check the harness could have produced it: read the page's own wording and the account's setup.**
- A scrubbed account copy rewrote emails but kept real LinkedIn URLs, so a simulated batch send let
  Kruit look up six real people's addresses and add them to a draft campaign. **A test copy keeps no
  enrichable identity and has paid lookups turned off; the harness refuses to play if one is on.**
- A new `--mechanism` replay picked a paid journey because it bypassed the paid filter; it was stopped
  before any search. **Every new way to select tests keeps the paid and send gates of the old ones.**
- Four instruction PRs for one feedback round still left the recruiter seeing nine people while a
  different ten were recorded: the chat list and the round record checked repeats differently. **Read
  the run's events before rewording; when two tools judge the same thing, give them one rule.**
- After a pooler failover a worker's database sessions went half-open and twenty jobs, a recruiter's
  search among them, waited with no error and no log for good. **Every network wait gets a
  client-side bound just past the server's own limit, so a lost reply fails instead of hanging.**
- A fix that dropped a new role's copied message from the language decision, so a later
  message in the main conversation could win, also removed the only words the role's first turn
  had, and four new-role checks asked Chinese recruiters in English. **When you exclude a source
  from a decision, test the case where it was the only source, not just the case it overruled.**
- A first-line change let the quick reply carry the answer and told the main answer not to
  repeat it; when nothing was left to add the answer came out empty and the runtime posted
  "No response. Try again.", and the line parroted the prompt's example fact into every reply.
  **When one step may now finish another's job, test the case where the second has nothing left
  to say, and never put a concrete fact in a prompt example the model can copy.**
- Two fixes told the answer to continue from the separate quick first line instead of
  repeating it; the next gate still showed every turn as a line and then an answer saying it
  again. **Two writers of one reply repeat each other: make them one message (the answer takes
  the line's place) instead of instructing one about the other.**
- A judge summary said a wrong-name email "was queued"; it had read a card the customer denied, and the report relayed it to the user as sent. Before reporting a send fault, read the transcript and the records for which card was approved; the judge ties send claims to the approved card and the records only.
- One role ran 18 paid deeper searches in a row that each found nobody (about $10), because the
  prompt said a short target is "never a reason to stop early" and nothing in code counted
  results. **Every paid loop gets a stop in code on what it returned, not a sentence in a prompt.**
- 2026-11-15: a thread branch reused after squash merges was merged with `-X ours`, which brought back a hunk another PR had removed and broke the stage type check. Merge an old thread branch with `-s ours` and typecheck after the merge, before pushing.
- The round check counted a requirement as "new since the last round" by when it was saved, and
  the brief is saved seconds after round one, so every brief field (base pay included) looked new
  and round two came up five short. **Date a requirement by when the person said it, not when the
  record was written.**
- The staging container died at its memory limit twice in a day with only a dozen runs: the worker
  held 2.5 GB with a 0.65 GB JavaScript heap, freed native memory glibc never returned. **Measure
  resident size against the heap before blaming load or buying memory.**
- 2026-11-15 — "#6 and #8 are off, find me more like the rest" was recorded as accepting the
  calibration round, so the next people skipped the round check and the Reviewer. **A message that
  turns some of the round down is feedback for the next round, not acceptance of this one.**
- The worker's startup account walk redid every account on every boot and was cut off by each
  deploy, logging thousands of pool errors as staging accumulated test accounts. **A backfill
  runs once per change, records where it got, and stops with the process.**
- A guard against pasting an email again (#1366) read 「直接贴那一封」 as no request to see it,
  so Kruit described the email instead of pasting it. **A guard that withholds content lists
  every way the recruiter asks to see it, and its test includes the words from the gate.**
- The Connect card took three reply-level fixes before the cause showed: typing past it closed
  the card. **When a card misbehaves twice, check what closes or reopens it before changing
  the replies around it.**
- 2026-11-15 — `corrects: true` was added for recruiter swaps and later reused to mark the
  Reviewer's checked round. The team then used it to slip round-1 people back in and to skip the
  check. **An escape flag has one owner: key a bypass on who is calling (the run), not on an
  argument the model can set.**
- 2026-11-15 — "Find 20" saved 64, then 41, then 29. Each fix capped one call, but four searches
  sent together each saw an empty role (saves are async), and a guard read the role id from the
  thread loaded before the run saved the role. **A limit on a total is checked and reserved in
  one step at the shared boundary, and in-run state is read fresh, not from the run's snapshot.**
- 11-15: #1381 held rounds after feedback, but the round's first picks and streamed round arguments still reached chat before the hold, so the recruiter saw two lists. Rule: a hold on showing something covers every path that posts it (streams, early picks), not only the final record.
- 11-15: the held round waited six minutes because steered follow-ups kept its turn open, and its checked version took a new round number. Rule: once work is handed to a background step, end the turn that handed it off, and a replacement nobody saw takes the original's place rather than a new number.
- 11-15: a long search's 19 people were never scored: one mistyped link refused the Reviewer's whole save with a message that named nobody, and the unsaved turn parked grading with nothing scheduled to try again. Rule: a refusal names the exact rows to fix and matches what it safely can; any wait a background step sets schedules its own wake-up.
- 11-15: #1424 moved the recruiter's follow-ups out of the held turn into a new turn, which ran before the check and wrote the held round out. Rule: a hold applies to every turn until the check lands, not only the turn that set it.
- 11-15: #1430 read the held round once at turn start and matched only profile links, so a turn already running when a teammate held the round summarized its grades by name. Rule: read shared state when you act on it, not when the turn begins, and match what the recruiter would recognize (names), not one format.
- 11-15: The judge still told new roles to ask before searching after the product moved to search-first, so it vetoed correct replies as "asked again" and blocked prod. Rule: when a product decision changes the expected behaviour, update the judge's rule in the same hour and re-grade saved plays with `--calibrate` before the next gate.
- 11-15: The people cap was fixed three times for one journey (#1404, #1409, then this): a run reserved nothing, a finished search held its share 30 s too long, and the plain web search skipped the cap while save_search still saved its people. Rule: **a limit covers every tool path whose output it counts, and a reservation lasts exactly until that output is counted**; list those paths from the save side, not from the tool you first saw.
- 11-15: Two squash merges (#1398, #1414) carried another session's Claude-Session link, copied from a neighbouring commit message. Rule: take commit attribution from this session's own instructions, never from git log or another PR.
- 11-16: One judge reading vetoed the same one-off-email reply as "repeat" while its own note said it was not one, and re-grading the same transcript flipped verdicts between runs, so gates failed on judge noise. Rule: a release-gating LLM judge writes its reasoning before its labels and votes across several readings; check a judge change with `--calibrate` on labelled plays, not one rerun.
- 11-16: A held round was guarded on the Reviewer's side only, so the lead handed it to the Reviewer as a chat turn, a later turn recorded round 3 over it, and its check gave up after six minutes behind other turns; round 2 was never shown. Rule: **a state that waits for one actor guards every other actor's path that could replace or block it**, and its retry lasts as long as the wait itself.
- 11-16: The checked round replaced only people graded Partial, so people whose profiles never showed a must-have (Promising/Uncertain) were shown as checked; a blind full-profile judge passed 4 of 10 in such a round. Rule: **a check passes only what it saw proven**; "not shown" on a must-have is a miss to replace, kept only when no proven replacement exists.
- 11-16: Five guards (#1424–#1462) patched one held-round failure each, because the round's state was inferred from which run's nonce recorded it plus a time window. Rule: **state that decides who may act is stored and changed by conditional updates**, never re-derived from the history of who touched it; a new guard on inferred state is the cue to store it.
- 11-16: #1467 narrowed "a round would be held" to "the latest round is shown", so attempts made while a round was still being checked streamed their picks into chat before the save refused them, and the recruiter saw six people twice. Rule: **when a stored state replaces an inferred one, list every reader of the old answer and check what each does in the new in-between states**, not only the writer.
- 11-16: d6afae8d play 2: a round finished grading at 04:50 but was never shown. The turn-end guard kept re-starting the lead's refused turns (8 autocontinues), and a handoff guard that checked only bot_id let two chat handoffs to the Reviewer through by name. Together they kept the thread busy until the hold expired. Rule: **a guard on an action covers every way of naming its target**, and an automatic retry stops when the work it would retry is waiting on someone else.
- 11-16: The simulated recruiter wrote 「拿到候选人我第一步该做什么」 (reads as "after I have candidates") for the goal "how to get candidates", and the judge failed Kruit for answering the literal question; two judge-wording fixes did not move the verdict. Rule: when a play fails on the customer's own ambiguous words, fix the simulator's phrasing, not the judge.
- 11-16: Three batch-account plays started side by side in one account's main chat (9e15e896), so each judge scored replies meant for the others, and "还没有候选人的回复" was flagged a dead end although it answered the question. Rule: **plays that share one fixture account run one at a time, enforced by the harness**, and a rule check reads "nothing yet" as a state, not a refusal.
- 11-16: Every brief field the recruiter stated became a hard requirement for the Reviewer, including the pay range and office days, which no profile shows; every person was "unknown" on them, nobody could be Strong, and each checked round turned into a full swap. Rule: **a requirement on a person must be something a profile can show**; terms the job offers are not graded on candidates.
- 11-16: The checked-round swap told the lead to fill misfits from saved people "not checked yet" or a fresh search, so seven checked Promising people were swapped for unchecked ones in a 2–3 minute turn. Rule: **a check only ever replaces checked people with people the same check passed**; with none, keep the closest checked ones.
- 11-16 feedback-round edb7834f: "not kwang, not the amazon ones, get 4 more" reached the role's lead quoted in a handoff, which the named-people check never read, so a round of additions was recorded and the turned-down people stayed unreviewed. A check on the recruiter's words reads every block that carries them (typed or handed in), and people are named by name, number or company.
- 11-16 gate 4a731582: a filter that dropped a reply's repeated opening line also dropped a revised email's Subject line. Rule: **a filter that removes repeated text never touches the deliverable itself**.
- 11-16 honest-limits 8a002815: when a record was empty the card said nothing ("no roles" was just missing), so on push-back Kruit apologised and called its correct answer unverifiable. Rule: **a record the agent answers from states none as a definite none**, not by leaving the line out.
- 11-16: A day of my own guard pushes and tool refusals (round-owed push, named-people refusal, a how-to sentence) each fixed one play and the next play failed somewhere else; the failures were hand-offs between agents. Fix the single agent's own search and review path first; delete a rule layer rather than add one.
- 11-16: #1542 let the main chat run people searches with no role to save them in; feedback-round fell to 4 (nothing saved, checked or kept, a snippet's employer stated as fact), and a 2-sample lead was reported to the user as a win before 5 samples showed none. Rule: before moving work into a conversation, check every record that work writes reads that conversation's binding; report a version comparison only at 5 samples or more.
- 2026-11-16: feedback the lead never saved ("senior only, 6+ years") was missing from the next round's check, so the list ignored it. The Reviewer reads the recruiter's own words since the first round, not only what an agent chose to save.
- 2026-11-16: a main-chat turn that waited on a slow tool resumed as a background run, and every feedback save its hand-off led to was refused as if it came from nobody. Checks that ask which message a run acts for read its original trigger, not its current lane.
- 2026-11-16: our own brief checklist told the agent to propose an experience maximum and a six-month tenure rule, so a recruiter who said only "6+ yrs" got a graded-down, short round 2. Rule: a role brief holds only what the JD or the recruiter said; a default that changes who passes is a product decision, never something the agent writes into the brief.
- 2026-11-20: #1579 was merged on green unit shards without running `pnpm check:standard`; its Development standard check was red (a module deletion read as a rewrite). Rule: run check:standard with the PR body before every merge, and give a deletion its Standard-Exception line.
- 2026-11-20: the people cap read "再找5个" (#1582) but then refused "再来5个" as done, twice: each wording fix left the next phrasing broken. Rule: **a cap ends with the request it came from** (a message written once its number was reached is new), never by matching how the next ask is worded.
- 2026-11-20: the plain web search held its share of the people cap until a save_search the agent never called (#1413), so every later search for the role was refused and the 2 people shown were never saved. Rule: **a hold never waits on a step the agent may skip**; save the output on the server as it returns, then release.
- 2026-11-20: two x5 branch sets for the main-chat job card (#1596) never ran the changed path (the play opened its role with start_role, then answered the team's card in the role chat), so 10 plays measured nothing. Rule: **before scoring a play set, check one transcript or the card shows the changed path ran**; a play that misses it is "not run", not a score.
- 2026-11-20: #1586 uncapped any ask made after the earlier number was met, and the parser read no number under 10, so "再来5个" saved 26. Rule: **when removing a limit for a case, check the parser that feeds it reads that case**; a small asked number is still the request.
- 2026-11-20: #1607 was merged with its unit shards red (I read the run's result after merging), breaking 9 db tests on stage. Rule: **read the CI conclusion before the merge call, in the same command, and stop on anything but success**.
- 2026-11-20: four cap/marking fixes moved feedback-on-some-people from 18/50 to 16/50 because 3 of 5 runs opened a new empty role for each feedback message, so turned-down people came back and Results showed the new role. Rule: **before fixing what a play reports, check the work ran in the place you fixed** (same role, same records).
- 2026-11-20: the people cap read the main chat hand-in only when it ended with "Kruit's brief:", but with round one open it ends with "Kruit's note", so "再来5个" was invisible and the first "先找10个" refused every search. Rule: **a format written in one place is parsed by one exported function next to its writer**, never by a second regex.
- 2026-11-20: I fixed a repeated language question by adding words ("工作语言") to the regex that decides whether a JD settled a fact; the coordinator rejected it as ad hoc (#1624 closed). Rule: **when code decides what the recruiter meant, delete that judgement and give the model the words, instead of growing the keyword list**.
- 2026-11-20: the people-count parser took the first 2–4 digit count in a message, so a count the recruiter quoted back ("你说有14个？", "7个和23个哪个对") became the ask twice in one day, and "再来5个" gave rounds of 10. Rule: **a number is the ask only when an asking verb sits right before it; any other count may be quoted back** (#1633).
- 2026-11-20: Turned-down people named or numbered in a round were saved only as round direction (no keys), so Results never marked them. Rule: a save that marks no one says so in its result and gives the keys to mark with.
- 2026-11-20: A candidate turn-down sent expectedRevision instead of expectedRoleRevision was refused three times with the same args, and Kruit still said it was recorded. Rule: when a misnamed field has only one possible meaning, the server reads it that way instead of refusing.
- 2026-11-24: Two size claims about the grading code went to the maintainer unverified: "65k characters of prompt" (a regex that mostly matched code) and "about 600 lines removable by waiting in-turn" (the in-turn wait already existed). Rule: **measure what the model actually receives by rendering the prompt, and read the call sites before estimating what a change removes.**
- 2026-11-24: To stop asks ending half done, the server was given the ask's state (a progress line in tool results, an end-of-turn check, a re-check hold on corrected rounds) and completion fell from about two in three asks to about two in five; the maintainer's standing rule was that agents keep their own work state in their memory and rules. The Reviewer was also told to open each LinkedIn page, which nobody asked for and which failed four times in five without any record. Rule: **work state and flow live in the agent's own memory and instructions; server code is only for timeouts, deadlocks, agent hand-offs and hooks. Before claiming another harness "already does it", open its source and cite the file.**
- 2026-11-24: A new way of checking people (helpers the lead starts itself) was played while the old server-run check was still live, so both ran and four plays said nothing. Rule: **before any play, read the whole path the change touches, including the old mechanism still switched on, read the records of plays already done, and write the expected cause and result; play only then.**
- 2026-11-24: A rule said "helpers check people" while the search result's own next-step text still said "pick the ten yourself", and a list shown early was later recorded as a round, so the same people went out twice. Rule: when a rule changes who does a step, change every tool text that names that step in the same commit, and show one list through one path.
- 2026-11-25: A brief change marked every earlier Reviewer grade stale (需要重新评估) and sorted it last, so after one loosened requirement Results hid all 123 graded people. The user decided grades are never redone. Rule: a saved grade stays the person's grade; a requirement change never relabels or reorders it.
- 2026-11-26: Round one judged people on five fixed kinds of requirement (place, years, title, skills, kind of work) because the role had no saved requirements yet, so whatever else a recruiter stressed had no line, and our own formula turned those verdicts into grades. The maintainer had already ruled that everything derived from the recruiter's needs follows their words and that only the search service grades. Rule: **when a check needs a list, the list comes from what the recruiter said (save it earlier if it is not saved yet), never from code; and a second source of grades is a decision to ask for, not a fallback to add**.
- 2026-11-26: A required language had its own pipeline (word lists, a city-to-language guess, a separate check), and behind it the first ten were checked the moment a search returned, on the role as it stood before the same step's brief save: a play stored 80 checks that judged only the place. Deleting the special pipeline exposed it. Rule: **a requirement never gets its own code path; when a special case is removed, play the case it covered and read the stored verdicts, not the chat, before merging.**
- 2026-11-26: The role card cut the saved requirements to 500 characters, so a role with many requirements put only the first few in front of the agent and nothing said the rest were dropped. Rule: text that carries the recruiter's requirements is never shortened by a character limit; if something truly cannot fit, say what was left out.
- 2026-11-26: Three causes were reported without reading the evidence: a "45-second cap" blamed on the search service (its agent run is long-running and returns "still running" to be read again), a simulated recruiter's turn-down blamed on a "scripted line" (it is a model reading our list, which quoted one job's length as if it were the person's experience), and a first round built as search plus a separate grading run when the plan was one search that finds and grades. Rule: before naming a cause, read the stored request and result or the code and quote it, otherwise say "not checked"; never blame a vendor, the model or a test without that; before building a flow, compare it with the plan and with the simplest use of the existing piece.
- 2026-11-26: Fixes landed one symptom at a time: the judge read the full profile only for quick-search rows, people saved before the role's requirements were never judged, the in-process app had no profile reader, and the count was retyped by the agent from its note. Rule: fix the cause in every place the same data flows (every source of people, every composition root, every sentence that states the number), and let the server write any number the recruiter is measured by.
- 2026-11-26: The quality check stopped grading weeks ago, but its bot, tools, run path, screen states and acceptance checks stayed, and removing them in slices left each slice incomplete and the rest still misleading readers. Rule: when a mechanism is retired, list every place that names it (crew defaults, tools, prompts, runs, screens, tests, data on existing accounts) and remove them all in one change, saying plainly what stays and why.
- 2026-11-26: A fixed 「收到，马上处理。」 was posted on every message so the reply felt fast, then replaced by the answer; when the answer was a card it was not replaced, and the gate failed on it for ten builds while each fix added another rule about when the line is replaced. The maintainer wants Kruit to reply like a person. Rule: **nothing the recruiter reads is a canned line or a copied example; the model writes every reply in its own words, and a mechanism that needs exceptions for when to hide its own text is deleted, not patched.**
- 2026-11-26: Code kept deciding which stage a role was in (fixed thresholds of 10 and 100 saved people), showed it as a badge, put it on the agent's role card and added a saved-people count to the budget-stop reply, long after the rule became "no code manages state" and "one count". Rule: when a principle forbids a mechanism, remove the mechanism with its column, screen and server-written text in one change; a retired decision is never left running because a screen still shows it.
- 2026-11-26: Retiring the Reviewer archived the bot but left it a member of the Kruit conversation; a new role copies that conversation's members, so on staging every role open on an existing account failed as "not found". The branch play passed because it runs on a new account that never had a Reviewer. Rule: a change that alters existing accounts' data is checked on an account that has the old data (a unit test of the upgrade at least), and removing a member means removing its memberships, not only archiving it.
- 2026-11-26: Removing the retired research-provider writers passed type check and the unit run, yet left 66 tests in `recruiting.postgres.test.ts` calling functions that no longer existed: that file is outside the package's type check and the unit run skips every `*.postgres.test.ts`. Rule: **after deleting or renaming an exported database function, grep every test file for its name (not only what the type check covers) and run the Postgres files that touch that domain on a local database before merging**; "unit tests pass" does not cover them.
- 2026-11-26: List rows showed the brief's field key before a requirement; the first fix recognised a key by its spelling (words joined by underscores), so "experience:" and "location:" still showed on staging. Rule: when a value's origin is known in the data (here the requirement's id names its field), use that, never a guess from how the text looks.
- 2026-11-26: Renaming the saved-person field from `autumn` to `sourced` rewrote the two tables that store the key but missed `recruiting_inbox_messages.person`, a stored copy of the same object; its strict reader refused every old row and the Inbox page failed to load on staging. Unit tests and the branch play passed because both start from an empty database. Rule: **before renaming a field or key format of a contract object, grep for every place the object is written to the database as JSON (`JSON.stringify`, `Json` columns) and migrate each one; check the change on a database that holds rows written by the old code.**
- 2026-11-26: Tool lists were cached per account per worker for ten minutes, so most runs listed four outside servers again (about 1 s); three patches followed (an 8-minute background re-list, a warm job per new account, dropping the mail tools for a turn when their list took over 1 s), and the last one changed the tool set between turns and voided the prompt cache. Rule: key a cache by what decides its content (the deployment key, not the account) and serve the last copy while refreshing it, before adding timers or budgets around it.
- 2026-11-26: The branch harness could never press Send on a reply draft or answer a card in its own words, and no simulated candidate ever wrote back, so no play reached a candidate's reply and the reply-side gaps (no wake, a reply filed under another campaign refused) stayed hidden. Rule: **a harness path that never succeeds hides every gap behind it: when a play ends earlier than the journey, fix the harness first.**
- 2026-11-26: A sweep found about 70 places where code matched words in a recruiter's, candidate's or the agent's own text to decide something (open a role, skip a card, pick a role, count people); each was added to make one failed conversation pass and the next wording broke it. Rule: **code never reads words: human-written text goes to the model, which passes a structured field, and code checks the field (P9); `check:standard` refuses a new word pattern in product code.**
- 2026-11-26: Removing the grade gate on later rounds let people a quick search returned without a grade fill every later round, so no deep search ran and staging showed everyone as not rated; a web test that pinned the removed placeholder also went red on stage because only two of the page's test files were run. Rule: when a guard is deleted, name what now does its job and play the path it guarded before merging; when a shared component changes, run its whole folder's tests.
- 2026-11-26: With the fixed "ask for 1.5 times" number gone, the agent asked each deep search for only the two people still missing, each run returned zero to three, and a round took three waves. Rule: when a number is removed from an instruction, keep the fact it stood for (a run costs the same for two people as for fifteen) so the agent can still decide well.
- 2026-11-26: #1819 added a `run.findMany` read to run setup and fixed the two adapter fixtures it broke, but only the adapter tests were run, so the testkit executor fixture went red on stage. Rule: **when run setup or another shared executor path gains a query, grep every package for `createRunExecutor` and run those test files too.**
- 2026-11-26: A first send from a mailbox that could not send was told to the recruiter as on its way: the mail service's state was read before the draft was started, when it reports only that it is a draft, and the turn report called every confirmed campaign send "sent". Rule: **say what a send did from a read taken after the send, and report a campaign send as started, waiting or held, never as sent.**
- 2026-11-26: The reply wake shipped for roles only and on a five-minute sweep, so in branch plays a reply to a send from the main conversation woke nobody and a second reply that landed while the first was being handled waited until the recruiter asked. Rule: **a hook that notices outside events covers every place the product sends from (role, main conversation, Gmail), and re-checks as soon as the conversation it would wake is free, not one sweep later.**
- 2026-11-26: The open Results page stayed on the old head count through a whole search: the stream filter that keeps a delegated or background run's steps off the transcript also dropped its "people saved" events, and the bug was first read as a slow or broken page refresh. Rule: a filter for what the transcript shows must not drop events other panels refresh on; reproduce a stale panel by checking whether the event reaches the client before changing client refresh code.
- 2026-11-27: A gap fix removed the "only one calendar connection" rule to let plays book on Google Calendar, overturning a decision the maintainer had made in #720. Rule: **before removing a rule, find why it exists (git blame, the PR that added it); a rule the maintainer decided is changed only with their OK.**
- 2026-11-27: Google Calendar booking was added as its own direct path beside the reviewed Cal.com scheduling plan, so it never read the candidate's offered times or the extra guests, and an email claimed an invite before any booking. Rule: **a second provider for a capability goes behind the route that capability already has; never a parallel route.**
- 2026-11-27: Removing the direct calendar create (#1843) also refused the approved plan booking when it came back after its card, because an approved call replays as that same calendar call; every booking in the next play stalled after "approve". Rule: **before refusing a tool call, trace every path that produces it, including the replay of an approved card, and test that path.**
- 2026-11-27: Three changes that made the person's grade come from the judge's per-requirement levels were merged on unit tests alone; the next plays swung between 2 and 7 out of 10, because those levels are near a coin flip between "strong" and "partly" and almost nobody counted as a fit. Rule: **a change to what the agent or the recruiter sees is merged only after a branch play that exercised the changed path; say so honestly when the play did not reach it.**
- 2026-11-27: The server wrote "Meets M of N requirements" under each listed person; the tally did not follow the search's grade and recruiters turned people down on it. Rule: **a number derived from the judge's levels is a second grade: show which requirements a profile leaves open, never a count or share of them.**
- 2026-11-27: The hand-off that ends the main chat's turn (#1877) first returned Pi's `terminate` and showed the raw tool result to the recruiter as the reply: every terminating tool before it was a pause, and the runtime printed a non-assistant last message as the answer. Rule: **before using a harness mechanism in a new way, trace how our runtime handles its result end to end (what is shown, what errors), and play it once before calling it done.**
- 2026-11-27: The simulated recruiter was told a Connect card was "a sign-in you cannot do here", so it argued instead of pressing it, and every booking after a Connect card went untested while plays scored the role on a recruiter no real user would be. Rule: **the simulated customer does what a real one does with every card (presses Connect, signs in where the test can, and ends the play honestly where it cannot), never role-plays a test limit.**
- 2026-11-27: About thirty PRs in one day each removed or reworded one code-written hint ("tell the recruiter in one line", "call X again", "show its people here") after a play failed on it, while about a hundred others like it stayed in tool results, wakes and per-turn notes, so the next play failed on the next one. Rule: **code-written text the model reads states facts only; how to act lives in instructions and skills; when one such hint is found, sweep the whole class in one change** (Development standard 7).
- 2026-11-27: The main chat handed "3 more" to an older role of the same title, and the cause was first reported as an oldest-first role list read from the code; the staging events showed no list was read at all, and the real cause was a working-state line keyed on `roleId` while delegate_to_role passes `role_id`, so it never fired. Rule: **ask for the run's tool calls (the release thread's read-only lookup) before naming a cause to the maintainer; a cause read only from code is said as "not checked".**
- 2026-11-27: One sentence added to handoff_to_bot ("the recruiter's newest words are put first for you…") made a role's lead hand its first ten to the Sourcer instead of searching itself, so rounds took an extra hop and came in pieces; it merged on unit tests and main-chat plays only. Rule: **a change to any tool text the role agents read is played on its branch with a role-side journey (fosp) before it merges, not after deploy.**
- 2026-11-27: Several main-chat fixes merged to stage with "Eval: not run" because the scope was approved, and two of them needed follow-ups that a branch play would have shown. Rule: **an approved scope allows merging without asking, not without the eval; reproduce the failure first, play the branch with `pnpm sim:branch`, then merge.**
- 2026-11-28: The main chat could hand work only to a role conversation, so on a new account a request for a follow-up email template opened a role named after the template (nightly 11-28); its instruction even sent "a template, or an email to someone in no role" to start_role. Rule: **a hand-off goes to the agent that owns the task (a child job, as Workloop and Claude Code do it), never to a domain record created to hold it; open a role only for a role**.
- 2026-11-28: On the branch backend every recruiter message after the first got no reply: the in-memory job queue ignored `serialKey`, so two `session.drive` jobs owned one conversation at once (same worker id, so the second took the lease) and the live operation lost its tools; unit and Postgres suites all passed. Rule: **a stand-in for a production mechanism (queue, lease, store) keeps the same ordering and ownership guarantees, and a runtime change is not done until a branch play has sent a second message in the same conversation.**
- 2026-11-28: A diagnosis read "an email to someone in no role goes to Outreach" as a gap and proposed routing sends outside a role; the maintainer corrected it: a send that cannot go out outside a role is right, and the fix is to ask which role. Rule: **a send always belongs to a role; when the words leave the role unclear, ask which one with concrete choices, never route a send around the role**.
- 2026-11-28: the main chat's rules changed (all work belongs to a role, ask which role, ask before opening one) but the simulated customer's judging rules still said "a template needs no role question", so half a replay scored the new right behaviour as wrong. When a product rule changes, grep the judge (`simulated-customer.mjs`) and every journey goal for the old rule in the same change (P10).
- 2026-11-29: To stop a role opening after the recruiter declined, delegate_work's new_role was made to cite the recruiter's words; the model kept citing the card's question instead of the answer, the open was refused, and it asked "open it?" again three times until the recruiter lost patience (five-asks, industry, real-search plays). The free plays had passed because their roles open from typed words. Rule: **a check that can refuse the recruiter's own yes is a new way for work to stop; play it on every path that reaches it (typed words, card answers, wakes) before merging, and do not guard a model judgment with a citation the model can still fill wrongly.**
- 2026-11-29: The same night, the citation guard was replaced by a card check: delegate_work's confirmed opening needed an ask_user card the model had marked with opens_role; the model asked without the mark, every confirmed opening was refused, and it asked again (send-which-role, korean-recruiter-template, one-off-email). Rule: **structure a guard reads must be written by the harness, not by the model it guards (the tool's own confirmation card, as send cards are), or it fails the same way the model's judgement does.**
- 2026-11-29: #1898 reached stage with 9 failing web shell tests: the pre-merge unit run covered adapters, core, db, contracts and api but not `apps/web`, and the New role panel's create call had changed; the release's full suite stopped the deploy. Rule: **the pre-merge unit run covers every package the diff touches, web included, run from the repository root as the release does.**
- 11-29: #1898's session hosts never released a worker slot when idle (the idle check ran while its own delivery pass was pending), so after about 50 conversations staging stopped replying; branch plays use an unlimited in-memory queue and could not show it. A host or job that holds a slot needs a test that it lets go.
- 2026-11-29: #1909 changed which accounts may send from the recruiter's own Gmail and ran only the sender's own test file; a Gmail send test still expected the old refusal and stopped the next deploy. Rule: **when a rule changes, search the tests for every place that asserts the old behaviour (here: grep the refusal's words) and run them before merging.**
- 2026-11-29: Card-answer turns were added to the scripted real-user suite although `infra/acceptance/README.md` says it is being folded into the simulated customer and not extended. Rule: **read the acceptance README before adding a test case; live journeys go only to the simulated customer.**
- 2026-11-29: Every deploy SIGKILLed the worker 8 s after SIGTERM while session hosts need 45 s to quiesce, and Graphile's open-source worker keeps a killed worker's job and queue locks for four hours, so a recruiter's queue stayed stuck after each deploy. Rule: **a platform's stop budget must exceed the drain it interrupts, and a queue whose locks outlive their worker needs a reclaim on start (Graphile forceUnlockWorkers for known-dead workers).**
- 2026-11-29: A run cut by a deploy resumed on the new worker, but its tools answered "This turn has ended." and its reply was never posted: the driver set a resumed run up only on Pi's `run_resume`, which Pi emits only when a deferred response is polled, not for a run restored from storage. Unit tests replayed the crash without the driver's bookkeeping. Rule: **before relying on a harness event, read where the harness emits it; a restart test must check the user sees the reply, not only that the lane finished.**
- 2026-11-29: #1913 removed the per-session queue lock because "the session lease already serializes", but the lease re-granted itself to the same owner and the owner was the process pid, so a second drive in the same worker took over a live generation three times on staging. Rule: **before removing a guard because another one covers it, read the other guard's grant condition and test the exact case the removed guard stopped (two owners in one process).**
- 2026-11-29: #1904 made the lease renewal wait for the delivery pass before its idle check; a pass that took long stopped the heartbeat, the lease lapsed mid-generation, another owner took the session and Pi settled the live request as interrupted, about once a minute (jd-en role: 113 s to a first reply, then no first ten). Rule: **a heartbeat waits on nothing but its own write; any other check runs beside it.**
- 2026-11-29: A role's 1,380-token brief took 114 s to land: Pi commits every streamed frame as its own storage commit, one after another, and ours cost an interactive transaction (four round trips, ~84 ms on staging) each. Pi's own storages are in-memory and local files, where that is free. Rule: **when a harness commits per event, measure our storage's cost per commit against the event rate before blaming the model.**
- 2026-11-29: #1906 made the scripted real-user scenarios press "Yes, open it" on the open-role card, a scripted answer where the user wants a recruiter that decides; the user: the test recruiter is always an agent, never a script. Rule: **a conversation test is a simulated-customer journey; give the model the exact words to type when the wording matters, never a scripted message or card press.**
- 11-29: a role-opening guard read an enum the model filled itself (`opens_because`), so a question about data sources opened a role. A recruiter decision is gated by the harness's own approval card (paused tool call, the tap is its result), never by a field the model writes.
- 11-29: three stopped searches stayed "running" for 30 min with no error logged anywhere, because Pi turns a failed event listener into a handler_error event and nothing logged it. Every isolated failure a harness reports as an event is logged where the events are received.
- 11-29: #1921 merged an unescaped quote into simulated-journeys.mjs while Actions was disabled, and every simulated-customer run failed to load. Without CI, run `node --check` on each changed .mjs/.js file (and load the module) before merging.
- 11-29: the open-role card was shown three times in one conversation, because a message typed while it waited left the paused call reading "Waiting for approval." and the agent asked again. A message typed while a card waits answers it (Claude Code permission prompt), so no paused call outlives the conversation moving on.
- 11-29: card presses the paused call could not take were refused with 409 "no longer awaiting an answer" (12 in one gate), so the recruiter's choice never reached the agent. A card press or typed reply is information: it always reaches the agent (as the paused call's result, else as their words); only a secret card refuses chat text.
- 11-29: four journeys failed because the test recruiter typed the open-role button's Chinese label under the card (it was offered only answer_card with the English labels), so the role never opened. A harness change to how cards are answered also says, in the test recruiter's card listing, which move presses which button.
- 11-29: a typed "开岗位" under the open-role card never opened the role, because an approval can only run on a press, and a fix special to new_role (#1935) was reverted. Internal decisions are questions (ask_user), whose answer, pressed or typed, is the paused call's result; an approval is only for an outside send.
- 11-29: the main chat repeated every template, draft and status the role had just posted in its own conversation, so the recruiter read each answer twice. The role's conversation is where its answer lives; the main chat says in one line what was done, with the role's card.
- 11-29: after the move to Pi the agent got no current date (current-time.ts was called only by auto-review), so "Tuesday" became 11-30 and February 2026 in bookings. When replacing a runtime, list every per-turn fact the old one gave the model and check each still reaches it.
- 11-29: an audit counted mechanisms per capability and missed hand-off paths that had one mechanism each but behaved unlike the harness (no job record, a hop counter, a false "the user has not seen it", cards copied into the parent), so they were found one test at a time. Audit a layer by diffing each path's behaviour against Workloop and Claude Code, with file:line on both sides, before fixing any of it.
- 11-29: "Stop keeps the paid people" passed its unit test for weeks while Postgres would have refused it: the save completed its effect only `where run.status = running`, and the test mock of `updateMany` ignored the where filter. Rule: **a mock of a conditional write applies the same filter the database would, or the test cannot show the condition.**
- 11-29: the move from the executor's run path to Pi sessions kept computing the memory index, role context, screen-language note, waiting cards, attached-file reads and routine probe in run setup, but none of them reached the model any more (only the tool request was handed over), and no test noticed. When a path moves, test that each fact is in what the model reads, not that it is computed.
- 11-29: #1959 merged with its PostgreSQL suites marked "not run (no database)", although PostgreSQL 16 was installed in the container; 30 recruiting tests then failed on stage because decisions cited the run's first message instead of the recruiter's newest card answer. Rule: **before writing "not run" for a database suite, check for a local PostgreSQL (`/usr/lib/postgresql/*/bin`) and run the `*.postgres.test.ts` files the diff touches.**
- 11-29: a formatter run expanded objects across two files other threads edit (prettier is not this repo's formatter). Format only with `pnpm exec biome format` on the lines you changed, and never reformat a shared file such as executor.ts.
- 11-30: two long data migrations ran inside the 120 s container boot; prisma was killed (and once the pooler's statement_timeout cancelled a backfill) after the SQL committed, the ledger kept a failed row and every later boot crash-looped on P3009. Rule: **migrations run once in the release step (`infra/modal/migrate.py`) with no short timeout; a migration that may run long starts with `SET statement_timeout = 0;` (the session pooler drops a URL's startup `options`, so `options=-c statement_timeout=0` does nothing there); a container only checks `prisma migrate status`; a long backfill is batched or idempotent.**
- 11-30: a staging release waited its whole 30-minute gap on "active: unknown" because the app was stopped and the run check reads through a container; and production was about to run 13 backfills without `SET statement_timeout`, the same shape that crash-looped staging. Rule: **no container on the test environment means nothing to protect; a pending data migration without `SET statement_timeout = 0;` stops a production release at the check step, before anything changes.**
- 11-30: #2022 moved session tools onto the account's database role, but its tests drove only a first input; on staging a second message to a live session ran from the realtime listener's async context with no identity, and 40% of tool calls (25 of 29 hand-offs) failed "requires an actor". Rule: **a mechanism that rides an AsyncLocalStorage store gets a test where the work is triggered from outside the store (a listener, timer or queue), not only from the call that set it.**
- 11-30: the first gate on 5e7c736 played for an hour on one shared cause (a tool failing "requires an actor" in most journeys) and skipped 50 of 69 journeys because their fixture accounts lived only on the release machine. Rule: **the gate plays smoke and one role-opening journey first and stops on a tool broken in two journeys (from the steps' structured outcome), and every account a gate journey needs comes from a mechanism in this repository, never from a file or account kept on the release machine.**
- 11-30: #2079's cleanup migration ran one DELETE over the whole artifacts table with a correlated `EXISTS ... IN (a.id, a."rootArtifactId")` over events and no `SET statement_timeout`; on staging it hit the pooler timeout (E57014) and blocked the release. Rule: **a data migration over a whole table gets `SET statement_timeout = 0;` and only equality joins a hash join can use (one join per key, unioned), checked with EXPLAIN on a seeded table before it merges.**
- 11-30: the long-migration preflight only warned on staging, so #2079's correlated DELETE still timed out there and failed the release step. Rule: **the preflight refuses on both environments, and judges migrations by what this environment's ledger has not finished, not by the git diff from the live build.**
- 11-30: eighteen Postgres tests on stage still asserted behaviour that earlier PRs had removed (the executor, owner-only builds, actor RLS), and the RLS rollout file still named the `tasks` and `action_auto_review_preferences` tables after their drops. The unit run was green, so nobody noticed. Rule: **a PR that removes or changes behaviour deletes or updates its tests in the same PR, and runs the unit suite plus every Postgres suite on a fresh migrated database before it merges.**
- 11-30: every pending data migration without `SET statement_timeout = 0` was stopped by the release preflight one at a time, so each release waited on a person. Rule: **every migration file starts with `SET statement_timeout = 0;` (check:standard refuses a new one without it), except a file with CONCURRENTLY or VACUUM, which must stay a single statement: Postgres runs a multi-statement file in one implicit transaction.**

- 11-30: The bake-off collected a provider billing refusal as an assistant answer, and an email lookup was judged on whether an agent trusted the test inbox. Verify inference before a wave, keep provider errors out of behaviour scores, and state what an emulated lookup result means in its tool contract.

- 2026-11-30 — A bulk run can record an MCP tool attempt even when the harness approval hook never executed. Verify the approval callback and mail-service receipt independently. For candidate follow-ups, preserve the original message order and thread ID before waking the role.
- 2026-11-30 — In the candidate hold journey all four legs received an inbound reply before the recruiter could place the hold. A simulated reply with a timing condition must observe the actual outgoing receipt and the next recruiter message before delivering the inbound email.
- 2026-11-30 — A timed approval must give the judge the card and recruiter event timestamps. The decision timestamp is an upper bound on when the card appeared when evaluating historical runs.
- 2026-11-30 — In the reschedule journey the calendar contained the invite, but the candidate simulator saw only their email thread. Deliver the actual test calendar event to that attendee and give the judge the saved role brief when the goal checks the hiring manager.
- 2026-11-30 — Verify a mid-run correction at the next tool call while its predecessor is still running. For candidate mail, inspect what actually reached the test inbox after approval. A draft alone cannot satisfy a required send. Check the shared sourcing instructions as well as the reply skill when the agent omits a requested contact method.
- 2026-11-30 — A passing journey through a common host’s role relay establishes the product path it exercised. To select a coordination SDK, follow the SDK’s actual parent and child call IDs, the approval for each tool call, mailbox effects and the supervisor’s returned status. Record the candidate’s actual message before grading a case that assumes they only expressed interest.

- 11-30: A completed SDK turn can cover one or more input UUIDs. Acknowledge the IDs on that result only. A later queued message needs its own terminal evidence. A synthetic-mail reviewer must read the exact mailbox written by its send tool and inspect native call identities directly.

- 11-30: A connector can finish its protocol exchange and return an MCP error. Persist that rejection on the original effect and expose it to the SDK. Exercise approved, failed, queued and unknown dispatches against the database and replay each original operation.
- 11-30: Verify a resumed role by reading its incoming message on the deployment OS. A successful SDK start on a laptop and a tool acknowledgment on the sending side alone missed a socket directory the SDK rejected in Modal.
- 11-30: A supervisor reported an approved send as unauthorized because the recruiter acted in a child thread. Join the approval for the actual draft revision to the sender’s receipt, then check what the supervisor told the recruiter.
- 11-30: The receiving role got all four JD lines retyped as a paragraph, and an email-only review rule misread the recruiter's upload as an outbound email. Compare the role's received source to the original and identify the actual channel and actor before judging the goal.
- 11-30: The bake-off stored typed card replies in a global set that a later tool could quote. Resolve the human decision on the original SDK callback. Save the actual card and unabridged synthetic mailbox body to compare the approved and delivered versions.
- 11-30: A reply to a new subject was sent on the older role thread, and a subsequent reply mentioned private information from a second role. Selecting the role grants access to the selected incoming message alongside that role’s history. Check the approved source message ID, delivered thread and final body separately.
- 11-30: A saved role ID was present in the run-specific tool schema and disappeared when the session loader selected the static catalog by tool name. Verify the actual SDK-visible schema through the normal API and independent worker when testing a role choice.
- 11-30: A reviewer accepted a policy answer that asked Mia for her résumé and contact for a second time. Compare earlier delivered requests with the actual later reply, including optional requests, and verify the candidate had an opportunity to receive a substantive answer.

- 2026-11-30 — Candidate replies can arrive under a fresh subject or without a campaign. Exercise provider ingress with closed chats, duplicate notices and a worker restart, then check the exact body and role assignment after the recruiter answers the original card.
- 2026-11-30 — A calendar read sharing the timestamp of an uncertain booking cannot establish which happened first. Check a strictly later read of the same event before recording or announcing a completed booking.
- 2026-11-30 — Replay a pre-cutover reply card with the structured body and CC emitted by the web renderer. Preserve the provider's real sender identity across restart, and compare the actual recipient, provider thread and once-only delivery.

- 11-30: The approval writer stored the action ID as `card` while the session reader expected `effectId`. Web approval succeeded but left the actual tool unexecuted. Producers and consumers now use one paused-result contract, and release tests compare the destination write with the original tool call.

- 2026-11-30 — Test the first receipt immediately after the operator assigns a mailbox through the public API. The assigned mailbox can receive before the first send creates the sender row. A webhook response alone does not prove that the role was awakened.

- 2026-11-30 — An inbound address identifies the correspondent. In an interest follow-up, check the résumé and the candidate’s explicitly supplied contact details separately. Verify this from both sides of the mailbox, including the next contact-bearing reply.
- 11-30: The operating system had started a role's Claude process before the SDK had published a listening peer socket. A second session saw "ready", then ListAgents found nobody. On Linux the branch test now uses the same private runtime directory under /run as deployment. A live PID must also match the SDK's own registration and same-account socket.
- 11-30: A private peer message was displayed in the recipient's chat before that agent produced its own reply, showing an internal request and two nearly identical updates. Keep peer input in the native session transcript and project the agent's actual response to the recruiter.
- 2026-11-30 — A typed edit on a pending send reached the model as a hook error. Use the original native tool result for the operation and an authenticated user message for the edit. Test a quiet inbox after a worker restart so an unrelated email cannot trigger the missing user turn.

- A cleared conversation must get a new database session ID as well as a new SDK session ID. Exercise the next input while the previous worker is still subscribed and holds its lease.
- 11-30: Activating an outreach campaign can send before the activation request returns. Read back the approved recipients in that campaign; distinguish a provider send time, a still-pending recipient and an unavailable receipt. Count each saved person's grade in the same role query as the Results total.
- 11-30: After a real recruiter sent candidate feedback through Kruit, the receiving role had the text but lacked a local human source for the database write. Bind the original recruiter blocks to the role's authenticated SDK delivery; retain native card controls for approvals. In acceptance compare people, timestamps and denominators within the same turn.

- Check the direction of the original Instantly message before displaying a reply card and again at dispatch. A reply to the recruiter’s sent item addresses the recruiter. Give the agent the incoming IDs for the same role, mailbox and thread.
- 2026-11-30 — An interview move displayed unknown guests and the original time even though the event existed. Build the approval from a read of the exact assigned calendar event, then press the card and check the original provider event ID, guest list, notification setting and time after restart. Availability reads and candidate confirmation emails must exercise their separate read and approval paths.
- 11-30: An actor role granted CRUD on every public table hid bootstrap, Interview and SDK startup reads of authentication data and whole deployment settings. Exercise a signed-in ordinary recruiter and the deployment owner with the release grants, including a changed approval body and its independent mailbox receipt.
- 11-30: The first answer to a recruiter asking for new candidate mail came entirely from an index refreshed before the candidate sent their second reply. Read the assigned role mailbox on the first history page, retain its fetch time, and test that the fresh letter appears before any sweep, with the other participant excluded.
- 11-30: Register a new role campaign for replies when the product binds it and verify the subscription before its first outreach. Test after the startup sweep with separate API and worker processes, two provider-generated replies, and replayed callbacks.
- 11-30: For two roles sharing a bot, verify both the native routine row and its create/edit events use the saved role thread. A bot's default private conversation is the target only for a routine created without a role.
- 11-30: Parallel acceptance calls may each fit the remaining model budget after earlier responses settle. Queue requests while only in-flight reservations make them appear unaffordable, keep token prices tied to actual cache settings, and charge an interrupted billable response conservatively.

- 11-30: A role received Kruit’s copy of an earlier recruiter request after the recruiter discarded its email card. Compare the original human timestamp in that account’s Kruit conversation with the discard before opening another card.

- When reviewing a human-approved tool, include the public messages of the run that consumed the exact card answer. Calendar read-back establishes the updated event and its attendees. A notify-all request alone cannot establish per-attendee delivery or acceptance.

- A recruiter asking which messages were sent requests an observation. Kruit should retain the original approval outcome and cannot promise another card after the provider-facing tool refused to create it.

- 11-30: Verify every guest on the reviewed interview plan against the returned event, including panel members. A completed calendar write can return an incomplete guest list. A repeat must surface the verified plan outcome and preserve the original booking.

- 11-30: The global browser fixture still replaced a retired runtime, so it could report results without exercising the new recruiting SDK. Emulate the model at its HTTP protocol, verify that the original recruiter words arrive and the real SDK issues a peer receipt, and run the unchanged global reader on both an authenticated CRM role and a product role.

- 11-30: A role can retain the recruiter’s chosen email and the condition for preparing its approval card before anyone is eligible. Verify the role memory write, and use the current account’s connection state before reporting a disconnected mailbox.

- 11-30: Include an actionable role card in first-response timing and record the first written reply independently. Keep the customer action, role copy, native receipt and delivered draft on the same clock.

- 11-30: A verified connection state belongs in a reply when it blocks the requested action now or the recruiter asks for it. After incorporating the recruiter’s revision, return the result and ask only for an unresolved fact that would change it.
- Changing recruiting runtimes must preserve the existing operator-authorized thinking setting on the first turn and subsequent turns. Verify the actual model and effort on the outgoing request.

- Count a recruiting reply only when the admitted message or answered card leads to its visible output. In an active run, a queued steer can arrive before the earlier assistant finishes. Check the native frame ancestry and exercise overlapping roles and paginated chat history.

- 11-30: Saving an outreach decision in role memory can leave only a paraphrase of the chosen email. Copy its exact public text into a versioned role artifact from the original message and read that saved version before claiming the draft is preserved.

- 11-30: A role may finish a delegated request while the recruiter sees only the earlier promise in Kruit. Read both conversations after the role finishes and verify the return belongs to the original request. A browser pass also needs evidence that the requested control existed and the interaction took place.
- 11-30: On a request to use a previously shown email, a successful Markdown memory write established the condition but lost the selected wording. Have the agent distinguish ordinary notes from a selection and bind the latter to an independently verified role file version. Check the actual post-restart approval card against the original bytes and the recipient's mailbox.
- 11-30: A candidate’s ambiguous email can reach the chosen role while the recruiter’s instructions and upload stay behind in Kruit. Bind the choice to the recruiter’s own message, show what will be shared, and check both roles’ actual mail and file reads after the choice.

- 11-30: A durable role's final text stayed in its own conversation. Require its native send receipt on delegated work and verify the supervisor received that same message. An unrelated wake can race both an active turn and a suspended approval. Keep its original durable input queued, restore human decisions at their original tool checkpoint, and exercise edits, refusal and Stop through the product API.

- 11-30: In an old campaign ownership lookup, filtering by run alone made PostgreSQL scan 100,005 unrelated receipts three times. Limit the legacy lookup to the connection’s original one-off receipt keys and check the owning user and space, including a different user on that same connection.

- 11-30: An imported lead survived an account-wide stop because its address was missing from the local campaign cache. Check the provider’s owned campaigns, persist the explicit stop before cleanup, and serialize inbound admission and approved dispatch. A second role’s open card must survive a role-only decline, await that role’s unfinished review, and refuse a recorded account-wide stop.

- A partially evidenced must-have appeared ahead of a fully evidenced person in the recruiter’s round. Order the saved round and its displayed list from the same per-requirement judge records, and test a partial match returned first.

- 11-30: A numeric offset let a nonexistent spring interview move by an hour and a repeated fall interview silently select its first occurrence. Validate the stated wall time in its IANA zone and bind a repeated time to the candidate’s email or a recruiter’s recorded choice before preparing the invitation.

- A background search outlived its estimate while the role heard only its completion. Check the original deadline on a verified provider read, deliver one overdue observation to the same role, and keep pending human decisions actionable.


- A role could publish a draft while its native Skill tool returned Unknown skill. Install assigned skills under one stable plugin name, use the names the SDK advertises and read the actual skill body after a worker restart.
- An approved Gmail reply bypassed the latest inbound mail and contact stop checks because its recipient lived in the saved request. Use the recipient the approved card identified and the same account lock as incoming mail before dispatching.
- Timing a steered request against the wrong SDK message hid its first public answer. Follow the authenticated queued human input in its own session and keep peer and background replies attributed to their own source.
- A confirmation email asked the recruiter to approve it twice when the worker read the booked event after showing the first card. Read back the event before offering its confirmation email.

- An empty role query disappeared from the context of a new recruiter’s first turn. Preserve a verified empty directory separately from a failed read so the agent can ask to open the role without looking up the same fact twice.

- 11-30: A Gmail reply batch attached old Tuesday text to a candidate’s new Wednesday email before inbox sync. Bind each person’s card to its actual Gmail message set and RFC parent. Read that conversation from Gmail immediately before sending and require a fresh approval when it changed.

- 11-30: A recruiter asked what two outreach recipients had said. The reply-card ledger only identified the person who replied. Read the original campaign or Gmail send records for the recipients and the role mailbox for their answers before showing a new draft.
- A sourcing round was counted and returned as displayed after its public message insert failed. Commit the round, visible message and effect receipt together, and return the original publication reference on retry.

- A second device could approve an interview confirmation after the event changed or the candidate cancelled in a new email. Recheck the authorized event and recipient’s latest correspondence when dispatching the approved message.

- The reply skill directed every recruiter answer into role memory. Preserve the authorized scope when saving a sent answer: a named person’s exception belongs with that person in that role, and an explicitly shared policy belongs with the role.
- A product role reported zero contacted people after its sole approved recipient received the email. Verify Contacts against the provider receipt, the role-scoped mailbox and an uncontacted person after a worker restart.

- An SDK result omitted a queued peer input when it shared a turn with a human. Correlate the authenticated native journal entry through its ancestry, then verify the next human answer appears under its own run in the public conversation after re-login.

- A paginated campaign read left one previously approved recipient out of the recruiter’s status. Reconcile against the approval, preserve a per-person unknown if the provider page fails and compare a restarted worker’s report with the mailbox.

- A Gmail reply approved under one OAuth mailbox was sent from a replacement mailbox that had the same thread. Bind the sender shown on the card to Gmail’s verified address, include it in the submitted message, and recheck both sender and original thread before sending.

- Revoking a tool while its approval was open could leave the effect marked approved indefinitely. Return the permission decision for that original SDK call, close its effect and verify the recruiter sees the terminal result.

- 2026-11-30 · A partial requirements check must name each missing result. Reconcile the full-profile responses to the saved requirements and candidate keys. Keep an unanswered check distinct from an actual verdict that a profile lacks evidence, including in the recruiter’s round and Results. [123-person product replay](wekruit/handoff-2026-11-30/bakeoff/launch-profile-evidence.md)

- 2026-11-30 · When a native SDK budget result or the run deadline ends a recruiting request, commit its delivery acknowledgment and stop reason with the terminal run. Replacing a worker after a deadline must leave the original request closed while allowing a new recruiter input. [Cost and elapsed-time replay](wekruit/handoff-2026-11-30/bakeoff/launch-run-limits.md)

- 2026-11-30 · Keep each saved requirements status separate in both the candidate table and profile. A mixed Match and Not checked must survive the public API, the rendered row and its count. Verify the actual profile view against the underlying assessment.

- 2026-11-30 · A queued recruiter message entered both the interrupted SDK request and the next request although the chat showed one answer. Verify queue versus immediate steer at the native model boundary and link both human inputs to their actual operation IDs.

- 2026-11-30 · A role mailbox delivered an approved reply containing an unresolved merge field. Validate final plain text, HTML and subject before showing its card, and return the draft error separately from sender authorization. [Isolated mailbox delivery](wekruit/handoff-2026-11-30/bakeoff/launch-template-delivery.md)

- 2026-11-30 · Retain the judge’s selected passage from the candidate’s own full profile alongside each requirement. Check the saved text in Results after switching between two people with the same name. Show missing evidence and an unperformed check distinctly. [Profile evidence](wekruit/handoff-2026-11-30/bakeoff/launch-profile-evidence.md)
- When a recruiter resolves an unknown sender in the account inbox, bind the role choice to the exact authenticated mailbox read. A plain title selection cannot carry the original email, sender or attachments into the chosen role.

- 2026-11-30 · Two batch-approval envelopes counted against the recruiter’s personal Gmail limit despite addressing nobody. Reconcile the daily cap to individual deliveries across roles, and claim the last slot atomically before provider dispatch. [Two-role verification](wekruit/handoff-2026-11-30/bakeoff/launch-gmail-daily-limit.md)

- 2026-11-30 · A sending-address order was approved in one SDK run and resumed in another. Bind the human decision to its exact effect, connector generation, input and owning role conversation across the resume. Verify one provider order and the assigned mailbox from a new account.
- 2026-11-30 · A native subagent can start with no usable business tools. Verify both SDK tool discovery and the permission hook against the original role data. A directly requested role can also stop while those children still run. Read their native return IDs and the final recruiter-visible answer before calling the handoff complete.

- 2026-11-30 · Two finished specialists can already be queued when the parent Stop hook sees no running tasks. Ask the installed SDK for its session idle event and retain each consumed human input through that boundary. Verify the final visible response, single completed run and its delivery record for both arrival orders.

- 2026-11-30 · Keep the saved per-requirement level, identity and evidence all the way through Results. A localized display summary can contradict a missing provider assessment. Render the stored decision and verify that the same-named candidate on the next page retains their own evidence.

- When a role asks its own specialist for more evidence, authorize the recipient against that role’s native SDK subagents. The SDK can resume a child after the parent Stop hook. Check final delivery to Kruit when the SDK finishes that work.

- An approved campaign can email people who have no CRM profile. Resolve an exact recipient against that recruiter’s completed send for the selected role. Read the recipient’s actual mailbox before answering what they said. Counts from the local inbox only describe mail already saved there.

- A recruiter can ask Kruit to reopen a role after it disappears from the open-role directory. Exercise the archived directory, the original role and its conversation after restoration. Repeat the request and the link click, then check both the state-change count and the original people.

- For a queued first email moved to an earlier time, open the real browser dialog and check the exact subject and body per recipient. Change the queued copy with that dialog open and verify the superseded confirmation leaves the outbox empty.

- Read each candidate’s previous messages, attachments and the questions the recruiter actually sent before drafting a reply. Review a message that combines interest with a question, then check that a later message on a new subject receives an answer without another request for the same materials.
- Saving an email template for later and connecting an account to send it are separate recruiter actions. Check the public response at the moment of saving as well as the connection card when a send becomes eligible.

- When the same candidate corrects a role assignment, review the actual earlier message the recruiter identified, then test both orders of approval. Continue on the old email thread after the correction and compare the original cards with the recipient’s mailbox after the SDK moves the effect to a new run.

- When an approval adds a field to a stored ask block, run the event-format golden test. Record the new format and verify a previously answered role-choice card without that field still opens.
- 2026-11-30 — A repeated role archive left the saved timestamp untouched and still told the agent that it changed. Carry the transaction’s actual change flag through the native tool, its stored effect and event. Check both the first and repeated archive and restore on the same published shortlist.
- 2026-11-30 — Saving a first email for named people must carry its requested schedule through the same operation. An ordinary approval keeps the sending service’s existing window. Verify each mailbox timestamp and recipient against the approved window, including after an overnight wait.
- 2026-11-30 — A native recipient lookup can use POST for a read. Distinguish completing sender setup from dispatching the requested draft. A declined draft can have a definite outcome while a lost response to a real mailbox or draft write remains uncertain.
- 2026-11-30 — Two devices can submit the same option on an ordinary card. Compare the decision with the original card after the transaction lock. A repeated answer must never be delivered as a new recruiter message. Wait for both SDK runs to settle before counting roles, then test a deliberately new request separately.
- Check each edited recruiting instruction in its installed skill as well as the product source. Exercise the account route, approved timing and recipient separately, and check the skill still fits its 8,000-character limit.
- For opposite answers from two devices, compare when the second answer entered the original card’s session with when the role creation committed. Test both arrival orders and an answer after commit using two actual logins.
- A recruiter may reject one person without rejecting everyone with the same title. Clarify the scope of ambiguous feedback before changing a role’s search, including the wording of the next query.
- Check the downloadable CSV from the same published roster in subsequent rounds as well as in calibration. A message that mentions an attachment is insufficient evidence that a recruiter can open it.
- A reservation may cover work already in flight. Release the resulting list and files independently of the decision to authorize another paid search.

- Bind a roster download check to the published message and its attachment ID. A progress update can mention the same person or filename earlier. Capture the authenticated file hash and the browser download while the test instance is still available.


- 2026-12-01: The mail journey proved that the role agent remembered a résumé URL, but the recruiter could not reopen it from the person's profile. For materials and contact changes, check the original message, exact person and role, retained reference or bytes, access rights, and a fresh login. Vary the purpose independently of the file type or service. For shared questions or group sends, verify the single human decision against every individual thread and the people intentionally excluded.

- 2026-12-01: Count qualified people when the current request’s sourced Exa records commit to role Results. Verify the open browser, the request’s remaining count and the next paid search with the role chat paused. Test a promised chat summary or CSV against its own receipt. Keep a regression on the owning product module when a new scenario changes its acceptance criteria.

- 2026-12-01: Reproduce reconnects with a role already open and the browser actually offline. A fresh sidebar count can coexist with stale candidate rows. Reopen the same module until the visible person and the count agree after reconnect. Keep the candidate’s first credited search request when a second request arrives before a chat summary.

- For a résumé supplied through Drive, test the provider's file response and reopen the stored bytes under the original candidate and role. A successful permission check can precede a truncated download or a permission change. Compare the size and checksum before reporting an original saved.

- Exercise a named personal skill through the ordinary conversation in each assigned and unassigned role. Use the same scoped catalog for native discovery and explicit invocation, then compare the actual model inputs for the private skill body.

- Follow a recruiter-provided address from the first observed send to its role profile. Reopen a saved item after the person gains a sourced or CRM identity, after a verified address change, and with conflicting identifiers. Check both the number of visible people and access to the original material.

- A periodic mail preview reached the role before the full message and suppressed its delivery. Have the scan and push paths hand off the same source-scoped original. Replay both arrival orders and two mailboxes that use the same provider ID, then verify independently what reached the inbox and what the role saved in the person's profile.

- Keep one owning module on each historical expectation and journey. Link a newer scenario only when the actual acceptance condition carries over. When a failure spans search, mail, or profile views, trace the same request, person, role and source across the handoff and reopen the first module that lost that record.

- Review the maintainer instructions alongside the prompts that reach the product. A sourcing request starts in the current turn and may fulfill its target after that turn ends. Use the same request and verified Results count when resuming, reporting progress or deciding to stop.

- A search provider can replay an event older than the last cursor. Preserve event identities with the original search and recheck ownership when its response arrives. Read the actual translated progress in a production browser build. An English fixture and ten equally incomplete translation catalogs missed the opaque message ID shown to recruiters.

- Save the first mailbox scan window before reading the first page. Test a restart after the discovery window expires, including an item on that page that had not been visited. Check the actual role inputs as well as the inbox.
- Verify material filing from the same role, person and original email. A successful inbox insert can precede a filing decision. Preserve identity resolution and completed filing as distinct observations through the API, the profile and the acceptance reviewer.
- Resolve a lost database acknowledgement against the stored attachment provenance before deleting uploaded bytes. When two Drive permission reads overlap, preserve the newer observation across out-of-order completions.

- Exercise shared failure conditions through each product entry point. A candidate-mail attachment survived a lost commit acknowledgement while a Files upload lost its bytes. Reopen the result via the ordinary download route after retry and after deletion.
- Verify the scheduler around each durable cursor. A CRM page can preserve its offset while its caller discards it. For an existing provider run, observe both the next retry and what the recruiter sees. Keep the first database deadlock record when an isolated rerun passes.

- Batch candidate mailbox reads by correspondent but keep thread-only evidence local to the original that selected it. Compare each result with opening that original alone, including when a provider preview updated recipients after full text was retained.
- A stop serializes other thread writers while in-flight history commits still need to verify their thread foreign key. Test the overlap directly. Recovery of an unavailable provider read must stay bound to its original search or sync page.
- Verify each candidate email against its role-scoped filing outcome. SDK consumption, an approved reply and provider delivery each establish a different action. A saved résumé or contact needs its own receipt.

- Ask independent recruiters to locate and approve the actual drafts for their recipients. Count the stored review items, then verify each approved message in its original mailbox thread. A sample written in chat gives no evidence of a pending action.

- 2026-12-01 招聘审批必须分别核对原卡、人审回执、原 effect 的实际执行和收件人邮箱。相邻两次批准在同一个岗位 worker 上复用 SDK 会话时也要逐封核验。单人来信触发的通知只能说明已读取的事实。

- 2026-12-01 从真实岗位会话检查是否打开了写信技能。只把字段写进技能正文，仍可能得到含未知变量的面试后模板。审批恢复后另查原信、人审答复和实际收件人回执。

- 2026-12-01 同一岗位验收要分别核对招聘者原话、岗位收到的任务、搜索启动回执和 Results 人数。技术服务的运行上限不能充当招聘者给出的预算。预约邀请需分别核对原卡正文、日历事件和参与人收件回执。

- 2026-12-01 · 岗位 Inbox 和全局 Inbox 要用同一份已归属岗位的往来记录验收，逐封核对身份、线程和附件。浏览器验收应让招聘者看见当前弹窗的正文和可用按钮。

- 2026-12-01 · 岗位历史查询要用招聘者记得的短句检索原话，并分别核对停止时和恢复后的人数。名单行持续展示每个人当前的邮件联系权限；停联、恢复和实际发送各自从原始记录验证。

- 2026-12-01 · 聊天引用只有在抽屉能表达完整目的地时才打开抽屉。包含岗位子页、笔记或用户设置的链接，必须通过招聘者实际点击及刷新验证；另开窗口直接访问无法发现参数在首次点击时丢失。

- 2026-12-02 · 邮箱连接后用已经在线的岗位会话验证一次真实转交。收件工具清单会随授权变化，恢复必须带回原请求、当前岗位和既有审批，验收核对实际测试收件箱。

- 2026-12-02 · 隔离外联验收用同一个已登记邮箱生成招聘者需求、限制审批收件人并核对邮件。将测试拦截与招聘者拒绝分别记录。

- 2026-12-02 · 找人验收沿用用户授权的任务总额、账户余额和每轮人数；启动器曾遗留每次 $0.10，导致两次请求都在到达 Exa 前被测试设施拒绝。以服务商创建和完成回执核对实际执行。

- 2026-12-02 · 从真实已结算的 Exa JSON 验证同人同项的引用。供应商可以在每项结论里给 URL，同时把 grounding 挂在该人的硬条件列表。寻访、进度和界面须通过同一个读取接口复用原件；更新读取规则时，也要用旧记录在 PostgreSQL 重放。

- 2026-12-02 · 招聘者可以先在连接卡旁打字，再完成 OAuth。用两种顺序验证已经打开的岗位会话读到新授权，沿用原邀请并且只申请一次发送审批。

- 2026-12-02 · 产品寻访验收从岗位 Results 原样读取 Exa 等级、解释、原回执及当前资格原因。独立评审把这份记录与同一岗位、同一人的原件核对；缺少字段和真实零分要分别保留。

- 2026-12-02 · 首次 Gmail 批准同样产生逐人服务商回执。主聊与岗位按同一发件账号及服务商消息 ID 对账；批次成功、单次执行和同封回执的重复观测不能算成多封。

- 2026-12-02 · 两名自主候选人都可以合理选择只给面试时间。要验收简历链路，让招聘者有真实的归档需求，然后独立核对候选人自己的原信、岗位中的文件和浏览器实际读回的字节。未发生的分支单列。

- 2026-12-02 · 候选人用获批的转发地址确认面试时，原信可能只含邮箱身份。约面和归档共用数据库里的已批准收件人与已投递原信，核对同岗、同邮箱与同一线程；相同地址的新线程仍需独立证据。

- 2026-12-02 · 原始 Gmail thread 可以没有 campaign；多次查询同一个消息时，简略行不能抹掉已有的方向和邮箱。验收从岗位收件箱实际展开来往双方的每封信，同一线程号在不同邮箱仍保持隔离。

- 2026-12-02 · 截断长聊天页面的验收摘录时保留屏幕上实际可见的消息，并标出截断。用原截图复核“页面空白”，滚动到历史位置时不能把屏外的新消息算作已看见。

- 2026-12-02 · 收件方收到附件、聊天里能下载源文件，都不能证明发件箱原信显示了正确版本。从真实投递回执、获批收件人与不可变文件版本核对发件箱附件，再通过原来的权限校验打开。

- 2026-12-02 · 岗位和主聊汇报搜索时，用当前请求账本区分结算、预留和获批上限。问名单里的某项额外条件时，逐人查证，按同一岗位版本的候选人标识生成名单与人数。验收同时核对岗位原话、主聊回话、Results 和原始回执。

- 2026-12-02 · 核对跨会话工具调用时，把“请求是否交给指定岗位”和“指定岗位交回了哪份业务原件”各自对到原生回执。只查到同样的名单或人数，无法证明原报告已交付。至少用一次隔轮提问和一次重开页面检验同一个业务对象。

- 2026-12-02 · 验收个人邮箱发件时，先核对测试账号的实际发件路线。把工具发现、调用参数、产品拒绝回执、审批和实际投递分别记录；一个正确拒绝也可能揭示测试给错了账号。

- 2026-12-02 · 单人来信通知只能证明本人的变化。整组状态必须注明读到何时，并从实际发件邮箱逐人核对；验收应比较来信落库、通知入队、主聊公开答复三个时间。

- 2026-12-02 · 验个人邮箱来信时，让候选人在已批准首邀的原线程回复，招聘者在下一次定时检查前打开 Inbox。分别记录邮箱到件、归档记录、主聊能打开的原件和逐人跟进回执。

- 2026-12-02 · 招聘者要求「打开原信」时，以其实际打开的原件验收。从已批准的逐人草稿核对实收地址、正文及出信的 In-Reply-To，再看招聘者能否在自己的页面打开对应消息。仅有已读回执或文本中的地址仍会留下最后一步断点。

- 2026-12-02 · 同一候选人的寻访来源和后来在邮件中提交的材料有不同的时间与范围。回答“档案里有什么”时，用招聘者看到的该人该岗材料读回核实。含文件引文的写入遭拒后，复核成功重试是否仍保存同一来源，单次工具成功不能证明原任务完成。

- 2026-12-02 · 招聘者下载的名单也属于产品界面。验收应从同一份有来源的搜索回执核对页面与 CSV 的原始分数、证据和待确认原因，并检查面向招聘者的字段名称。

- 从有一个待办的旧岗位打开手机 Kruit，发送另一家公司的 JD。端到端核对入口、消息目的地、附件归属、新岗收到的任务、自动跳转与旧岗版本。在启动前阻止搜索的本地决定必须到达岗位助手，避免误报供应商错误或费用。

- 2026-12-02 · 手机开岗验收同时核对刚出现的岗位卡、Kruit 交接回复、岗位里的正式名称与原始 JD。岗位后来改对名称，不能证明第一张卡正确；交接回复在 SDK 确认送达后验收。

- Verify attachment support through the agent’s authorized reader and a subsequent recruiting action. A successful ZIP upload previously left every member unreadable.
- Exercise handoffs across recruiter turns: persist the selected source request and attachment in the destination role, then verify the destination can read it and that the mobile transcript clearly identifies the forwarded request.

- Verify a directly supplied candidate in both the role and account Contacts before using their saved identity for Gmail. A send receipt establishes delivery, and the recruiter’s original instruction establishes role membership.

- Verify search history exclusions against the original structured identities in both the outgoing request and the persisted results. Reading an attachment preview or mentioning its filename does not establish exclusion.

- Test the last line of long approval copy in a narrow viewport and the last recipient in a large batch. Recruiters must be able to inspect every message before authorizing the send.

- Exercise first contact with the same person in two roles. Check the originating role on sent and uncertain receipts before suppressing a new introduction, while honoring account-wide do-not-contact instructions.

- When a recruiting search uses past employment as a preference, verify the original provider schema, the preserved work history and the recruiter’s final grouping together. Exercise delivery in a conversation language that differs from the browser locale, and confirm that a candidate record and its external source have distinct accessible actions.

- When a second read of an email omits mailbox identity, verify that the original remains readable and can still open a reply approval for the same role and connected mailbox. Exercise the existing provider thread through the send tool.

- Verify the assistant's next reply after a recruiter declines a card. A decline closes that item and supplies no evidence about other pending approvals.
- Carry the requested discovery batch size through the role tool, saved dispatch binding and provider output schema. A calibration sample and the full role target can both be larger than the latest requested batch.
- A profile stays open while candidate lists refresh. Evaluate shortlist mutations against current data when clicked and keep transient list-loading state out of the saved profile target.
- A provider may flatten many operation variants into one tool. Publish the accepted fields for each operation from its actual schema and name the misplaced fields on an invalid call so the agent can correct it without asking the recruiter.

- A card's own terminal state acknowledges its decision. Verify the conversation can finish the native tool without publishing a second unsolicited answer, including when a separate user question arrives in the same turn.

- Ground each role status in its own records. A search with no target establishes nothing about saved contacts, recipient selection or completed outreach.

- Resolve a forwarded recruiter message by its original ID or its delivered copy within the destination role. Verify both names for the same evidence and reject a source never delivered to that role.

- Confirm a mailbox-check action creates a role request. Compare each original in its mailbox and provider thread against both archival and later tool receipts, including differing read formats, before counting visible conversations.

- Validate a material-sharing restriction with the actual referenced original and the requested recipient. A saved withdrawal establishes what the candidate asked for. A blocked forwarding attempt establishes what the product enforced.

- Exercise both Gmail approval creation and approved dispatch with a withdrawal that names the link inside the original permission statement. A separate portfolio filing is optional.

- For every recruiting gap, record the recruiter-visible expectation, the first observed mismatch, the evidence on each side, the owner and the proposed fix. Trace the same original, role, run and revision from input through what the agent actually received, tool arguments, persisted record, downstream receipt and UI. Label missing evidence explicitly. A saved message, a tool saying “recorded”, and application of the change by the next search are separate claims.

- When the source request, later material, and a confirmation are separate messages, deliver them in original conversation sequence. A confirmation that explicitly references an unavailable original cannot establish a complete handoff. Verify this using the destination message blocks.

- For a next-round sourcing instruction, compare its native recruiter receipt with the resumed sourcer input and the outgoing provider request. Check a failed run, a later correction and the first successful collection before deciding whether the instruction has been used.
- A reusable procedure can be read correctly and still produce the wrong deliverable when publication adds an unrequested step. Compare the published body with the approved method, then exercise it in a different role.

- 2026-12-03 · A sent-folder search by recipient and time can select a different email. Bind a provider-supported identifier to each approved dispatch before sending, verify that exact sent item, and preserve uncertainty when the identifier or positive proof is unavailable.
- A cross-role handoff that includes a valid artifact ID can still return 404. Commit the recruiter-supplied file block on the receiving task in the same transaction, then open the file under the receiving role and compare its bytes.

- A known sender can start a new subject about a different opening. Preserve the provider thread and confirmed assignment as evidence, and compare fresh correspondence against all authorized open roles before filing or enabling role reads.

- When a contact stop invalidates a pending send, expire that original card in the same transaction, resume its parked call with the stop receipt, and surface the next eligible card. A later manual rejection is not evidence that the stop itself retired the approval.
- Exercise the native connector entry point against PostgreSQL for recipient stops. A transaction already holding the account dispatch lock must not wait for a second transaction to acquire the same lock. Commit the stop and card change together before provider cleanup.
- Replay role decisions with the identity emitted by the recruiter’s actual directory. A directory row and a saved-contact receipt can name the same person differently. A single-role directory result establishes facts only for that role.
- In the SDK handoff, distinguish historical questions, current requests and settled card decisions. A standalone send receipt should not inject the full role inbox into its final reply. Keep the clarification’s actual question and answer together when the role resumes.
- An original selected for display has an authorized inbox owner. Validate the exact message link against the recorded role for a role chat, or the conversation for Kruit. Verify sharing decisions against that same original before creating an approval.

- 生产权限回归必须用实际运行身份验证。尤其要核对受限账号无法读取认证表时，桌面通知、岗位进度和账号额度仍能正常工作。
- 面试汇总读取 CRM 联系人时，按账号、组织、客户和岗位 ID 核对已同步的关系。验收要覆盖同名岗位和已从目录移除的岗位，并确认仍可打开其他来源已确认的面试。
- 验证聚合接口后，还要从实际招聘页面区分信息缺失和读取失败；候选人通讯录缺失时提示可能漏掉面试，日历本身的错误应另行显示。
- 候选人来源按本岗位已保存的搜索或导入操作判断。搜索批次可以包含多个任务；界面与验收必须覆盖没有单一任务 ID 的历史批次。

- Bind résumé education and experience to quotes in the exact filed original. Verify the document subject separately from the sender, and retain the material receipt when enriching an older filing.
- 2026-12-05: Run the per-agent tool-description budget test when changing a recruiting tool or its schema. Check the whole Main tool set before freezing a release.
- 2026-12-05: A résumé review passes when clicking the recruiter’s action writes source-quoted evidence to the selected original receipt and the profile shows it after reopening. Reading the attachment or creating a note alone does not exercise that path.
- 2026-12-05: When a recruiter chooses a version for later work, confirm its durable reference before reporting it as recorded. A chat acknowledgment alone cannot demonstrate that the next session can retrieve it.
- 2026-12-05: Verify the full journey from an original search or résumé through a later update to the reopened profile. Exercise partial, overlapping and conflicting records as the same recruiter; successful parsing alone does not check preservation.
- 2026-12-05: Verify the nested input schema and the correction received after a rejected call through the native SDK. A pending résumé review should carry the same schema that validates its write and identify any unmatched citations by field path.
- 2026-12-05: Pair a current-role status question with an explicit cross-role request in recruiter acceptance. Check the scope of the final answer as well as the accuracy of its receipts.
- 2026-12-05: Verify purpose-limited contact instructions both in the candidate record and in the recruiter confirmation. Give the independent reviewer each original’s filing disposition and material receipt.
- 2026-12-05: A provider schema that leaves an ID as free text lets the provider rename it. Constrain returned IDs to the values sent, and read one live provider result before trusting a zero count.
- 2026-12-05: Exercise the accessible name on candidate open buttons and distinguish the sent-message link from the incoming original inside approval details. Assert their message IDs separately.
- 2026-12-06: A value computed for one branch (screen language, set only on approval resumes) was reused by a new hook on every turn, so Chinese screens got English progress lines. Check where a reused local is assigned before depending on it, and play a non-English journey for any recruiter-visible copy.
- 2026-12-06: The model wrote a file's read time in its own save, 13 s later than the read. Timestamps, counts and actors in saved records come from the server, never from model arguments.
- 2026-12-06: Main had about ninety web strings missing from the Lingui catalogs, so production showed their hashed ids. A PR that adds web copy runs `pnpm --filter @rakazo/web intl:extract` and fills zh-CN; a component used only by lazy recruiting views also goes in `lingui.config.ts` deferred pages.
- 2026-12-06: A calendar event matched to a role only because a guest is on that role's list is not that role's interview. The stage walk showed one booking labelled with two unrelated roles; the role that booked it owns it.
- 2026-12-06: A direct `recruiting-latency.mjs --jd-text` timing run went on to its default "find 100" scale-out and spent a 95-person paid search (test cap is 25). Rule: time the first ten through `first10-suite.mjs` (it passes `--skip-scale`), or pass `--skip-scale` yourself; read a harness's default phases before launching it on a paid backend.
- 2026-12-06: The agent was given the recruiter's time zone as a run fact and still wrote send times in UTC (chat-ux play batch2-2); a fact changes behaviour only when a rule says how to use it, so play the journey before calling a facts-only fix done.
- 2026-12-07: #2131 changed a shared read (recruiting-reads.ts) and was merged after running only the adapters and web tests; 47 apps/api tests broke and blocked the prod release. A change to shared code runs the whole unit suite (`pnpm exec vitest run`) before merging, not the packages it touches.
- 2026-12-07: Every list read paged with OFFSET and counted the whole set on every page, and the CRM sync stored every seen id in its resume cursor; on 170k CRM people one full copy kept prod's small database busy for hours and it restarted after two deploys. Rule: lists page by keyset (sort key + id) through the shared page interface (docs/superpowers/plans/2026-12-07-data-access-interface.md), never OFFSET plus a per-page total.
- 2026-12-07: The CRM sync gained a campaigns step (#ad22f4e) that reads `list_crm_campaigns`, but the product defaults never granted that tool to Main, so every account's sync stopped at that step from 12-03 and restarted a full copy each day. Rule: a background job that calls a new connector tool adds it to the product defaults (recruiting-bootstrap toolsByBot) in the same PR, and its check reads that a pass actually finished (`recruiting_crm_sync_passes.finishedAt`).
- 2026-12-07: Auth walk test mails went to plus-addresses of the maintainer's own mailbox; the maintainer opened one whose reset link the test had already used and saw "invalid or expired". Rule: auth tests never use plus-aliases of a person's mailbox; use a test domain (e.g. example.com with the email verified in the test database) or a dedicated test inbox.
- 2026-12-07: The account isolation check reported 3 "leaks" on two clean accounts: one probe used a task kind the API had since removed (a 400 counted as no ownership check), another counted the new account's own CRM organization. Rule: an API change updates the isolation probes in the same PR, and a leak check compares against the other account's ids, never "anything visible".
- 2026-12-07: After the user chose automatic re-checks on a hard requirement change, the role save still returned the fact "a new requirement is checked only when the recruiter asks", and the role asked the recruiter instead of re-checking (auto-recheck play 1). Rule: when a decision changes a rule, grep every tool result and fact string that states the old rule, not only prompts and skills.
- 2026-12-07: #2151 (contacts read model) and #2155 (contact lookups) each passed alone, but #2155 renamed the lookup function #2151's new rebuild called; merged together, main and stage threw a ReferenceError on every contacts rebuild, and the release ran only vitest (which does not type-check) before deploying. Rule: before a stage or prod deploy of a tree that merges several PRs, run `tsc --noEmit` for apps/api, apps/worker and packages/db plus the postgres suites of the touched domains on the merged tree.
- 2026-12-07: #2156 told Kruit in its instructions never to name the model, also when asked; on stage it still named the provider and model when asked directly (the model's own identity outweighs an instruction). Rule: a hard "never show" guardrail is checked with its eval before merge; where instructions alone fail, the maintainer decides the enforcement.
- 2026-12-08: The model-name filter was fixed three times on stage (#2165 bare name, #2172 repeated introduction, #2175 "I run on Claude, … made by Anthropic"), each time for the one phrasing the last stage answer used. Rule: for a text guardrail, write the class as a rule (who is speaking, about what) and test it against several phrasings and the cases that must stay, in both languages, before the first stage check.
- 2026-12-08: After three per-phrasing fixes to a display filter that rewrote Kruit's replies, the maintainer asked for the fix through the Claude Agent SDK. The filter was removed, and Kruit's identity and the answer to "which model are you" became the opening of its system prompt. Rule: shape agent output through the SDK's own mechanisms (system prompt, hooks) and an eval, never by rewriting replies after the model writes them.
- 2026-12-08: A read-only diagnostic script ran `SET default_transaction_read_only=on` on a connection to the shared stage database through its transaction-mode pooler. The session setting leaked into pooled backends the app reused, and for half an hour stage saves failed at random while a test round ran. Through a transaction pooler, scope settings to the transaction (`SET TRANSACTION READ ONLY` or `SET LOCAL`), never the session.
- 2026-12-09: removing a duplicate count source (notices, footers, list reads) missed Kruit's per-turn role line and the state list missed people beyond N after the presentation rule widened; when a data source or rule changes, grep every place an agent reads it (run-facts, wakes, tool results, skills) in the same change.
- 2026-12-09: Recruiting tools took 2–14 s for weeks while fixes went into reads and caches. Postgres's lock-wait log showed the time was waits on the conversation row. A 5-second progress poll held the role row while it waited for that row, and the round transaction held it through an upload. Rule: when a database call is slow under load but fast alone, read the lock waits first. Lock a parent row with FOR NO KEY UPDATE (FOR UPDATE also blocks foreign-key inserts). Keep reads, uploads and network calls outside the transaction that holds the lock.
- 2026-12-09: A worker failed mid-turn during a stage database stall, and its input stayed pending. The next worker reopened the run under the input's id, but that row had already ended as failed. Every later message steered into the dead run, and each write was refused ("not one this conversation reaches"). Rule: an input re-admitted after its run ended starts a new run, as Pi's lane.abort → lane.nextRun does. Never reuse a run id without checking that its row is still live.
- A slow read was in the code I shipped twice before measuring a page that reads every role; time home-load views (interviews, inbox) after any change to a shared per-role read, not only the page it was made for.
- 2026-12-10: Four test rounds (Q–T) each patched one judge misread (repeats counted from chat text, a claim checked against end-of-step records, a click's effect guessed from page text, a pause sent after the search had finished), and the next round found another. Every misread was a fact the LLM judge had to infer. Rule: the judge reads facts code measured from server records and the browser at the moment they describe (state when each reply appeared, click effect, find-N outcome, a move's premise) and never counts or guesses them; a new misread means a missing measured fact, not a new exemption sentence in the rules.
- 2026-12-10: I removed the request credit cap (people beyond N count) and handed it to stage after running only the quick-search Postgres test; role-activity.postgres still asserted the cap ("a request of 1 takes 1 free person") and went red unseen. Rule: after changing a shared count or credit rule, run every *.postgres.test.ts that calls it (grep the function and roleRequestProgress/setRoleSearchTarget callers) before handing a head to release.
- 2026-12-10: A person's original grade was derived on every read from the page, its saving receipt and the provider receipt (1.1–1.8 s a call, 54k calls on stage), inside Results, calibration rounds, the role list, live updates and request_state; slow pages and tools had been fixed one at a time. Rule: a business fact that only changes when its source completes is saved once at that moment (same transaction or a trigger) and read as a row; a read that joins receipts or parses their JSON is a bug, not a query to tune.
- 12-10 round Z: the role chat live table (12-08) called roleCandidates without groupId, so every read was refused (HTTP 400) and it never showed a row; its unit test mocked the RPC, so nothing ever checked the call against the contract. Rule: a web test that mocks an RPC also parses the call with that procedure's contract input schema.
- 12-10: the rule to show batches that land after the target lived in a skill whose description scoped it to open targets, so the role never opened it at target and kept 16 verified people unposted after two instruction edits; a skill's rule applies only when its description triggers it, so put the trigger in the description (or the always-loaded instruction), not another body sentence.
- 12-10: four instruction edits (skill body, skill description, notice wording) never made the role post people found after the target; after the third, ask the user whether the step belongs to the system (they chose: the system posts them), and build the option they picked, not a nearby mechanism (a turn-end gate was a checkpoint they had not chosen).
- 2026-12-08: The interview list was built and "verified" without moving or cancelling an interview afterwards: the account-wide calendar cache kept serving the old time after a reschedule, and a cancelled booking fell back to its plan row as "Booked". Rule: a view of external state is verified by changing that state (move, cancel) and reading the view again, and a read cache is keyed or bypassed on the writes that change what it holds.
- 2026-12-08: After three per-phrasing fixes to the model-name display filter, the maintainer asked for an SDK fix. Kruit's identity moved into the system prompt and the filter was removed (#2177), but on stage Kruit still named the model and its ID. The SDK CLI attaches its own model-identity context and a "Claude agent" prompt prefix; bare mode, which drops them, also drops all skills. The maintainer restored the filter as the net. Rule: before choosing a fix for agent output, capture the runtime's actual request (a fake API base URL) to see every input the model gets, including what the SDK adds.
- 2026-12-08: Prod ran out of Instantly's email-read allowance (20 list calls a minute, per workspace, shared with stage): the reply webhooks added on 11-29 only added reads, the five-minute read of every mailbox stayed, and a 429 paused only the one connection that got it. Rule: when a push path is added, demote the poll to a rare safety net in the same change, and key a provider's limit by what the provider counts (its workspace), not by our connection row.
- 2026-12-10: Mail moved to Instantly only (12-07), but the Gmail route had carried in-thread follow-ups to anyone already emailed and one card for a list; the outreach mailbox only answered received mail, so "send everyone who hasn't replied my WeChat" had no route for three days. Rule: when a provider or route is retired, list each capability it carried and play a journey for each on the route that remains.
- 2026-12-10: Two follow-up plays were vetoed for "the recruiter is never told a candidate replied", but the reply card quoted the candidate's email on screen; the transcript the judge read dropped that quote, and the play ended before the role's turn on the last reply finished. Rule: before reporting a "not told" veto as a product gap, compare the judge's transcript with what the page renders for the same card and check the arrival turn had finished.
- 2026-12-10: a stage recipient guard threw after the connector had already marked "write started", so a refused send was stored as an unknown outcome and the one-reply-per-email rule blocked every corrected retry. A check that runs before the provider request throws `RefusedBeforeSending`, which is never an unknown outcome.
- 2026-12-10: The role candidate table scrolls inside a fixed-height box while its "Load more" button sat below the box, so loading 30 more rows changed nothing the recruiter could see and a stage play scored it "button did nothing". Rule: a paging control lives at the end of the scroll container it pages (and loads when that end scrolls into view), and a paging fix is checked by looking at the rows on screen after the load, not at the row count.
- 2026-12-10: Adding a plain index on memory_documents(botId) (#2147) changed the plan of the memory save's read, so two simultaneous first saves surfaced a raw unique violation instead of the revision conflict; the full postgres harness caught it only at the prod release because I ran just the suites I had touched. Rule: a migration that adds or changes an index runs the full postgres harness (`pnpm test:integration`) before merge, and serializable writers that insert treat a unique violation like a serialization failure.
