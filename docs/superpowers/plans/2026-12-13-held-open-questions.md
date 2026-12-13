# Held-open questions

Problem: a role keeps searching while it asks the recruiter something (P6: never pause the search
for an answer). Its question lived only in reply text: each background wake restated it (rounds
AQ-BE), and after background turns went silent (696211d7f) a question asked in one was never posted
(stage session of 12-12 16:13, mandarin play).

How others do it: Claude Code's AskUserQuestion is a paused tool call whose answer is the call's
result, and typed text answers it; background tasks queue into the same context. LangGraph keeps a
pending interrupt as persisted state, not as message text. Our own pieces already cover most of it:
the ask card, the closed-card press path (a press no paused call can take reaches the agent as the
person's message), and connect cards that stay pressable after their run ends.

Change:
1. `ask_user` takes `keepWorking: true` with options: the card is posted with `heldOpen: true`
   under the running run, the step continues (no defer on the Claude SDK, no terminate on Pi).
2. A held-open card never expires with its run (`closeRunAsksInTransaction`, `closeEndedAsks`) and
   is never resumed as a paused call (`commitAnswerRunInput`); a press takes the closed-card path.
3. A typed recruiter message answers the held-open cards posted before it, in the send transaction.
4. Run facts list the open held-open cards with their posting time until answered.
5. Instruction: ask a question while work goes on with `ask_user keepWorking:true`.

Tests: closed-asks.postgres.test.ts (expiry, press, typed answer, listing), claude-tool-server
(no defer), closeEndedAsks unit. Eval: big-find-40-mandarin-sales on stage.
