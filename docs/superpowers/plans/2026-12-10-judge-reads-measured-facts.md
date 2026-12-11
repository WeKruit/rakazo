# The judge reads measured facts

**Goal:** the simulated-customer judge stops misreading plays as product failures, as a class.

## Cause (rounds Q–T, 12-10)

Every misread was a fact the judge had to infer from chat text, two state snapshots and page text:

| Class | Examples | Measured fact that replaces the inference |
|---|---|---|
| Wrong moment | "39 found, still searching" judged against records read minutes later | role state read when each Kruit reply appeared (before/after), on the chats' live events |
| Counting itself | repeats counted from chat text; visible Results rows compared with the total | server people counts only; the judge never recounts |
| UI guessed from text | "button did nothing" six times while the conversation opened beside the page | click effect: address changed, conversation opened, dialog opened, content changed |
| Premise not met | 先停一下 sent after the number was met | journey premises per goal, checked on the state at send; a goal never exercised is the test's gap |
| Future as state | "will keep searching" judged against step-end state | rule: a statement of what will happen is judged by what happened later |

## Practice adopted

- Code-based graders for verifiable state, model graders for language; calibrate the model grader
  (Anthropic, "Demystifying evals for AI agents").
- Outcome checked against recorded state (τ-bench: final database state against the goal state).
- A claim checked against what the model had when it wrote it (RAGAS faithfulness).
- Structural validation that rejects a reading contradicting a measured fact (the existing
  `readingProblem` retry loop).

## Changes

1. `journey-gate.mjs`: `compactRoleState`, `statesAround`, `clickEffect`, `movePremise`,
   `unexercisedGoals`, `findNOutcome`, `findNProblems`, `firstPersonSeconds`; `strictJourneyBar`
   leaves unexercised goals out of "missed" and adds the records' failures; `readingProblem`
   rejects "button did nothing" against a measured change.
2. `simulated-customer.mjs`: `watchRoleStates` replaces `stateOf` (light reads: request progress
   and people counts); every Kruit reply in the judge's transcript carries its measured state; the
   moves carry premise and click effect; the play records the find-N outcome and first-person
   seconds (first visible person, the time the recruiter waits for). Rules: one "measured facts are
   given" sentence replaces the per-incident exemptions; duplicated paragraphs removed.
3. `simulated-journeys.mjs`: big-find journeys declare `findN`; pause/resume are separate goals
   with premises; change-mid's requirement change needs people already shown.

## Verification

Unit: `node --test infra/acceptance/journey-gate.test.mjs`. Live: the next big-find round on stage
with this judge; compare each veto with the measured facts.
