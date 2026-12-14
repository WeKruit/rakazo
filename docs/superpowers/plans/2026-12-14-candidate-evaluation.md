# Candidate evaluation and the eval that measures it

Maintainer ask 2026-12-14 ("全部一起做"): improve (1) how well the system judges whether a person is
worth contacting and (2) how well we can tell whether the system got better. The target metric is
the PM's: **a recruiter with ten minutes for a role sees as many people they would really contact as
possible** (first-choice people seen within a fixed read K, against the ceiling min(K, first-choice
people in the list)).

Source: the PM's fieldbook and 185 rated rows (anonymised T/R/S ids, labels A–D), kept outside the
repository in the project folder `eval/candidate-eval-20261214/`. Public repository: only code,
synthetic fixtures and anonymised ids appear here.

## What is already true (measured 12-14 on the frozen rows)

`node infra/acceptance/people-quality.mjs --replay <frozen set>` reproduces the PM's numbers
exactly, with no model or search call:

| Set | Read K | First choice seen / in list | Ceiling |
|---|---:|---:|---:|
| Inference, historical 15 | 12 | 7 / 8 | 8 |
| RL, historical 13 | 7 | 6 / 9 | 7 |
| Mandarin SaaS sales, historical 8 | 5 | 2 / 5 | 5 |
| Inference 164, by block of Best match | 1–12: 11/12 · 13–24: 11/12 · 25–36: 12/12 · 37–60: 15/24 · 61–100: 31/40 · 101–164: 22/64 | | |

The head of the technical ranking is good; the losses are the middle of the list, strong people sunk
by evidence that was not linked (T15, T44), and roles where business results matter (sales S04–S08,
five people tied at 67).

## Principles this plan keeps

- One grade per person (P2); a re-check's grade replaces the first (maintainer card 12-14).
- The search (Exa) grades; we change the **criteria and output it is asked for**, never add a second
  full grading pass of our own (P1, P2, P8; the maintainer's "不增加第二轮全量评价").
- Everything role-specific comes from the recruiter's words and JD (P4): no fixed per-role rubric
  in code. The rubric is written by the role agent into the saved role brief, which every search
  already carries (`searchBrief` in `research.ts`).
- Language keeps the existing language check (Jev); names and nationality are never evidence.
- No regex on human text; code moves structured fields only (P9).
- Default Best match (tier, then score) stays unchanged in production until an offline experiment
  shows a gain on roles that were not used for tuning.

## Work items

### P1-0 Fix the eval itself (done on this branch)

`infra/acceptance/people-quality.mjs`:
- reads the whole Results list (was: first 60), from one snapshot; a key repeated while paging is
  reported (`snapshot.stable`), never merged;
- the recruiter's read K is separate from the search target (was: target used as the read cut, so a
  target ≥ 60 always reported "no one missed");
- an unjudged tail makes the miss count unknown (`belowCutComplete: false`), never zero;
- a person without a label keeps their place in the reading order;
- a profile cut at 8,000 characters is counted (`truncatedProfiles`), so an eval blind spot is not
  read as a product miss;
- `readingCoverage`, `compareOrders` and `replayFrozen` give the per-experiment output below.

Tests: the fieldbook's cases (A at place 61, 200 people with A at 1/61/100/101/200, a missing
profile at place 7, a page that changes, a long profile).

### P1-1 Revision, evidence and grade agree — owned by thread "Fix gaps from the PM product review"

#2363 (re-check covers all Results people, its grade replaces the first) is on prod 2bccff85. That
thread owns the stale re-check ordering, T121's pending count and re-judging changed requirements
from saved full text. This plan only measures it (V1).

### P1-2 Evidence states and the five questions, in the existing grade schema

Changed in `AGENT_RUN_PEOPLE_SCHEMA` (the one schema every discovery and re-check uses):
- each hard-requirement finding states **how** it is known: `explicit` (quoted), `inferred` (one step
  from a quoted work fact, with that fact), `unknown`, `negative`, `conflict` (two sources disagree,
  both quoted). "Evaluation failed" is not the provider's to say: a missing or timed-out answer is
  already recorded as not checked by our code and is never a "no".
- the person carries a short assessment answering the PM's five questions: core relevance, own
  contribution (team results are not personal results: T105/T106), impact, transferability, and the
  one open fact that could change the contact decision.
- `match_score` is described as how strongly the person's real work answers the role's core problem
  in the brief, not how many requirements are ticked.
- Counting (P5) is unchanged: only `explicit` counts as sourced confirmation; `inferred` is shown with
  its basis and stays pending, as today's `insufficient` does.

### P1-2b Role rubric from the JD and the recruiter's words

The role agent's skill already writes the saved role brief. It adds three short lines from the JD and
the recruiter's own words: the client's core problem, the signals of excellent work for it, and the
look-alike signals that are easy to over-rate (e.g. "called an LLM API" for an inference role, "AE
title" for a new-logo sales role). The brief already reaches every search and re-check. No rubric
list in code.

### P1-3 Blind holdout set

Design in the project folder (`eval/candidate-eval-20261214/holdout-design.md`): 10 roles × 30–50
people across engineering, sales, product and operations; two recruiters label A–D independently
with one reason and "what would change my mind", scores and order hidden; agreement reported; a role
used for tuning is retired from the holdout.

### P2-1 Targeted second look (offline first)

Only people matching one of: high score with weak evidence (T121), low score with strong relevant
work (T44), summary contradicting the findings (R05), ties at the read cut (S04–S08), grade changed
after a requirement revision. Uses saved full text and evidence first; a paid lookup only when the
missing fact would change the decision. Runs through the existing targeted re-check
(`recheckCandidateKeys`), so no new path. Production only after V4 shows the cost is worth it.

### P2-2 Recruiter feedback as eval data

The recruiter's own records become labels: Good fit (positive), Not a fit + reason (negative with
cause), shortlist (strong positive), a correction of the evaluation (high-value error), client
interview yes/no (downstream). Not opened / no reply are never negatives. An export reads these from
the stored decisions into the same frozen-set format, so the weekly error review uses the same
replay and compare.

## Experiments (offline, same JD, same people, same evidence, same K)

| Run | Change | Question |
|---|---|---|
| V0 | Production schema, re-check of the frozen people | Frozen baseline |
| V1 | Stored grades vs grades under the current requirement revision | How much is stale data |
| V2 | + role rubric in the brief | Does it find the real core work |
| V3 | + evidence states and five questions | Fewer strong people under-rated |
| V4 | + second look for the five triggers only | Is the extra cost worth it |
| V5 | Tie order inside a tier and score | More first-choice people inside K |

Every run reports: who entered the read and why, who was pushed out and why, net first-choice
people, quote errors (a quote not found in the person's saved text), and cost per first-choice person
gained. Paid runs stay within the test limits (≤ 25 people / 4 searches per run, ≤ $30 per round).

## Targets (first version, to be validated)

36-person fixed read 15/22 → ≥ 18/22; relative to ceiling 15/20 → ≥ 18/20; sales top 5 2/5 → ≥ 4/5;
inference top 12 and top 36 do not drop; revised results coverage 100%; stale grade over new 0; team
result credited to a person < 2%; cost per accepted person not higher at equal quality. The 36 rows
are regression and exploration only; promotion needs the blind holdout.

## Results, first round (2026-12-14, offline, about $25 of search spend)

First-choice people (PM label A) seen in the recruiter's read, mean of repeats; "stored" is the
production order at export time. Re-grades send the production re-check request for the whole list.

| Run (repeats) | Inference K=12 (ceiling 12) | Inference K=36 | Sales K=5 (ceiling 5) | RL K=7 (ceiling 7) |
|---|---:|---:|---:|---:|
| Stored production order | 11 | 32 | 2 | 6 |
| V0 re-grade, default effort (3) | 7.7 | 27.7 | 3 | 6.7 |
| V2 + rubric in brief (3) | 7.7 | 28.7 | 4.7 | 6.3 |
| V3 + evidence states, five questions (3) | 8.7 | 29 | 3.7 | 6.3 |
| V4 = V2 + second look for triggers (3) | 8.3 | 28.3 | 4 | 7 |
| V0m re-grade, medium effort (2) | 9 | 24.5 | 4 | 7 |
| V2m + rubric, medium (2) | 10.5 | 29.5 | 3.5 | 7 |
| V3m + states, medium (2) | 9 | 27.5 | 4 | 7 |
| V5 tie order by supported requirements | no change on any role | | | |
| V1 stale-revision grades after #2363 | 0 of 185 | | | |

What it says:
- One re-grade of the same people moves the top-12 count by about ±1; single runs prove nothing.
- For the inference role no re-grade beats the stored order, which came from discovery-time grading
  and #2363's re-checks. A cheaper re-grade loses most (11 → 7.7): scores saturate at Strong 99 and
  ties fall back to the candidate key, and "Python or C++" left literally unstated demotes kernel
  engineers. A re-check must not run cheaper than the discovery that produced the grade.
- For sales and RL every re-grade of the whole list under the current requirements beats the stored
  order (sales 2 → 3–4.7, RL 6 → 7).
- The rubric in the brief (V2) is the most consistent change: it never loses more than noise against
  the same-effort re-grade and gains on inference at K=36 (+1 default, +5 medium) and sales at
  default effort (+1.7). It needs no code: it is three brief fields the role agent writes.
- Evidence states and the five questions (V3) are mixed (inference K=12 +1 every repeat at default
  effort, nothing at medium, sales worse than V2) and change the contract; they stay offline.
- The second-look triggers as specified select about half of the inference role (a high grade with
  any unconfirmed requirement is common there), so they are not "targeted" there; no consistent gain.
- These sets saw system scores and tuned the rubric; promotion waits for the blind holdout.
