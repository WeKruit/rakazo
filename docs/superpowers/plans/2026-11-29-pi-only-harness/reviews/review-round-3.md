# Review round 3: Pi-only harness plan

Reviewed: `repo-doc/plan.md` (584 lines, saved 2026-11-29 15:23) against `repo-doc/../`, rounds 1 and 2, and rakazo `origin/stage` at 65b89e8.

Result: all 9 round-2 changes are resolved, and so are the 5 round-1 changes that were still partly open. 4 new required changes remain. Each is a few lines of plan text.

What this review covered:
- Read in full: plan.md, round 2, appendix 22.
- Read in part: appendix 21 (verdict column, hand-off table, M table), appendix 7 (CHECKPOINT rows), appendix 2 and 20 (the rows on `mcp_register`).
- Not re-read: round 1 (taken through round 2's table), appendices 0, 1, 3–6, 8–19.
- Code: about 95 file:line references read with `git show origin/stage:<path>`; Pi 0.87.1 `agent-loop.js` and `harness/hooks.js` read in `packages/adapters/node_modules/@earendil-works/`. Every journey name in the plan compared with the `name` fields in `infra/acceptance/simulated-journeys.mjs` on stage; goals read for 20 journeys.
- Nothing was run: no tests, no journeys, no staging reads.
- Not verifiable from the files: the maintainer instruction cited for the R5 spend rule (see section 1, item 3), and the "本地已写好，未合" status of W1c, W1d and step 1.

## 1. Round-2 required changes

| # | Round-2 change | Status | Where in the plan |
|---|---|---|---|
| 1 | Three exit-check lists that disagree | Resolved | One E table (lines 112–172) declared the only source (line 114). Step rows point at it ("E 表里步为 …的各行", lines 195–231). §7 defers to it (line 320). All 13 E rows that disagreed now match in both places. The three negative R1 journeys are named and marked "要加" (line 123). E18's phone half has work in R3a (line 197) and a stated manual check (line 140). Steps that can start before a dependency exclude the dependent E (lines 117, 180). One gap in the per-E rule is new required change 2 |
| 2 | Journeys PR is not a step; its state is misstated | Resolved | Row J (line 187): merged as #1948, none played. Stage head is 65b89e8 "(#1948)" and all 26 names are in the file. Step 13 folded into J (line 223) |
| 3 | R5 spend rule stated as decided with no decision | Resolved as written | Line 200 and line 309 cite P19 and "维护者 11-29 转达的指示", and say why P6 does not forbid it. The number and the unit stay in §6. I could not check the instruction: it has no time, unlike the other citations (lines 110, 228, 242), and "转达" means it did not reach the plan first-hand. If it was not the maintainer's own statement, the rule belongs in §6 |
| 4 | R4 decides the Send-now question | Resolved | §6 line 308; R4 does the item only after the answer (line 199); E13 depends on it (line 135); status says so (line 199, last column) |
| 5 | "批准就是发送调用的结果" has no item or check in R1 | Resolved | R1 ⑨ with three states (a), (b), (c) and a unit test for each (line 195); appendix 2 table, 12 rows (lines 376–391); §0 lines 17 and 21 point at R1 ⑨. A P17 gap in (b) is new required change 1 |
| 6 | Confirmation call site moves more than once | Resolved | Line 178: one destination (each card-raising tool's `execute`), moved once; 5b waits for R1 (line 212); step 6 no longer touches it (line 214); approval rules read by the module during 5b and 5c |
| 7 | "工具参数形状" points at steps that do not mention it | Resolved | 5b (line 212) and 5c (line 213) carry the schema work, one offline eval per tool and a staging before/after count |
| 8 | Step 14e renames tools with no cutover | Resolved | Split into 14e (text and fields) and 14f (names). 14f keeps stored names, maps neutral names at the catalog, accepts old names during the transition, and sits after R1 and 5c (lines 182, 229) |
| 9 | Stale line numbers | Resolved | Header (line 3) now states which files changed between 4e4d8df and 65b89e8; `git diff --stat` agrees (plus two test files). All ten references are corrected. `stuck-work.ts` is given as `packages/core/src/…` and R1 ④ keeps the expiry for `queued` and `waiting_takeover` (line 195) |

Round-1 changes that round 2 left partly resolved:

| # | Round-1 change | Status | Where |
|---|---|---|---|
| 2 | Typed "发吧" mechanism with negative journeys | Resolved | Three negative journeys named, described and marked "要加" (line 123); five unit checks |
| 3 | Supplier names | Resolved | 14e and 14f (lines 228–229) |
| 6 | Spend cap against "find N" | Resolved as written | Same as round-2 item 3 above |
| 9 | Orphans | Resolved | Appendix 2 table added; "工具参数形状" now lands in 5b and 5c |
| 16 | Order of R steps against steps 5–6 | Resolved | Lines 174–183 |

## 2. Required changes

### 1. A typed or pressed confirmation can be used by any later run (P17)

- R1 ② (line 195) lets the model re-call the send tool with "由这条消息确认". Code checks five facts: the recruiter wrote the message, it came after the card, it is in this role chat, the argument hash matches, and the message is used once.
- R1 ⑨(b) lets the model re-call with "由这次按键确认". Code checks: the press is the recruiter's, the effect is approved and not consumed, the hash matches.
- Neither list bounds which run may use the confirmation, or for how long. If the model does not re-call in the run that received the words or the press, the effect stays approved and unconsumed. A later run with no recruiter present (a wake, a reply check-in, a routine) can then send it.
- The plan forbids exactly this elsewhere:
  - The R1 cutover: "不在没有招聘方的情况下晚发（P17 时间）".
  - The (c) unit test: "一次普通消息或唤醒开的运行不发任何已批准的 effect". Under (b) as written, such a run can send one if the model calls the tool.
- Nothing says what happens to the card and the effect when the model never re-calls: the card shows approved and nothing was sent.
- `approvalEvidenceHash`, which ② names as the card's argument hash, is set on stage only on the scheduling, calendar and proof paths (`executor.ts:4886, 5294, 6050, 6064`). Approval payloads also carry a `requestHash` (`executor.ts:5293`). The plan does not say which one the check uses for Gmail and campaign sends.

Change:
- Add a sixth fact to both checks: the confirmation is usable only in the run that the message or press started or steered.
- Say what closes an unused one (for example, at that run's end the effect is recorded as not sent and the role chat gets one line of fact).
- Add the unit test: a wake or check-in run that calls the send tool with an old effect id gets a new card, not a send.
- Name the hash the check compares for sends that have no `approvalEvidenceHash`.

### 2. Two goals carry several expectations, so the per-E exit check cannot be applied to them

Line 117 says a step's exit check is "这条 E 的目标连过两次" and that another E's goal in the same journey does not block the step. That holds only where each E has its own goal. It fails here:

| Journey, goal | What the one goal requires | Steps |
|---|---|---|
| `whats-it-doing-now`, goal 3 | The role page and sidebar agree with the main chat (E16), and the time left does not jump back (E44) | E16 is R3b; E44 is step 8 |
| `away-then-catch-up`, goal 3 | Told once what happened (E17), told who replied (E35), Ada's reply reported as real (E36) | E17 is R3b; E35 is step 8; E36 is R6a |

- R3b waits for step 8 (line 198). So step 8 cannot pass its E44 check on `whats-it-doing-now` until a step that depends on it has shipped.
- R6a is "可以开始" (line 201). Its only check for E36 is a goal that also asserts E17 and E35.
- The table cites "E16 目标", "E44 目标", "E17 目标", "E35 目标" and "E36 目标" as if they were separate goals (lines 138, 139, 157, 158, 166).

Change: in the step's PR split these two goals into one per E (journey data), or name the check that decides instead. Examples: for E44 in step 8, `steer-while-searching` and `long-search-finishes` plus a unit test that the remaining time comes from the job; for E36 in R6a, a unit test that a human reply with an auto-reply subject is not set aside.

### 3. Steps 12a and 12b act on two §6 items that are still open

- §6 line 298: whether Cal.com counts as a calendar is "待定". Step 12a (line 210) is "待做，已同意". It restricts "Connect an app" and `request_connection` to Gmail and the calendar, and its exit check is `every-page-tour` "只看到两个连接". A thread following the row removes Cal.com.
  - R4 fixes Cal.com booking (line 199, appendix 5 rows 21–23), and the scheduling skill books on Cal.com (`recruiting-defaults.ts:499`).
- §6 line 296: whether recruiters may bring their own model and voice is "待定". Step 12b (line 221) is "待做，已同意" and hides Models and Voice for everyone but the owner.
- The third open item, services a recruiter has already connected, is handled correctly: row 12a says "见第 6 节".

Change: in rows 12a and 12b mark the Cal.com part and the Models/Voice part as waiting for §6, and make 12a's exit check not depend on the count of two.

### 4. The plan and appendix 22 disagree on whether three gate journeys become `paid`

- Plan line 304: "按规则定（不用再问）": `jd-zh-must-have`, `jd-opens-role-en` and `jd-upload-pdf` change to `paid`, "随 R7 的旅程 PR 一起改".
- Appendix 22, correction note written after round 2 (line 3): "三条 JD 旅程改不改 `paid` 仍由维护者定（plan 第 6 节）". Its "顺带发现" section says the same.
- The change is not only a label. `gate` journeys are the ones the release gate plays (`simulated-journeys.mjs:2`), so the three JD journeys would leave the gate. Leaving them as they are means each gate run starts paid searches.
- R7 has one PR per row, so "R7 的旅程 PR" names no PR.

Change: make the two documents agree. If the maintainer decides, move the item to the "待定" list. If the rule decides, correct appendix 22 and name the PR.

## 3. Checks that passed

- **File:line.** About 95 references read on 65b89e8; every line number is right. Files covered: `executor.ts` (13 references), `session-host.ts` (8), `session-tools.ts`, `guardrails.ts`, `core/stuck-work.ts`, `own-mailbox-sends.ts`, `mail-reply.ts`, `campaign-send-record.ts`, `outreach-stops.ts`, `mcp-connector.ts`, `recruiting-defaults.ts` (10), `builtin-tools.ts`, `contact-lookup.ts`, `recruiting-bootstrap.ts`, `run-projection.ts`, `live-work.ts`, `thread-message-pages.ts`, `db/recruiting.ts`, `recruiting-research.ts`, `recruiting-criteria-check.ts`, `recruiting-round-check.ts`, `match-score.ts`, `recruiting-search-quality.ts`, `conversation-session.ts`, `action-approval.ts`, `recruiting-checkin-mail.ts`, `recruiting-reply-sorting.ts`, `web-provider-factory.ts`, `run-state.ts`, `simulated-ui.mjs`, `recruiting-candidates.ts`, `ShellMessage.tsx`, `router.ts`, `env.ts`, `judge.ts`, `db/client.ts`. One sentence is imprecise (optional, below).
- **Journey names.** 75 journey names in the plan exist on stage. The four that do not are all marked "要加": `typed-wait-on-send-card`, `typed-edit-on-send-card`, `unrelated-question-beside-card`, `import-candidates-csv`. Goal numbers the plan cites exist and say what the plan says (`typed-yes-on-send-card` 2–4, `stop-after-approve` 3–4, `candidate-question-memory` 4). The `paid` marks the plan gives match the file. The judge reports each goal's `met` separately (`simulated-customer.mjs:1329, 1486`), so a per-goal exit check is possible where goals are separate.
- **E1–E48.** Each has exactly one row and one step in the E table, and every step row names its E rows. No expectation is without a step.
- **Appendix 21.** Every CONFUSING or STUCK row (sections 0–9 and A), the six CONFUSING hand-off rows and M1–M16 appear in §7 (lines 527–584).
- **Appendix 2.** All 12 rows are mapped. Appendix 7's ten CHECKPOINT rows are covered by R1 ④, R4, step 2a and step 6 (line 214 names them).
- **P8.** Confirmation stays out of `before_tool` for a stated Pi reason (`hooks.js:108-130` only blocks or rewrites arguments; confirmed). Own code is listed in §5c with a package and a line cap.
- **P9.** R1 ② and ⑨(b), R3b, R6a, 14b and 14e all have the model read words and code check structured fields. Step 14e's supplier-name check is now a judge goal, not harness code reading Kruit's reply.
- **P17.** One card per batch (R4), one confirmation per booking, expired cards closed at deploy, internal actions lose their cards only after connections are narrowed (12a before 6). The one gap is required change 1.
- **Order.** I found no step that builds a mechanism twice. R1's module is called from the executor and then from each tool; R2's signal lines move with the bridge; R6a and step 8 have a stated split; 14f waits for 5c.

## 4. Can a thread execute it without asking?

Yes for W1c–W1f, steps 0–11, 12c, 13–17, R2, R3a, R3b, R5, R6a and R7, apart from the items §6 already lists.

Not yet for:
- R1: the bound on a typed or pressed confirmation (required change 1).
- Step 8 and R6a: which check decides E44 and E36 (required change 2).
- Steps 12a and 12b: Cal.com and Models/Voice (required change 3).
- The three JD journeys (required change 4).

## 5. Optional suggestions

- Line 381: "`BLOCKED_TOOL_REFUSAL` 在 65b89e8 上已不在" is true of `executor.ts` only. The constant is still in `core/action-approval.ts:449` and `agent-session/tool-gate.ts:83`, which is the one refusal that should remain. Say "已不在 executor.ts".
- R1 ⑨ converts the `mcp_register` approval to a paused-call card "unless 12c deletes it first". R1 comes first in the order, recruiting agents do not have the tool (`recruiting-defaults.ts:25-51`), and 12c is agreed. Drop the item from R1 and let 12c delete the card.
- R5's rule changes what Kruit does when a request runs short. The search skill says "do not stop and do not ask whether to relax or to go on" (`recruiting-defaults.ts:407`). Name that line in R5 so both change in one PR (P10).
- R1 ②: say what state the card's effect is in after a typed message answers it as not approved, so "同一个 effect 只消费一次" has one reading.
- R1 ⑥ ("答错能改") gives no mechanism. E4's journey passes if a typed correction is acted on. Say whether that is all R1 ⑥ asks for, or whether the card gets a control.
- R1 ⑤ says all waiting cards get one kind of reminder. Two reminder paths exist (`recruiting-question-nudge.ts` and the stuck-work notice). Name the one that stays, and say that step 8 only moves its scheduling.
- R4's status (line 199) omits that E25 waits for 14a; only the E table says so.
- The E table cites goals as "E15 目标", "E29 目标" and so on, but goals in the file carry no E id. Give the goal numbers, as lines 123, 124, 136 and 159 already do.
- Step 3: "拒绝或按最高价计" leaves the choice open. Pick one in the row.
- Step 17 adds a 60-second assertion and no work. Say what happens when it fails (the cause goes to the maintainer first, P12).
- Step 15a's exit check (a screenshot and `mobile-first-look`) would not catch polling that remains. A unit test that a reconnect makes no full reload would.
- §7 line 535 cites #1939 and #1940 for row 2.8; the E table (line 127) cites #1947 and #1940.

VERDICT: not ready
