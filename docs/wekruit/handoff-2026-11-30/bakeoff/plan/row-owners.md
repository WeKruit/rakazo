# Plan rows: owner and status (reconciled 11-30 03:05 UTC against stage git log and every owner thread)

Every row of plan §5 (docs/superpowers/plans/2026-11-29-pi-only-harness.md) plus every gap raised on 11-29/11-30. "Merged" = on origin/stage. Staging runs 5e7c736 (deployed 02:37); merges after it (#2043–#2047) are not deployed yet. "Verified" only after the staging gate.

| Row | What | Owner | Status |
|---|---|---|---|
| W1a | tool errors | plan thread | merged #1945 |
| W1b | mail send outcome | plan thread | merged #1946 |
| W1c | queue keepExisting + shutdown | plan thread | merged #1952 |
| W1d | model timeouts / retry / fallback | plan thread | merged #1953 |
| W1e | crash recovery lease states | background (…RbLaQeHdiQ4o95dZ3GqY8H) | merged #1981 |
| W1f | usage not lost | plan thread | merged #1957 |
| W1g | monthly account cap $200 | plan thread | merged #1957, $50 credit removed #2005; prod migration on morning list |
| J, J2 | recruiter journeys | plan thread | merged #1948, #1951; ported to model emulator #2038 |
| 0, 2a, 2b | evals on new runtime, delete old runtime | evals (…59MjyPQiCNvyHuQPGtXkmo) | merged #2009, #2013, #2021 |
| R1 | cards and send confirmation | plan thread | merged #1962; race fix #2032 |
| R2 | stop and continue | plan thread | merged #1968, #2036 |
| R3a | mobile role chat | R3–R7 (…Pym2z3yUU9PSoYSzG27haz) | merged #1971 |
| R3b | "what it's doing now" / "while you were away" one-line facts (E16, E17) | R3–R7 | merged #2049 (e78176d); journeys whats-it-doing-now, away-then-catch-up, what-happened-since-yesterday, progress-and-where in final gate |
| R4 | sending view gaps | R3–R7 | merged #1984, #1998 (Send now), #1989; do-not-contact button merged #2052 (10e070b), journey do-not-contact-button in final gate |
| R5 | limits in plain words | R3–R7 | merged #1994, #1997 |
| R6a | replies not missed | plan thread | merged #1958 |
| R6b | replies into session | background | merged #2007 |
| R7 | archive / requirement edits | R3–R7 | merged #1990, #1988 |
| 1 | dead code | plan thread | merged #1954 |
| 3 | one model setting | models (…2ws4MuBbKAjFqNNJuCzMTX) | merged #1996 |
| 4a | recruiting context built once (no role-context message on second run) | runner D (…Rxd6o3Nz3XfMXMFs4UNMdG) | merged #2048 (fc2067b0) |
| 4b | generic context via before_run; per-turn "changed" notices deleted; facts-only text | runner D | first half merged #1960, #1980; rest merged #2051 (1f485407) |
| 5-contract | runner contract | plan thread | merged #1955, #1967, #1969 |
| 5-W1 | runner A builtins | runner A | merged #1977 |
| 5-W2 | runner B recruiting tools | runner B | merged #1961, #1982, #1997 |
| 5-W3 | runner C connectors, ledger | runner C (…HBaxgw17chJUGVCzVwKQaE) | merged #1963, #1992 |
| 5-W4 | runner D host | runner D | merged #1973, #2028, #2040 (routine check), #2043 (owner-rule card) |
| 5-cutover | switch to runner | runner D | merged #2016, #2018 |
| 5-delete | delete executor layer (+ Cal.com leftovers, create_space in EXPLICIT_APPROVAL list, executor second counts, ledger duplicate replay + refs-only search effect, context artifact writer) | runner D | merged #2075 (a27f198d); harness-models.ts stays 217 lines (no dead code); create_space kept in EXPLICIT_APPROVAL (only external-trigger refusal fact) |
| 6 | guardrails in before_tool | plan thread + D | merged #2001, wired #2016, card #2043 |
| 8 | background work as jobs | background | merged #1999, #2007 |
| 9 | memory tool | memory (…RTrEgBHNcTVXiv6LnyxLF9) | merged #1972, #1974, #1978, #1980, #2045, #2047 |
| 10 | migration leftovers | memory (stores) + data-cleanup (…3HwgF4f32upc4Hc4D6n46B) | memory stores merged #2025, #2026; dead tables #1987; seedSession replaced by room catch-up #2069 (ac16419); research task/action tables + calibration status dropped #2062 (77487cf); DONE |
| 11a | RLS on every user table | RLS (…FruaZorAg4p2D1iEXRaEG6) | merged #1983 |
| 11b | tools on actor role | RLS | merged #2022; on staging with ACTOR_DATABASE_URL |
| 11c | remove privileged connection | RLS | merged #2050 (8b6472c): whole session driver on actor role, definer functions for sender claims + monthly spend. Queue/claims/jobs/provisioning/auth keep a service role (Supabase pattern, decided 03:20). merged #2055 (96be4b2): RLS on recruiting_role_campaigns, recruiting_sending_mailboxes, child_jobs (all 11-29 tables now covered) + definer check for campaigns bound by another account. #2064 (a99211d): RLS on every remaining user table (cloud_agents, external_conversations/messages, messaging_*, boards, tickets, ticket_comments, sending_mailbox_assignments; 92 protected); deployment-owner actions on other accounts use the privileged client. OPEN decision: cross-account agent network (connect_agent/message_agent) cannot work under RLS. Staging not verified yet |
| 12a–12c | developer features + old memory provider | dev features (…EDoidcQZBUVi9QEQv8PeVc) | merged #1993, #2014, #2019, #2025, #2026 |
| 13 | single-role experience | final gate | in J |
| 14a | sending bugs | sending (…NuPfeJTmcnL9FQ2QfmCiZR) | merged #1966, #1984, #2024, #2031 |
| 14b | search | search (…RUp7HYxss267Xd9SeZ3vre) | merged #1959, #2000, #2004, #2023, #2027; ref-only effect in 5-delete |
| 14c, 14d | Jev full profile, one count | Jev (…2L9QCpsvQKWTpFfzwCJTsL) | merged #1976, #1991; re-check tool #1997; SQL rescale removed #2000; executor second counts in 5-delete |
| 14e, 14f | supplier names | vendor names | merged #1979, #2029, #2030 |
| 15a–15c | frontend sync, cards, send | frontend (…XFcUuyWFD6N8A8WjpigV4Q) | merged #1985, #2003, #2012 |
| 15e | one account-level stream from the data layer; no lost progress on reconnect | frontend | DONE #2057 (a77bed0); role rows on recruiting changes + sidebar re-read removed in #2063 (2c286a1) |
| 15f | UI tables as one-way projection of Pi records | frontend | PART 1 DONE #2063 (2c286a1): replayable projection (piEntryId, projectedSeq CAS, replay on open, usage kept without run). PART 2 DONE #2083 (db6dfd0): tasks and attempts tables dropped, prompt on runs, taskId out of contracts |
| 16 | data stored once | data-cleanup + cuts | class E merged #2002, #2015, #2017; class D merged #1992, #2008, #2024, #2031, #2023, #2027; retired research actions' artifacts deleted in #2062; per-run context artifacts + readers deleted #2079 (22acb53), events kept (never rewrite events), bucket objects removed by release step; DONE |
| 17 | first ten in 60 s | background | merged #2010 (report-only until it passes twice) |
| hand-off | §0 rows, appendix 1–2 | hand-off | merged #1988, #2011 |
| cuts | email lookup / replies / scheduling / role data | cut threads | merged #1964 / #1956, #2046 / #1995 / #2008 |
| CRM facts + reply dedupe | required (user 02:26) | replies (…E4cYntdcRK2MaxpKqpcCrH) | merged #2046 (journeys added, to run in gate) |
| main-chat account memory | gate memory failure | memory | merged #2045, #2047 |
| migrations out of boot | P3009 / statement_timeout | plan thread | merged #2041, #2042, #2044 |
| integration/CI fixes | stage green | plan thread | merged #2020, #2034–#2039 |
| small leftovers | teaching stop before run row exists; two-bot cold-boot "Computer is busy" | runner D | merged #2054 (3a56ef96) |
| one-off email without a role | | — | decided NOT built: user 11-27/11-28 "all work belongs to a role; main chat does no operations" stands |
| full staging gate | every row above, end to end | plan thread | RUNNING on 5e7c736; redeploy with #2043–#2047 next |


## Open rows — to build

| Item | Owner | What remains |
|---|---|---|
| 5-delete | runner D | delete executor layer and its riders, after green gate |
| small leftovers | runner D | teaching stop before run row; cold-boot "Computer is busy" |
| 15e | frontend | one account-level stream |
| 15f | frontend | UI as projection of Pi records |
| 11c | RLS | done: #2055 merged (RLS on the three 11-29 tables) |
| 9 rest (§5c ≤300) | memory (…RTrEgBHNcTVXiv6LnyxLF9) | memory-tools.ts is 418 lines; delete memoryCallReadsOnly + describeMemoryWrite (only executor.ts:4678 and approval-ask.ts:95 call them) right after 5-delete, then trim to ≤300 |
| §5c harness-models size | runner D | harness-models.ts 217 lines vs ≤200 (timeouts ≤120 + fallback ≤80); trim with 5-delete |
| 10 / 16 rest | data-cleanup | done: seedSession #2069, research tables + calibration column #2062, context artifact rows #2079 |

## Decisions taken tonight (maintainer 17:14: no questions, take the recommended option)

- 11-30 03:10 R3b (R3–R7 thread): "while away" = since the recruiter's previous message in the same conversation (no idle threshold, no read-receipt state), told once; role state reaches the model as run facts from one db read (readRoleActivity); no new sidebar text line (the dot, role link and progress line already read the same rows); a per-role line can follow 15e.
- 11-30 03:45 R3b sidebar line (R3–R7 thread): each role row shows one line from the same records as the run facts: the existing "Needs confirmation" / "Needs input", or "Searching…", then "N people shown" (only new copy). Built on 15e: the account stream's role frames carry shown and searching; a role-scoped recruiting change re-reads the role list on the web (at most every 2 s) for those two facts only, because the stream deliberately does not re-read the roster on recruiting changes.

- 17:20 R4 E13 Send now (R3–R7 thread): the page's Send now opens one confirm dialog on that queued, already-confirmed email (recipient, content, new time = now); pressing it is the recruiter's one confirmation (P17, maintainer 15:44); the page changes the send time through the existing business service; no chat message typed for the recruiter, no second card.
- 17:20 R7 one-off email (R3–R7 thread): kept the maintainer's 11-28 14:17 decision (all work belongs to a role; main chat never writes an email); no instruction change.

- 17:16 Runner A (#1977, merged to stage): the builtin approval and refusal checks (owner rules, webhook-run card, messaging-run create_space refusal, memory write after outside text) are not in the tool definitions; runner D carries them at cut-over through the step 6 guardrail module. Listed in the PR.
- 17:15 $50 starting credit → replaced by the monthly $200 cap (card closed on the recommended option; worker removing the old check).
- 17:12 Step 6 guardrails: plan thread builds one before_tool/after_tool module with parity tests; runner D wires it at cut-over.
- 16:47 Contract gap (B): SendRequest.kind/evidence, dispatches(), prepareSend {settled}; one connector-send function in C (#1967).
- Old semantic memory provider → 12c thread after cut-over; class D pieces → C/D, search cut, sending cut.

- 14c/14d (Jev thread): not-checked people carry the assessment line "Not checked - <why>"; new judgements store "partial" (old medium/weak rows unchanged, read as Partial); the round line shows one number and "still searching" instead of "N still to come"; score cells show the search's raw value; the "N people added" chat line and its hook are deleted. Class E storage (saveRecruitingAssessment, judgingRoles) handed to the data-cleanup thread to do in one PR.

- 17:30 Email lookup cut (#1964, merged to stage): one route (the enrichment connection lists only find_emails; remote tools refused; job-ownership check and remote polling deleted). A lookup still running keeps its id per person; a re-ask or a concurrent ask reads it, unpaid, and later sources wait (E48). Results name sources by place (1/2/3), no supplier names; old receipts still read. paid_lookups (W1g pricing) unchanged in meaning. Overlap note for the vendor-names thread: 14e for contact-lookup.ts is done here; tool names (14f) untouched.

- 17:35 14e (#1979, merged to stage): platform connections named "Contact lookup" / "Email sending" (bootstrap + data migration 20261129180000, renames only preset rows still carrying the supplier name); mail tool texts and errors neutral; the no-supplier instruction lists no brands. Gmail, Google Calendar and HubSpot stay nameable on connect cards (the recruiter connects them). 14f (after cut-over): neutral tool names, own descriptions for platform remote tools, provider error bodies owner-only, delete reply rewrite.

- 17:40 Step 3 one model setting (#1996): an unpriced model is charged at the price table's highest rate per bucket (refused only when the table prices nothing); usage records store Pi's own call cost, the number the run limit and monthly cap read; the backup-model list (0 rows prod/staging) is removed with the per-run fallback that only it fed, Pi same-model retry kept; fast-model routing removed; the operator effort picker left as is (no effect on the session path, for a later cut).

- 17:45 D11 part 1 + rank_scope (#2000, search cut thread): the candidate list no longer reads the saved provider body; old rows' match cells copied once by migration 20261129180000_backfill_candidate_match_fields (data only; reverse not needed, the old code reads filled rows the same way). Staging gets it at the one staging deploy (prisma migrate deploy), not applied by hand, so the migrations table stays consistent. Scores sort and show as the search sent them (no 0–10 scaling, no "7/10" conversion, no rounding or clamping); only the grade-band ranking bounds the in-band score so bands cannot overlap.

- 17:40 Step 6 cards outside send tools (P17): create_space/delete_bot (internal, owner-only) run with no card; auto review only on send tools; owner require-approval rule, webhook-started run, memory save after outside text in a reply check-in on non-send tools stay refused (isolation/injection guards). D must pass loadApprovalRules (fail closed).
- 17:55 D11 part 2a (#2004, search cut thread): saved people get profileFacts and reason columns, written beside the unchanged effect body; migration 20261129210000_candidate_occurrence_profile_facts (additive, IF NOT EXISTS, reverse in file). Not applied on staging by hand: the Supabase tool reaches only the project's postgres database, not the app database, so it applies at the one staging deploy. Readers switch and the effect shrinks in 2b after the cut-over.

- 17:50 Class D §2, role/candidate data cut (#2008, merged to stage): (a) a role save's receipt keeps only status, changed, source, roleId and roleRevisionId; a repeated save answers from the role's own record (shows the role as it is now). Data migration 20261129210100_role_save_receipt_ids rewrites older receipts, and down.sql rebuilds a copy from the revision rows (exact earlier bytes only from a backup). It applies on staging at the one staging deploy (no staging DB access from this thread). (b) The CRM binding keeps its receipt as its record, because imports made under an older binding still name that binding, and one column on the role would lose its target. Reading a binding no longer re-derives the target from the CRM read effect or re-checks the approval answer, so runner C can delete CRM read rows. (c) Shortlist: already in its own columns (shortlisted, shortlistedAt, shortlistMessageId), and the effect keeps ids only, so nothing to change.

- 17:42 Pre-deploy reads (pre-deploy-reads.md): no account over $200 on prod (max $13.87) or staging (max $134.18), model spend only; 213 pending effects on prod → D maps every kind, unknown kind = cancelled + fact.

- 18:10 15a–15c (frontend thread; #1985, #2003 merged, 15c PR to follow): (a) a reconnect resumes from the cursor only; mobile reads the same thread stream through a small adapter instead of its own poll. (b) Card state is decided by the server at read time (open while its run is live, connect card open until sign-in, closed when the run ended); a run's end event carries the cards it closed; no DB write or migration for older cards. The client's timed-out reopen rule is deleted (R1: cards never time out) with its "We can't continue without your answer." line. Calibration votes show on the open card of the run that recorded the round. Round panel words: "People to review", "Review these N people first", "Feedback on these people:", "These people look good. Find more." (c) One send function in core for every composer; the server reads only mention chips (a typed "@name" or "@everyone" in the body no longer wakes anyone; the coordinator takes it); `addressing` and `interrupt` deleted; the echo settles by the send's nonce, which the message event now carries.
- 18:20 D11 part 2b (#2023, search cut thread): list profile facts, profile projection, round-list reason and imported-list emails read the saved row (new profileSourceEffectId + email columns); migration 20261129220000_candidate_occurrence_saved_row_facts copies old rows once (reverse in file), applies at the staging deploy. The effect body stays until the autosave reuse and the runner ledger's duplicate replay rebuild rows from the saved rows.
- 18:35 D11 autosave half (#2027, search cut thread): a later save_search rebuilds reused people from their saved rows (new `shown` column; migration 20261129230000_candidate_occurrence_shown copies old rows once, reverse in file, applies at the staging deploy). Ledger replay and the refs-only effect go with runner D's delete PR (plan thread 18:14).
- 04:45 (11-30 UTC) P14 New role form (#2080, 4adfb0c, search cut thread; option (a) from plan thread): the form posts the JD to the main Kruit chat with a structured newRole field; run facts state the recruiter asked to open it as a new role; Kruit opens it with new_role. Form's own createGroup+followUp route and CreateGroupInput.role removed; ui-regressions title check updated. No migration. Eval: ui-regressions --only title + jd-searches-first at the final gate.

- 18:40 14f (#2029, merged to stage): the model sees platform tools as people_search__* / contacts__* / mail__* (web_search_advanced_exa → web_search_advanced); stored names (effects, events, cards) unchanged, guards and run projection map back. Tool-search group "instantly" → "mail" in instructions. hideVendorNames / hideVendorBlocks / createVendorNameStream deleted with every caller; screens use the service record's neutral label for source names, saved free text is shown as stored (P9). No old-name alias: in Pi only active tools resolve and every active tool is sent to the model, so an alias would show the brand again; an old name in history gets Pi's "Tool X not found" and the model uses the listed name. Follow-up done in #2030 (merged ~19:00): platform remote tools carry our own descriptions and only their schema's structure; a provider error is a neutral fact for the model (out-of-credits kept), the raw text in the server log (mcp.call.provider_error / mcp.call.failed), not in the stored effect.

- 20:20 Integration findings (tonight rule, recommended options): (1) destroyBot didn't stop session runs → fix now, in tonight's deploy; (2) journeys suite ported from keyword-deciding ScriptedAgentRuntime to the model emulator (P9), test-only, doesn't block deploy; (3) owner approval rule on a non-send tool now refuses instead of a card (step 6 decision 17:40), kept.

- 11-30 02:10 Harness decisions (user: "these are harness layer", decide by Pi/industry):
  - Reply dedupe: KEEP, as the EffectLedger idempotency key (same approvalEvidenceHash + recipient thread = one send; Stripe-style idempotency keys, Pi replay "never"). CRM check before a reply: NOT a blocking preflight; the reply tool returns the CRM facts as information (agent behaviour = information, never a checkpoint).
  - One-off email without a role: allowed. It is a send like any other (one confirmation card, whichever sender is connected); recorded on the role when one is given, else on the account. No role is opened for it.
  - Non-send tool under an owner approval rule: show a card instead of refusing (Claude Code PreToolUse "ask" decision), using the same paused-call mechanism as ask_user/request_takeover; webhook-started runs and memory saves after outside text keep refusing (injection guards).
  - Staging DB writes never need the user's approval (user 02:07).
- 11-30 03:40 15e (frontend thread, #2057): recruiting tables announce changes by row triggers (no list of writers); a recruiting frame makes the client refresh the account's recruiting views (coalesced 1 s); code-emitted recruiting.changed thread events kept (thread stream, R3b); mobile not on the account stream yet; progress frames carry the whole reply up to 3,500 bytes, then deltas.

## Being built, not questions (user 11-30 02:26, …C5mSMEv94bL4YuVR97khSf)
- CRM check before a reply (facts in the tool result) + same-reply dedupe via the effect-ledger idempotency key → replies thread, D supports.
- One-off email without a role: NOT built. The user's 11-27 decision (candidate mail only through a role conversation; main chat does no operations) stands (P12).
- CRM facts in the reply wake + one reply per candidate email: merged #2046 (89866f7). Journeys candidate-writes-twice and on-hold-candidate-replies are added to the gate.
- Main chat memory for account-wide preferences: #2045 (3e29f2f).
- Non-send tool under owner rule = card through the paused call → D.
- Routine check command → D.
- Class E: the first grade stays (already approved); the rest follow P2/P3, decided by the Jev thread.
- Expo dependency drift → frontend thread. GitHub Actions: the user said leave it (02:08).
- 11-30 03:55 15f part 1 (frontend thread, #2063): a replayed reply carries its text only (steps lived in the dead owner's memory); usage with no run is kept with runId null; usage with no entry id still skipped (model unknown); replay runs when a worker opens a session it did not seed. Part 2 (tasks→runs, delete attempts) goes on top of runner D's 5-delete PR, per plan appendix 11 class A ("after PR7 or merged with it").
- 11-30 04:55 15f part 2 (frontend thread, #2083): tasks+attempts dropped (backfilled prompt onto runs.prompt, down.sql rebuilds); a requeued run counts as rescued in work metrics; taskId removed from the Run contract and threads.send result (no client read it).

## Morning list (not allowed without the maintainer)

- Production: run migration 20261129213000_person_assessments outside container boot (on staging it outran Modal's boot window and left P3009).



- Production read-only count of space_memory_configs before the production release that carries #2026 (drops the table and its provider credentials).

- Production: 11 pending Cal.com effects (create_booking 8, reschedule_booking 3, status intended) → mark cancelled (production write). New runner treats unknown kinds as cancelled with a fact, never runs them. **11-30 02:08: user approved ("取消"); release thread cancels them.** Other prod migrations besides #2024/#2031 still need approval.



- Production migration 20261129170000_account_monthly_spend_cap (W1g) and any other production migration.
- Production writes of any kind; Key/Secret changes (e.g. ACTOR_DATABASE_URL for RLS on production, Gmail push topic).
- Real outside sends; new paid spend beyond the standing test limits.

- Production migration 20261129200000_drop_space_backup_models (#1996; prod table has 0 rows).
- Production migration 20261129180000_backfill_candidate_match_fields (#2000; data-only copy into NULL matchFields rows).
- Production migration 20261129210000_candidate_occurrence_profile_facts (#2004; two nullable columns).
- Production migration 20261129210100_role_save_receipt_ids (role save receipts keep ids only; data rewrite, back up external_effects rows of kind recruiting_role first).
- 18:20 Steps 0/2a/2b merged to stage (#2009, #2013, #2021). 2a: team-chat judge deleted; ambient team-chat messages now reach the bot only from senders configured as actionable. 2b decision (no question asked, tonight rule): auto-review in executor.ts still calls runtime.run, so PiAgentRuntime is replaced by PiCompletionRuntime (one-shot pi-ai completeSimple on createAccountModels, usage priced from Pi's cost total like run-projection). Runner D: at cut-over, when auto-review goes, delete pi-completion-runtime.ts and the `runtime` dep (describe().capabilities.scripted is its only other use). Also deleted pi-session (JSONL recording), pi-image-context, thought, model-context, pi-cache-retention, Docker computer replay + its manual workflow, test:pi. pi-runtime.ts keeps only helpers the session files import; the tools/parameters re-export stays for agent-session/tools (5-delete).
- Production migration 20261129220000_candidate_occurrence_saved_row_facts (#2023; two nullable columns + one-time copy into empty cells).
- APPROVED by user 11-30 10:02 (…LjSLxwmPZnWYMMCCSCFJ2Q), passed to release thread: Production migration 20261129200000_role_campaigns (#2024; moves 119 instantly_role_campaign receipts into recruiting_role_campaigns and deletes the copied receipts; back up external_effects first; down.sql reverses).
- APPROVED by user 11-30 10:02 (…LjSLxwmPZnWYMMCCSCFJ2Q), passed to release thread: Production migration 20261129233000_sending_mailboxes (#2031; copies completed sender receipts into recruiting_sending_mailboxes, deletes instantly_sender_default receipts into defaultAt, moves draft readbacks onto role campaign rows; back up external_effects and recruiting_role_campaigns first; down.sql reverses). Apply after 20261129200000.
- Production migration 20261129230000_candidate_occurrence_shown (#2027; one nullable column + one-time copy into empty cells).

## Plan §6 decisions still marked 待定 (checked 11-30 03:40; product choices, not harness)
- Recruiters bring their own model/voice: 12b left Models/Voice untouched pending this.
- Keep schedule_* on recruiting agents (schedule-tools.ts 771 vs ≤300 waits on it).
- Other services recruiters had already connected before 12a narrowed the list: needs a prod count first.
- E46 boundary "Kruit keeps N unshown" (P2/P3, P12).
- headhunter-agent's own scoring formula: that repo's call.
- Appendix 21's 33 unverified items: covered by the final gate journeys.

## §6 choices decided 11-30 03:40 (standing rules, no question to the user)
- Own model/voice for recruiters: NO (P18 + "platform inference, users connect only Gmail+Calendar, never ask for keys"). Models/Voice settings leave the recruiter product → dev-features thread.
- Recruiting agents keep schedule_* (follow-ups/routines are product); schedule-tools.ts 771 → ≤300 → background thread: DONE #2067 (2f575fca), 263 lines; editor update moved to routine-update.ts.
- Services connected before 12a: keep rows, hide from recruiters, no deletion → dev-features thread.
- E46: every returned person is shown; ten is review size, not a cap; missing must-have listed last + marked (P16) → R3–R7.
- headhunter-agent scoring formula: checked 03:36 — that repo has its own calibration-loop scorer and never receives the search grade; Kruit doesn't use it. Outside this plan (§6: that repo decides); no change.
- Extra §5c riders: memory-tools.ts 418 → ≤300 after 5-delete (memory thread); harness-models.ts 217 → ≤200 (D, with 5-delete).

## Gate 5e7c736 (03:36) → fixes
- Tools lost account identity (83/205 calls "requires an actor") → #2053 (3024057) merged; verify 0 such errors after redeploy.
- Gate gaps → gate-gaps worker: F7 whole single-role journey (only uncovered expectation of 107, expectations-journeys.md), card-e2e booking off Cal.com onto Google Calendar, ui multi fresh chat, first-words-en connection facts, lone "？" per-turn text, ui title slow first call.
- onemail mail-service 429 → sending thread (Retry-After, failed result).
- 50/69 journeys need release-thread fixture accounts → release thread runs the gate after redeploy of a30545c+.
