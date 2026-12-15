# Interview rounds, outcomes and the post-interview question

Date: 2026-12-15. Asked by the maintainer in the project thread "Track interview rounds and ask for
feedback": record every interview's status, which round it was and whether the candidate moved
forward; after every interview, ask the recruiter for feedback and the next action.

## What exists (read before building)

- Interviews are calendar events. A role's Interview read is saved per event in
  `recruiting_interview_events` (`saveRoleInterviews`); each event names its `candidateKey` and
  calendar `status`. Nothing records what came of an interview or which round it was.
- The "Book or move an interview" skill already said "afterward, record the actual outcome", but
  no record existed for it, and nothing told the role that an interview had ended.
- Server notices reach a role conversation as a follow-up session input with a wake key
  (`submitConversationWakeOnce`; e.g. `sending-mailbox-wait.ts`). The Agent SDK mechanism behind it
  is streaming input: a live session reads the message next, an idle one starts a turn
  (https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode). The agent asks the
  recruiter through its question card (AskUserQuestion,
  https://code.claude.com/docs/en/agent-sdk/user-input), which already sends the recruiter a
  "needs you" notification.

How others do it: ATS products (Greenhouse, Lever, Ashby) keep one scorecard/outcome per interview
in a stage, number the rounds per candidate per job, and remind interviewers for feedback once the
interview ends. We keep the same shape with the recruiter as the one who records it.

## Change

1. One record per interview: `recruiting_interview_outcomes` (role, event) with round, outcome
   (`advance | offer | hold | pass | no_show | withdrew`), feedback, next step, who recorded it.
2. One write, two callers (UI = chat): `recordRecruitingInterviewOutcome` behind the rpc
   `recruiting.interviewOutcomes.record` (Interview page) and `recruiting_scheduling`
   `record_outcome` (role agent). `read` lists the role's outcomes.
3. Rounds are counted from data (`interviewRounds`, core): a candidate's interviews in a role that
   were not cancelled or failed, in time order. A round the recruiter records wins.
4. Post-interview hook (`interview-ended.ts`, run by the job reconciler every 2 minutes): each
   saved interview with a candidate that ended in the last day, without an outcome, reaches its
   role conversation once, facts only. What to do with it lives in the skill: ask the recruiter in
   one question how it went and what comes next, record it, prepare the next step.
5. Interview page (role and all roles): "Round N", the outcome, its feedback and next step;
   "Feedback needed" and "Record outcome" on an ended interview without one.

Not changed: candidate-level hold/pass (`recruiting_feedback`) stays its own decision; the skill's
next step uses it when the recruiter passes on someone.

## Checks

- Postgres: record/replace/refuse, rounds, ended list, one notice per interview.
- Web: rounds, "Feedback needed", the form's write.
- Stage: book a real interview on admin1's calendar, let it end, see the role ask, answer, see the
  Interview page.
