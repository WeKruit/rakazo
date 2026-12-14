# First-ten review before the search continues

Decision (maintainer, 2026-12-14): after the first ten people of a role, the search waits until the
recruiter has reviewed each of them (good fit, not a fit, or skip this person) or pressed Skip all.
This replaces the rule that a request for more than ten continues as soon as ten are shown. Later
"find N" work still never pauses (P6). The role page leads with the candidate table; the role chat
moves to a side panel. Mockup: the design canvas linked in the PR.

## Causes found

1. `roleRequestFacts` (`packages/db/src/recruiting-request-progress.ts`, `expansion` CTE) counts a
   role as calibrated when its target is above ten and ten people are shown, without any approval;
   `discoveryAdmission` also sizes the next search for the whole outstanding number once one sample
   person is shown (`continuing`). The search therefore never waited for the recruiter.
2. The role instruction (`packages/core/src/recruiting-defaults.ts`, Find more people skill) says to
   invite optional feedback once and continue while it is pending.
3. Every quick-search person was graded Uncertain because the role saved no hard requirements: the
   quick search has nothing to ask the judge, `quickGrade([])` is Uncertain. Reproduced on a branch
   backend with the same job link (10 people "judged" in 1.5 s, no judge call).

## Steps

1. Calibration is accepted only by the round's own approval (`approvedAt`), set by the review's
   send (feedback and approval in one action) or Skip all. Remove the target-above-ten clause and
   `continuing`. Postgres test: a 100-person request with ten shown and no approval is not
   calibrated and its next discovery is deferred; after approval it continues for the outstanding
   number.
2. Instructions: the Find more people skill and P6 text in AGENTS.md say the first ten wait for the
   recruiter's review; the role says so when it opens the role.
3. Requirements at opening: the role saves the JD's requirements (must-have vs nice-to-have as the
   recruiter or JD states them) before its first search, and shows them for the recruiter to
   confirm. Reproduce first with `--story` (role opened from a job link saves no requirement), then
   fix the mechanism the agent sees.
4. Web: role page opens on the candidate table (score, assessment, per-requirement marks first;
   status, outreach, owner last); review mode one person at a time with profile, quoted evidence,
   Good fit / Not a fit / Skip this, optional reasons; Skip all. The review answers the role's
   open question card (existing AskPanelContext path), so the reply reaches the agent as the
   paused tool call's answer.
5. Eval: journey "first ten wait for review" in `simulated-journeys.mjs`; run on a branch backend,
   then stage, then the release thread ships it.

SDK-Doc: https://code.claude.com/docs/en/agent-sdk/user-input (waiting for the recruiter is the
paused question the SDK documents; no new runtime mechanism).
