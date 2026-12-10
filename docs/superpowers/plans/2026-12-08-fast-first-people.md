# Fast first people: a quick search beside the deep search, graded by the judge

Decided by the maintainer on 2026-12-08 (thread "Make long candidate searches reliable"):

- A person appears in Results as soon as we have their profile fields: LinkedIn, title, company,
  location and education. A name alone is never shown. The grade can arrive later, and its cell
  shows a loading state until then.
- A quick search runs in parallel with the deep search. Whichever returns first is shown, and
  everything is merged, with no person shown twice (by LinkedIn URL, P7).
- The chat shows a live table card that fills and loads in real time. The chat list message is
  posted only when a batch has returned.
- Quick-search people are graded by the judge (Jev). Each hard requirement gets Jev's level and
  the profile passage Jev selected, and no written reason. A spoken-language requirement keeps
  using the configured language check.

Measured on 2026-12-08 with 15 people × 2 roles (`/mnt/project-files/eval/runs/2026-12-08-grading-compare/`):

| Step | Time | Cost |
|---|---|---|
| Exa `/search` (people category, full profile text) | 1–1.5 s | $0.012 per 15 people |
| Jev, one request per person, 15 in parallel | 1–5 s | — |
| Exa agent_run, effort low | 27–30 s | $0.025 |
| Exa agent_run, effort auto | 90–99 s | $0.22 |

Jev agreed with the deep search on 105 of 120 requirement verdicts. Our own steps on stage took
71 s of a 111 s first list. Cutting them is separate work on the same branch.

## Principles this changes (AGENTS.md, same PR)

- P2: a person's first grade can come from the judge for people the quick search found. The
  deep search's grade stays for the people it finds. The first grade a person gets still stays.
- P3: for quick-search people, Jev's levels set the grade.
- P5: a quick-search person counts toward "find N" when every current hard requirement is
  `strong` (for a place, `there_now`) and has a selected passage. A language requirement counts
  when the language check confirms it.

## Mechanism (reuse, no new harness)

1. **Dispatch.** When a discovery agent_run's creation receipt is bound (`prepareAgentRun` →
   receipt binding), the server enqueues a `recruiting_quick_search.run` job for the same
   binding: role, request, hard criteria and the full exclusion list. It reuses the background
   job queue and the binding the wait job already reads.
2. **Quick search.** The job calls Exa `/search` (`category: "people"`, contents text,
   `numResults` = the request's open places, at most 10), records it as an external effect on
   the role's run, and saves it through `saveRecruitingPeopleSearch`. This is the same save, page
   and occurrence rows, dedupe and exclusions; `peopleFromResults` already parses this format.
   Rows carry profile fields and no grade.
3. **Judge.** For each saved row without a grade, it runs `TextJudge.criteria` (judge.ts, which
   is in the code but unused today) on the full profile text, one request per person. It writes
   `RecruitingAssessment.criteria` (level, confidence, place tag, passage), then the person's
   grade (Strong: every hard requirement strong; Partial: any opposite or elsewhere; Promising:
   none opposite and most strong; Uncertain otherwise). A language requirement goes through the
   language check. A person who is not answered stays pending (P11).
4. **Count and wake.** The count in `roleRequestFacts` admits a quick-search person under the P5
   rule above. When the batch is graded, the role gets the same completion notice the deep
   search sends (added people, verified count), so it posts the list and P6 continues.
5. **Display.** Results shows a loading grade cell for a row whose grading pass is pending.
   The chat gets a live table block for the request that renders the same Results read and
   refreshes on `recruiting.changed`. It is one display interface for quick and deep rows.
6. **Later phase.** Deep-search people from the run's event stream. `agent_run.source.added`
   gives a URL and title; `/contents` fills the profile; the row is shown pending and the deep
   grade fills it at the end. This waits until phases 1–2 are measured.

## Phases and evidence

1. Steps 1–4, with Results loading cell. Eval: `long-search-finishes` and the first-ten suite on a
   branch backend; time from message to first person and to first grade; Jev-graded people
   spot-checked against their profiles.
2. Live chat table (step 5). Web e2e that opens the role chat and sees rows fill.
3. Deep-search streamed rows (step 6), only if phase 1 leaves a gap.

Each phase: unit tests only for branching (the grade rule, the count rule, dedupe on merge);
Postgres tests for the save and the count; a branch play before stage.
