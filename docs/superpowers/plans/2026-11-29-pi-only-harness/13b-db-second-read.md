# db second read: every "scanned" file in packages/db/src, line by line

Second reader for 13-db-core-line-by-line.md §4. Repo read only; nothing edited, run or queried.

## Method

- Every file below was opened line by line, all lines. Blank lines and bracket-only lines were stripped for reading; the line numbers are the file's own.
  - `recruiting.ts` was read in full, including outside the first reader's ranges.
  - `messages.ts` was read only in the gap 300-339 the first reader left.
  - `mirrored-asks.ts` and `background-work.ts` (marked "Ref" by the first reader) were read in full too.
- The first reader's "read in full" files were not re-read, except where noted: events, groups, session-inputs, conversation-session, cancel-runs, expire-stuck-run, retried-reply, closed-asks, queued-messages and thread-listing.
- The small FR files automation-rate, card-blocks, recruiting-referents, sessions, memory-config, transaction-retry, model-backups, message-thinking and stop-runs were re-read. They agree with the first reader, with no new flags.
- Where a db field looked model-facing, its caller in `packages/adapters` was opened to confirm it.
- Classes:
  - OWN: harness mechanics that Pi or Workloop already provide.
  - (b): instruction text the model reads.
  - (c): recruiting domain logic or one of the 4 guardrails (send confirmation, spend, isolation, no supplier names).
  - (d): ordinary product code.
- LOC per class are function-range counts: each function is assigned to one class, and helpers go with their caller. A flag marks a specific line inside a function and does not move LOC.

## 1. Totals (45 files or ranges, 23,011 lines)

| Class | LOC | Share |
|---|---|---|
| OWN | 3,049 | 13% |
| (b) instruction text | 64 | 0.3% |
| (c) domain + guardrails | 13,528 | 59% |
| (d) product code | 6,370 | 28% |

- The first reader had 1,242 OWN in `recruiting.ts`. This read finds 2,113, about 871 more: context adoption, provenance outside C4, read receipts, the C3 compensation, CRM ownership transfer and the shortlist gate.
- About 200 lines of (c) in `recruiting.ts` are retired leftovers (P10, verdict DELETE).
- About 290 lines in `recruiting-bootstrap.ts` are migrations that run on every startup (P10).

## 2. Per-file table

| File | LOC | OWN / b / c / d | Flags (file:line) |
|---|---|---|---|
| recruiting.ts | 9442 | 2113 / 40 / 7089 / 200 | See §3. FR rows C1 2959-3129, C2 490-559, C4 1697-1880, C5 3592-4046 + 4958-5003, C6 3148-3458, C7 2574-2596 and C9 8976-8978 are confirmed. |
| recruiting-bootstrap.ts | 1429 | 15 / 5 / 25 / 1384 | See §3.10. |
| recruiting-scheduling.ts | 1331 | 155 / 15 / 1161 / 0 | See §3.11. |
| history-retrieval.ts | 792 | 75 / 1 / 0 / 716 | FR C10 210-232 confirmed. :227 "Read them before relying on one." (Dev 7). :551-599 and :782-784 show run rows and status (`openRunIds`) to the model (OWN status). |
| mail-replies.ts | 692 | 66 / 0 / 626 / 0 | See §3.12. |
| repos.ts | 687 | 45 / 0 / 0 / 642 | OWN status at :33-45, :268, :291-292, :420, :433-460 (runs sorted into peer or background by trigger for the preview) and :500-501. The first reader said 30. |
| recruiting-global-inbox.ts | 672 | 5 / 0 / 667 / 0 | :166: the import backfill reads only runs with trigger `tool_background` and status `completed` (run coupling). |
| recruiting-contacts.ts | 625 | 0 / 0 / 625 / 0 | None. ILIKE matches only the user's own typed search. |
| recruiting-crm-sync.ts | 525 | 0 / 0 / 525 / 0 | None. The :56-62 counts are sync bookkeeping; the :518-520 sequence stats are display only. |
| usage.ts | 522 | 0 / 0 / 522 / 0 | Spend guardrail. :258-266 only an operator-domain verified email sees provider costs (structured field, fine). :518-519 fallback pricing 100 credits per USD and 0.5 margin; check against memory (P19). |
| spaces.ts | 518 | 0 / 0 / 0 / 518 | Isolation checks are correct. No flags. |
| client.ts | 392 | 0 / 0 / 0 / 392 | The regexes read DB driver errors and stack frames, not human text. No flags. |
| recruiting-search-quality.ts | 349 | 0 / 0 / 349 / 0 | P5 [FR] :258-264 `countRecruitingPeopleFoundSince` reaches the model as `peopleFound` (adapters bot-messages.ts:480). [NEW] P4: :84-163 `readRecruitingVerdictPatterns` uses a fixed facet list in code (company, title, school, major), passed into agent context (adapters recruiting-context.ts:119). :279-284 a transcript-cited fix (Dev 7 smell, code is fine). |
| recruiting-saved-profiles.ts | 348 | 52 / 0 / 296 / 0 | [FR] :36-87 `listRunToolResults` rebuilds tool results per run from effects (Pi holds tool results), counted as OWN. :214 and :274 a save requires a completed effect in this run (isolation and provenance; KEEP, it is the paid-lookup reuse of P18). |
| model-credentials.ts | 322 | 0 / 0 / 0 / 322 | None. |
| messaging.ts | 291 | 0 / 3 / 0 / 288 | (b) :122-125 default personal-bot instructions (generic, not recruiting). |
| recruiting-sequences.ts | 268 | 0 / 0 / 268 / 0 | :64-65, :71 and :121 a hard-coded list of tool names (`native_instantly_*`) reads campaign state back from stored tool results. That duplicates Pi tool results, like `listRunToolResults`, but is display only and not model-facing. |
| computers.ts | 257 | 0 / 0 / 0 / 257 | None. |
| recruiting-analytics.ts | 245 | 0 / 0 / 245 / 0 | [NEW] P5: :130 and :157-161 `newPeople` ("people first saved to the role") plus `shortlisted` reach the model through the `activity` operation (adapters recruiting-candidates-tool.ts:266-279). That is a saved head count beside N. |
| notifications.ts | 234 | 0 / 0 / 0 / 234 | Push dedupe reads run status (product notification, fine). |
| actor-db.ts | 218 | 0 / 0 / 218 / 0 | Isolation (RLS), KEEP. :46, :47 and :50 the RLS list still names `recruiting_research_tasks`, `recruiting_assessments` and `recruiting_research_actions`; drop them when those tables are retired. |
| recruiting-candidate-notes.ts | 197 | 0 / 0 / 197 / 0 | None. |
| work-metrics.ts | 193 | 0 / 0 / 0 / 193 | Operator metrics (the Workloop §6 view). No flags. |
| credential-secrets.ts | 169 | 0 / 0 / 169 / 0 | Secret handling, KEEP. |
| recruiting-reminders.ts | 152 | 0 / 0 / 152 / 0 | None. `overdueCount` counts reminders, not people. |
| board.ts | 149 | 0 / 0 / 0 / 149 | None. |
| message-embeddings.ts | 144 | 0 / 0 / 20 / 124 | Daily token cap at :36-41 and :67 (spend). None. |
| bootstrap-user.ts | 139 | 0 / 0 / 0 / 139 | None. |
| polls.ts | 130 | 0 / 0 / 0 / 130 | None. |
| connect-asks.ts | 127 | 78 / 0 / 0 / 49 | FR D8 :42-119 confirmed: card dedupe by run status `waiting_input`. [NEW] :89-93 a cross-conversation card dedupe added for one transcript (Dev 7). |
| billing.ts | 120 | 0 / 0 / 120 / 0 | None. |
| voice-credentials.ts | 108 | 0 / 0 / 0 / 108 | None. |
| external-conversations.ts | 107 | 0 / 0 / 0 / 107 | None. |
| routines-read.ts | 93 | 0 / 0 / 0 / 93 | None. |
| artifact-versions.ts | 91 | 0 / 0 / 0 / 91 | None. |
| recruiting-inbox.ts | 90 | 0 / 0 / 90 / 0 | None. |
| board-live.ts | 80 | 0 / 0 / 0 / 80 | None. |
| recruiting-history-import.ts | 79 | 3 / 0 / 76 / 0 | [NEW] :37-44 imports count only from runs with trigger `tool_background`, status `completed` and the same `initialRecruitingRoleRevision` role (run coupling). |
| scope.ts | 73 | 0 / 0 / 73 / 0 | Isolation, KEEP. |
| index.ts | 60 | 0 / 0 / 0 / 60 | None. |
| canvases.ts | 58 | 0 / 0 / 0 / 58 | None. |
| recruiting-role-delete.ts | 15 | 0 / 0 / 15 / 0 | None. |
| messages.ts 300-339 | 40 | 4 / 0 / 0 / 36 | :324 `assertRunCanWriteHistory`: a history write is gated on run status (OWN, belongs with FR messages OWN). |
| mirrored-asks.ts | 169 | 169 / 0 / 0 / 0 | OWN in full: copies a delegated card into the parent conversation (Workloop pattern, cited at :32). REPLACE WITH Workloop child-approval routing. |
| background-work.ts | 269 | 269 / 0 / 0 / 0 | OWN in full: status composition, "what is running" from run rows. [NEW] P10 :23-24 stale "retired quality check" comment. |

## 3. Findings in detail (new = not in the first reader's report)

### 3.1 Bug: a Stop-cancelled search loses paid people [NEW]

- `recruiting.ts:4734-4737` says a run stopped with Stop (`STOPPED_TURN = "turn_stopped"`, cancel-runs.ts:14) keeps the paid people.
- But `saveUnassessedCandidatePage` (`:4928-4940`) updates with `run: {status: "running"}`.
- A cancelled run therefore matches 0 rows, `IsolationError` is thrown, and the save rolls back. The comment's intent is dead code.
- P11 (a silently skipped batch) and P19 (paid results lost).

### 3.2 Checkpoints that refuse a step on information (not a real outside-send confirmation) [NEW]

- :587 and :3588 `validateRecruitingBrief` also runs on reads (`roleSnapshot`, `roleRevisionWorkspace`), so a read can throw.
- :348-352 `validateArtifact` refuses a save on a hash mismatch.
- :2751-2757 `intent.basis: "inferred"` returns `needs_clarification` and refuses the role save. That is code deciding that a question must be asked (P6, P14).
- :8607-8622 the shortlist is refused unless a `recruiting.context.adopted` event exists for this run (`requireResearchAdoption` :3997-4045, called at :8620).
- :2205-2368 a native hold/pass decision needs a recruiter message with a `recruitingFeedback` block. P17 says hold/pass is internal; only a rejection send needs confirmation.
- :1912-2005, :2135-2197, :2528-2563 and :9177-9199 provenance outside FR C4:
  - `verifiedFeedbackChoice`, `candidateDecisionTarget`, `feedbackContextInTransaction`;
  - `listRecruitingFeedback` hides unverified feedback from the model.
- :3461-3555 `recordRecruitingWebMaterial` and :3057-3067 are read receipts that feed C1.
- :1590-1689 `mergeRecruitingRoleUpdate` exists to work around the C3 brief checkpoint (its comments say "refused three times").
  - It also derives rule effect reject/flag from priority (:1640-1653), which is code deciding must-have (P4).
- :5968-6112 the CRM write approval display needs `get_crm_candidate_review` read in this run first. That is a read-first gate on an internal CRM write (P17).
- recruiting-scheduling.ts :1248-1307: a booking confirmation needs a `get_booking`/`get_event` readback in the conversation (read-first gate).

### 3.3 Code-written text that tells the model what to do next (Dev standard 7) [NEW]

- recruiting.ts:
  - :129-136 "This is a fixable check, not an outage."
  - :348-352 "cite the file as the reader returned it."
  - :641-644 and :717-720 "open a new role with delegate_work" (names a tool).
  - :1425-1428 "Prepare a sourced brief before editing search filters."
  - :1543-1549 "pass force to archive".
  - :5356-5358 "Call again without cursor…".
  - :9138-9141 "a round is recorded by recruiting_research operation calibration_round with ten exact candidateKeys".
- recruiting-scheduling.ts:
  - :836-839 "Pass the candidate's emailId…";
  - :864-865 "book its sender or leave emailId out";
  - also :1083-1085, :1111-1112 and :1208-1211 "Reconcile…".
- history-retrieval.ts :227 (see the table).
- mail-replies.ts :325-371 `findWaitingCampaignSend`, which compensates case by case for specific transcripts:
  - after a decline, no new card is shown until the recruiter writes anything;
  - the first identical re-ask after a decline is "refused once" (`instantlyUnchangedRefused`).

### 3.4 Regex or word lists on human-written text (P9) [NEW]

- recruiting.ts:1241-1246 `keepNumberedTitle`: a regex on the title (a 4-6 digit number that is not a year) refuses a rename and keeps the old title.
- recruiting.ts:3364-3377, inside C6 `fillRecruitingRoleArgs`: a substring `includes` match of a fact value against recruiter message text decides which message is cited. `/^human/i` on an id is structured and fine.
- recruiting.ts:8940-8959: the calibration-round error suggests people by name, derived from a key regex. That is naming, which P7 forbids for identity.

### 3.5 Second people counts (P5) [NEW unless marked]

- recruiting.ts:4786-4788 `newPeople` in the save_search tool result. It flows through adapters executor.ts:6279 and recruiting-tools.ts:602 and :649.
- recruiting.ts:8188-8259 and :8439-8442 `counts {sourceRows, candidates, identifiedCandidates, shortlisted}` plus `total` in `listRecruitingCandidates`, shown to the model (adapters recruiting-candidates-tool.ts:450).
- recruiting.ts:5705-5717 `discoveryCount`.
- recruiting.ts:8737-8754 `listRecruitingFitCandidateKeys` (the Strong/Promising set), used as a count by adapters recruiting-round-check.ts:139-140.
- recruiting-analytics.ts:130 and :157-161 `newPeople` and `shortlisted` (see the table).
- [FR] recruiting-search-quality.ts:258-264 `peopleFound`.

### 3.6 Own scoring formula or grade words (P2) [NEW]

- recruiting.ts:4650-4656 `SEARCH_MATCH_TIERS` whitelist (Strong, Promising, Uncertain, Partial). Rows with any other tier are silently ungraded (P11).
- :5494-5500 `rankingValue` weights: 0/1000/2000/3000 plus (100 − score); provider tiers 5000+.
- :5546-5555 score-scale guessing: a 0-10 or 0-1 score is converted to 0-100.
- :8414 tier array.
- recruiting-bootstrap.ts :52-58 [FR] and :1301-1307 [NEW]: `ADDED_TOOLS` adds `agent_run` for the "scale-out wave", so first and later rounds use different searches. The :52 description "people search for quick calibration rounds" and the :55-57 "graded unknown" comment are stale against the 11-27 decision of one deep search.

### 3.7 Retired or leftover code (P10) [NEW]

recruiting.ts:
- :3915-3995 `savedResearchAction` ("Research tasks are no longer started"), while :4328-4463 `listRecruitingResearch` still lists them;
- :4495-4505 save_grades from the "retired quality check";
- :5455-5456 and :5532-5545 `RECRUITING_GRADE_NONCE_PREFIX` and grade_pages;
- :8160-8161 the "4 was the retired…" comment;
- :8716-8735 `autumn:` key stripping (Autumn is retired), plus compensation for the model's key shape;
- :9314-9321 `autumn:` legacy view keys;
- :8878-8882 stale docstring: "every person must be new" is not enforced there.

Elsewhere:
- recruiting-bootstrap.ts :1089-1128 `retireReviewer` is a migration that runs on every `ensurePlatformServices` call; legacy adopt :324-422 and backfill :1130-1280 [FR].
- background-work.ts :23-24 stale comment.
- actor-db.ts :46-50 RLS entries for retired research and assessment tables.

### 3.8 OWN run and effect coupling [NEW]

recruiting.ts:
- Every effect completion requires `run: {status: "running"}`: :2351-2352, :2811, :4934, :7857, :8697, :9009.
- :4095-4097 `requireLiveRun`.
- :2844-2957 `recordRecruitingContextAdoption`: a per-run context artifact that sets `run.initialRecruitingRoleRevisionId` (OWN context; FR cited only 2844-2870).
- :6525-6699 CRM import ownership moves across runs by run status (LIVE lists at :6570 and :7758).
- :7966-7980 CRM sync status is derived from the owner run's status.

Elsewhere:
- recruiting-scheduling.ts reads count only from runs whose `initialRecruitingRoleRevisionId` equals the current revision (:284-285, :354-355, :647-650, :796, :944, :965, :1019, :1256). A mid-conversation role revision invalidates the calendar and email reads already made. :812-814 coupling to trigger `recruiting_checkin`.
- mail-replies.ts :474-477 `canAnswer` is tied to `run.status = "waiting_input"`; :224, :286-296 and :382 LIVE_RUN_STATUSES dedupe.
- recruiting-bootstrap.ts :381 and :509-518 upgrades wait on run status.
- recruiting-global-inbox.ts:166, recruiting-history-import.ts:37-44 and messages.ts:324 (see the table).

### 3.9 Kept: guardrails confirmed correct

- Send guard on the reply path: recruiting.ts :6115-6176 and :7189-7865. It needs get_email/CRM reads in the run, and `requireCandidateConsideration` blocks at :7372 and :7482.
- Send guard elsewhere: recruiting-scheduling.ts:740-748 refuses the candidate as interviewer (structured); `internalCrmEffectRun` :5818-5848.
- Isolation: requireThread, requireRole, requireRun and validateArtifact ownership; recruiting-bootstrap.ts personal-space isolation :748-760 and :789-801; spaces, scope and actor-db.
- Spend: usage, message-embeddings cap, billing.
- external_effects idempotency for real outside sends.

### 3.10 recruiting-bootstrap.ts details

- Mild [NEW]: supplier names "FullEnrich" and "Instantly" appear as service names at :43 and :66. If the connections UI shows them to recruiters, that breaks the no-supplier-names rule (P13).
- The rest is P2/P10, see §3.6 and §3.7.

### 3.11 recruiting-scheduling.ts details

- FR C8 :302-360 and :832-846 confirmed.
- The rest is §3.2, §3.3 and §3.8.

### 3.12 mail-replies.ts details

- The campaign compensation is in §3.3; the card and run coupling is in §3.8.

## 4. Still not verified

Code: zero. Every file and range listed above was opened line by line in this session, and each model-facing claim was traced to its adapters caller.

Two items depend on production data rather than code:

1. Whether the legacy adopt and backfill code in recruiting-bootstrap.ts still has work to do.
   - needs staging read: `SELECT count(*) FROM bots WHERE "recruitingRevision" < <BACKFILL_REVISION>;`
   - and: `SELECT count(*) FROM users WHERE "recruitingBackfillCursor" IS NOT NULL;`
   - Use the column names from schema.prisma; this reader did not run either query.
2. Whether rows with a tier outside SEARCH_MATCH_TIERS exist (§3.6, silently ungraded).
   - needs staging read: `SELECT result->>'tier', count(*) FROM recruiting_candidate_occurrences GROUP BY 1;`
   - Use the tier field's actual location per schema.prisma.

The Stop bug in §3.1 is proven from code. A staging repro would be a Stop during a first-round search followed by a check that the page row is absent; it was not run.
