# Review round 4: Pi-only harness plan

Reviewed: `repo-doc/plan.md` (585 lines, saved 2026-11-29 15:34) against round 3, appendix 22 (saved 15:33) and rakazo `origin/stage` at 65b89e8.

Result: three of the four round-3 changes are resolved. The fourth (R1's bound on a confirmation) is resolved for typed messages and for a press that starts a run, but not for a press that arrives while another run is live. That is the one required change. It is one phrase in two places.

What this review covered:
- Read in full: plan.md, round 3. Appendix 22: the correction note (line 3) and the "顺带发现" section only.
- Code: 34 file:line references that this revision touched or relies on, read with `git show origin/stage:<path>`. The goals of `whats-it-doing-now`, `away-then-catch-up` and the three JD journeys read in `simulated-journeys.mjs`. `deliverInput` and `cardAnswerPrompt` read in `session-host.ts`.
- Nothing was run: no tests, no journeys, no staging reads.
- Not re-read: rounds 1 and 2, appendices other than 22. The step order was re-traced from the plan's dependency list only.

## 1. Round-3 required changes

| # | Round-3 change | Status | Where in the plan |
|---|---|---|---|
| 1 | A typed or pressed confirmation can be used by any later run (P17) | Resolved except one case | R1 ② (line 196) adds the sixth fact: the confirmation is used by the run that the message started, on the same role lane, before that run ends. An unused one is closed at the end of that run ("已被替换/未用"), and a later wake, reply check-in or other run gets a new card. The hash is named: `approvalEvidenceHash`, set by R1 on every send card. The unit test is added ("后来的运行…带一个没用掉的确认再调发送工具：不发，出新卡"). §5b (line 248) states the same bound. R1 ⑨(b) repeats the bound for a press, but only for a press that starts a run: see required change 1 |
| 2 | Two goals carry several expectations | Resolved | New row J2 (line 188) splits `whats-it-doing-now` goal 3 into E16 and E44, and `away-then-catch-up` goal 3 into E17, E35 and E36. E16, E17, E35, E36 and E44 point at it (lines 138, 139, 157, 158, 166). Line 180 says the E44 and E35 checks in step 8 no longer wait for R3b or R6a. J2 merges before R1 (line 176). Both goals on stage are worded so that the split is possible |
| 3 | Steps 12a and 12b act on open §6 items | Resolved | 12a (line 211) keeps Cal.com in "Connect an app", in `request_connection` and in the `every-page-tour` check until §6 decides. Its status says so. 12b (line 222) leaves Models and Voice alone until §6 decides. §6 lines 296 and 299 say the same |
| 4 | Plan and appendix 22 disagree on the three JD journeys | Resolved | Plan line 305 and appendix 22 (line 3 and the note in "顺带发现") now both say the rule decides, and both name the J2 PR. The rule is the journey file's own header: `gate` means "it needs no paid search" (`simulated-journeys.mjs:2`). All three journeys open a role from a JD, which then searches |
| — | R5 cites an instruction that could not be checked | Resolved | Line 201 and line 309 cite P19 only. The number and the unit stay open in §6 |

## 2. Required changes

### 1. R1 ⑨(b) does not say which run may use a press that arrives while another run is live

- R1 ⑨(c) (line 196) sends a press that arrives while another run is live to (b): "别的运行里收到的按键走 (b)".
- (b) lets the confirmation be used only by "这一按开的那次运行", and closes an unused one when that run ends.
- On stage a card answer that arrives during a live run does not start a run. It is steered into the live one (`session-host.ts:409-414`, `lane.steer`). Only an answer that arrives with no run live starts one (`:415-418`).
- So for the live-run case, the text as written names no run:
  - No run may use the confirmation, so the model's re-call gets a second card after the recruiter already pressed Approve.
  - No run's end closes the effect, so it stays approved and unconsumed. That is the state round 3 asked the plan to close, and it keeps the cutover count "已批准未执行的发送" above zero.
- The unit test in the same row ("(b) 不执行且模型再调后只执行一次") cannot pass for this case under that reading.
- Round 3 asked for "the run that the message or press started or steered". The revision took "started" only. §5b line 248 has the same wording ("那一按开的运行").

Change: in R1 ⑨(b) and in §5b, say the confirmation is usable in the run the press started, or the live run it was steered into, and is closed when that run ends. Add the live-run case to the (b) unit test.

## 3. Checks that passed

- **File:line.** All 34 references read are right on 65b89e8:
  - `executor.ts`: 1262, 2351-2365, 2640-2652, 2775-2783, 4068, 4886, 5294, 5475, 5478-5490, 6050, 6064, 6174, 6188, 9964-9965.
  - `session-host.ts`: 296-310, 311-333, 347-383, 555, 600-614.
  - `approval-effect.ts:370`. `core/stuck-work.ts`: 9, 21, 41.
  - `guardrails.ts`: 56, 106. `run-state.ts:121`.
  - `builtin-tools.ts:427-429`. `recruiting-defaults.ts`: 25-51, 140, 349-361, 489, 499.
  - `IntegrationSetup.tsx:280-360`. `router.ts`: 4993, 5012. `simulated-ui.mjs:52-58`.
  - Also as the plan describes them: `card-deadlines.mjs` (requires a 24-hour deadline on each waiting card) and `FEATURED_APPS` (contains Cal.com).
- **Contradictions.** None found between the E table, the step rows, §5b, §6 and §7 on the points this revision changed (J2, Cal.com, Models and Voice, the JD journeys, the R5 rule).
- **Order.** No cycle. J2 comes before R1 and depends on nothing. R1 unblocks 5b, 5c, 6, 14f, 15b and R4. R2 unblocks step 8, which unblocks 15e, R3b and 17. 12a comes before 5a and 6.
- **P8.** The confirmation still lives in our send module, called from each tool's `execute`, for the stated Pi reason. The new run bound adds no harness layer.
- **P9.** The new facts in ② and ⑨(b) are structured: effect id, message id, run, lane, hash. Code reads no words.
- **P17.** The typed path is bounded to one run and closed after it. A wake or check-in run cannot send an approved effect ((c) and the new unit test). One confirmation is used once. The only gap is required change 1, and it fails closed: under either reading nothing is sent without the recruiter's press.

## 4. Can a thread execute it without asking?

Yes for every step except R1, apart from the items §6 lists. For R1 the thread would have to choose a reading of ⑨(b) for a press during a live run (required change 1).

## 5. Optional suggestions

- The E table's "依赖" column for E16, E17, E35, E36 and E44 does not name J2. The "怎么验" column does. Add J2 to the column so the dependency shows in one place.
- Step 5a's exit check plays `jd-upload-pdf`, which J2 makes a paid journey. Say in the row that it runs under the P19 test limits.
- J2 takes `jd-opens-role-en` out of the gate. Its goals for changing a role while it opens, stop then continue, and the cold email leave the gate's free run with it. Say in the J2 PR which gate journeys still cover those three, or that none does.
- §7 (the row for 2.8, 8.8) still cites #1939 and #1940 where the E table cites #1947 and #1940.
- Still open from round 3's optional list:
  - R5 does not name the search skill line it changes (`recruiting-defaults.ts:407`).
  - R1 ⑥ gives no mechanism.
  - R1 ⑤ does not name which of the two reminder paths stays.
  - Step 3 leaves "拒绝或按最高价计" open.
  - R1 still carries the `mcp_register` item that 12c deletes.

VERDICT: not ready
