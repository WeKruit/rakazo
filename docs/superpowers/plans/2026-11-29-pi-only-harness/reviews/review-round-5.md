# Review round 5: Pi-only harness plan

Reviewed: `repo-doc/plan.md` (585 lines, saved 2026-11-29 15:37) against round 4 and rakazo `origin/stage` at 65b89e8.

Result: the one round-4 required change is resolved, and no required change remains.

What this review covered:
- Re-read: R1 ⑨(b) and (c), R1's exit-check cell, R1 ② (line 196), and the §5b "对外发送" row (line 248).
- Regression check: the file grew by 256 bytes and kept its 585 lines, which matches the three insertions. The points round 4 confirmed were looked up again by line: J2 (line 188), Cal.com in 12a (line 211), Models and Voice in 12b (line 222), the JD journeys (line 305), the R5 rule citing P19 only (line 310).
- Not re-read: the rest of the plan. No diff against the round-4 copy was possible (no earlier copy was kept), so "nothing else changed" rests on the size, the line count and those lookups.
- Nothing was run.

## 1. Round-4 required change

| # | Round-4 change | Status | Where in the plan |
|---|---|---|---|
| 1 | R1 ⑨(b) names no run for a press that arrives while another run is live | Resolved | ⑨(b) (line 196) now says: when a run is already live, the press is steered into it (`session-host.ts:409-414`), and that run is the one that may use the confirmation, on the same role lane, before it ends; unused, it is closed as in ②. The (b) unit test covers both cases (the press starts a run; the press is steered into a live run). §5b line 248 states the same bound |

The cited lines are right on 65b89e8: `session-host.ts:409-414` is the `cardAnswer` branch that calls `lane.steer` when a run is live.

## 2. Required changes

None.

## 3. Checks

- **P17.** A typed or pressed confirmation is now bound to one run in every case the plan describes: (a) the paused call itself, ② the run the message started, (b) the run the press started or was steered into. An unused one is closed when that run ends. A wake, reply check-in or other later run gets a new card.
- **P9.** The added text is a structured fact (which run). Code reads no words.
- **Consistency.** ⑨(b), ⑨(c) ("别的运行里收到的按键走 (b)"), the unit-test list and §5b agree.
- **Regression.** The five round-4 points looked up again are unchanged.

## 4. Can a thread execute it without asking?

Yes, apart from the items §6 lists as the maintainer's.

## 5. Optional suggestions

The optional list in round 4 (section 5) still stands. None blocks.

VERDICT: ready
