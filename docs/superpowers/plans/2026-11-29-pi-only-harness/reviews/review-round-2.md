# Review round 2: Pi-only harness plan

Reviewed: `repo-doc/plan.md` (506 lines, saved 2026-11-29 15:02) against `repo-doc/../`, round 1, and rakazo `origin/stage` at 4e4d8df.

Result: 11 of the 17 round-1 changes are resolved, 6 are partly resolved, none is untouched. 9 required changes remain. Most are about the newly linked expectations (E1–E48): the plan now carries three exit-check lists that disagree.

What this review covered:
- Read in full: plan.md, round 1, appendix 22, `pr-recruiter-journeys.md`.
- Read in part: appendix 21 (status column, counts, M table), appendix 2, 16 and 20 (row headings only), the correction notes at the top of appendix 17 and 18.
- Not re-read: appendices 0, 1, 3–15, 19. Their rows were checked only through the plan's §7 tables.
- Code: 62 file:line references read with `git show origin/stage:<path>`; Pi 0.87.1 claims read in `packages/adapters/node_modules/@earendil-works/`. Journey names checked against `infra/acceptance/simulated-journeys.mjs` on origin/stage and on the local branch `wave2-recruiter-journeys` (5d667f5).
- Nothing was run: no tests, no journeys, no staging reads.

## 1. The 17 round-1 changes

| # | Round-1 change | Status | Where in the plan |
|---|---|---|---|
| 1 | Card answer = the paused call's result, everywhere | Resolved | §2 row "卡片、提问" (line 84), §5b (line 195), §5c (line 213), R1 ① (line 141); appendix 17 and 18 carry a correction note; `run_suspend` / `DeferredHandle` evaluated in line 84 |
| 2 | Mechanism for a typed "发吧", with negative journeys | Partly | Mechanism and five unit checks are in R1 ② (line 141). The three negative journeys are named in R1's exit check but are not written and not in the R1 journey list (line 114). See required change 1 |
| 3 | Supplier names: source list, exit check, what is deleted | Partly | Step 14e (line 174) and step 6 (line 160) answer it. New gap: renaming connector tools has no cutover. See required change 8 |
| 4 | Connector writes vs any public MCP server | Resolved | Line 128; step 12a before 5a and 6 (line 156); step 6 keeps the conservative default and tests it (line 160) |
| 5 | Developer tools ported then removed; five open decisions | Resolved | 12a before 5a (lines 156–157); §6 lines 237–243; root cause and unit test in 12a |
| 6 | Spend cap vs "find N" | Partly | Rule and journey are in R5 (line 146); the number is in §6 (line 252). The rule itself is stated as decided with no decision cited. See required change 3 |
| 7 | Baseline is stale | Resolved | Header (lines 3, 5), §0 "交接" (line 42), §2 (line 88), closing paragraph (line 183), R1 ⑦, W1e (line 138) |
| 8 | Wrong step, PR and status references | Resolved | #1945 in lines 14, 83, 194; step 0 in line 96; W1 statuses now say "未合"; stop points at R2 (lines 35, 78); 10 places in lines 38 and 70; step 15a is its own PR (line 175) |
| 9 | Orphans | Partly | §7 tables for appendix 1, 3, 4, 5, 6, 11, 16 cover every row round 1 listed. Appendix 2 has no table, and §0 "工具参数形状" points at steps that do not name it. See required changes 5 and 7 |
| 10 | Appendix 21 row-to-step table | Resolved | §7 lines 445–506; row 9.7 at line 491; the unverified marks are handled in §6 line 255 |
| 11 | Step 14 split | Resolved | 14a–14e (lines 170–174); first-email duplicate moved to R4, stop-loses-people to R2 |
| 12 | Step 13 has no deliverable | Resolved | Line 169 |
| 13 | Exit checks that do not test the change | Resolved | 4b (line 155), 9 (line 162), 12a/12b (lines 156, 167), 3 (line 153), 6 (line 160), fail-first and budget (line 130). Step 4a is still journeys only (optional, below) |
| 14 | `card-e2e` is not a journey | Resolved | Lines 141, 195, 205 |
| 15 | Cutover and rollback | Resolved | R1 (line 141), 5c (line 159), 8 (line 161), 5b (line 158) |
| 16 | Order: R steps vs steps 5–6 | Partly | Lines 125–127 fix R1, R2, R3 and R6. Step 5b and the 5c → 6 move still conflict. See required change 6 |
| 17 | Factual errors | Resolved | All nine corrected (lines 27, 28, 33, 40, 81, 141 ⑧, 162, 209, 222). New stale line numbers are in required change 9 |

## 2. Required changes

### 1. Each R step has three exit-check lists that disagree

The lists are the §5 expectation list (lines 114–121), the step table row (lines 141–149) and §7 (lines 449–506). A thread cannot tell which one decides that a step is done.

- **Different journeys for the same step.**
  - R1's row omits `connect-card-after-typing`, `change-card-answer` and `role-card-once`.
  - R4's row omits `gmail-batch-one-card`, `no-sender-next-step` and `send-during-blip-honest`.
  - R5's row omits `no-helper-names`, `role-page-plain-words`, `requirement-change-old-people`, `plain-round-one-count` and `plain-refusals`.
- **Two naming schemes.** The step rows and §7 name new journeys in Chinese prose ("新：引用别的岗位的文件"); line 114 onward and appendix 22 use the code names (`plain-refusals`). No table joins them.
- **R1's three negative journeys do not exist.** "卡旁打'先别发'什么都不发", "打'把标题改一下'不发并出改过的卡" and "卡在等时问无关问题卡还在" are not among the 26 journeys on `wave2-recruiter-journeys`. They are the only guard on the typed-approval path (P17). Line 112 says the new journeys are written.
- **Expectations assigned to one step in §5 and another in §7.**

  | Expectation | §5 says | §7 says |
  |---|---|---|
  | E6 (A1.2, A5.3) | R1 | R7 |
  | E13 (6.10 Send now) | R2 | R4 |
  | E26 (6.11) | R4 | W1b |
  | E30 (3.2) | R5 | 14c, then R5 |
  | E32 (vote binding) | R5 | 15b |
  | E33 (0.5, 9.8, 9.10) | R5 | R7, R1, hand-off thread |
  | E35 (6.13) | R6 | step 8 |
  | E37 (6.18) | R6 | 4b |
  | E38 (4.2, 4.6) | R7 | 14d |
  | E44 | R7 | step 8 |
  | E45 | R7 | 14b |
  | E47 | R7 | 14c |
  | E48 | R7 | 14b |

- **"可以开始" steps whose journeys cannot pass yet.** R5 and R7 are marked ready (lines 127, 146, 149), but `plain-round-one-count` needs 14d and 15b, `requirement-change-old-people` needs 14c, and `whats-it-doing-now` needs step 8 and 15e. "连过两次" cannot be met in those PRs.
- **Rows with a journey that appendix 22 says cannot test them.** §7 gives 9.4 a journey; appendix 22 says E9 has none. §7 gives 9.8 `stop-after-approve`; appendix 22 says the replay refusal cannot be triggered by a journey.
- **E18's mobile half has no work item.** Appendix 21 M3 says the phone's role page is read-only. R3a (line 143) lists no work for it, and `mobile-open-role-chat` plays the web UI at phone width.

Change: one table, E → the step that fixes it → the journey's code name (or the unit test or offline eval), and make each step row's exit check point at that table. Mark the three negative R1 journeys as still to write.

### 2. The journeys PR is not a step, and its state is misstated

- Line 112 says the new journeys "已写进 `infra/acceptance/simulated-journeys.mjs`". They are in one local commit (5d667f5) on `wave2-recruiter-journeys`. `git ls-remote --heads origin` shows no such branch, and the file on origin/stage has none of the 26.
- Every R step's exit check depends on that PR, and no row in the step table owns it.
- Step 13 (line 169) is also "a PR that only adds journey data", but all five journeys it names already exist on stage. It does not say what data it adds.

Change: add the journeys PR as a row with its real status (local branch, not pushed, not played), make R1–R7 depend on it, and say whether step 13 extends those five journeys or is the same PR.

### 3. The R5 spend rule is stated as decided, with no decision behind it

- Line 146: at the cap Kruit stops paid work and asks the recruiter whether to continue. Line 252 says "规则已定".
- P6 forbids ending the turn with a question before the number is met, and AGENTS.md says a request for a number "never pauses for approval to continue". Appendix 21 M9 says the P6/P19 relation is the maintainer's call.
- Other decisions in the plan cite the maintainer and a time (lines 110, 174, 187). This one does not.
- `big-ask-limits-honest` already encodes "asks whether to continue spending" as a pass.

Change: cite the maintainer's decision, or move the rule itself (not only the number) to §6 and hold R5's cap item until it is answered.

### 4. R4 decides a P17 question that appendix 22 leaves to the maintainer

- Line 145: "Send now" changes the send time, is confirmed by the recruiter's press, and shows no new card.
- Appendix 22, E13: whether moving a send to now needs the time confirmed again "属 P17，由维护者定（P12）".
- §6 does not list it.

Change: add it to §6, or record the decision in R4.

### 5. "批准就是发送调用的结果" is assigned to R1, but R1 has no item or check for it

- §0 line 21 and line 17 send "批准后重放" and "批准的回复没发出（Mia）" to R1.
- R1's items ①–⑧ (line 141) do not include the carry-over of approved sends to the next run (`executor.ts:2350-2363`). Only step 5c removes it (line 159). No R1 exit check tests that the approving run's model sees the send's own result.
- §0 line 21 says the cutover is in R1 and step 6. §7 line 273 and line 159 say 5c.
- Appendix 2 has no table in §7. Unmapped rows:
  - Row 2: one refusal, two error flags.
  - Row 3: an approved send's output appended as text to a user message when the lane has moved past the placeholder.
  - Row 4: approval pressed while another run is live.
  - Row 6: `mcp_approval` card.
  - Row 11: mail-reply approval result is a fixed sentence.
- R1 ⑧ keeps Pi's mixed-batch rule. That makes row 3's state reachable, and §5b (line 195) covers it for questions only.

Change: add an appendix 2 table to §7. Name the step that makes an approved send's result the call's result in each of the three states (placeholder at the tip, lane moved on, run ended), and give it a test.

### 6. Steps 5b, 5c and 6 still move the confirmation call site more than once

- Step 5b is "可以开始" (line 158). Every tool, recruiting tools included, reaches `requestApproval` through the one `applyTool` path (`executor.ts:5475`, called at 6174 and 6188). A recruiting tool that raises a card (booking, campaign send, reply) cannot become a Pi tool before R1's module exists.
- Line 125 and line 159: 5c moves R1's call site "到 Pi 工具里". Line 160: step 6 then moves "发送确认的检查" into `before_tool`. The same call site moves twice.
- Between 5c and 6 the plan does not say where the approval rules run for tools that have left the executor (`connectorToolRequiresApproval`, the internal list).

Change: state one destination for the confirmation call site and move it once. Either make 5b wait for R1, or say card-raising recruiting tools move in 5c.

### 7. §0 "工具参数形状" points at steps that do not mention it

- Line 19 and §7 line 271 send the repeated validation failures (`recruiting_role` criteria, `recruiting_scheduling` open_questions, `reply_to_email`, `recruiting_candidates` operation) to 5b and 5c.
- Rows 5b and 5c (lines 158–159) list no schema work and no check. Their exit checks are "单测" and two journeys.

Change: put the work in a named step with a check, for example an offline eval per tool or a staging read of validation failures per tool before and after.

### 8. Step 14e renames tools with no cutover

- Line 174 lists the connector tool names (`mcp__<slug>__<tool>`, `web_search_exa`) as supplier-name sources to remove. Its cutover column is only "回滚 = revert".
- Tool names are stored state:
  - `ExternalEffect.kind` (`own-mailbox-sends.ts:73` matches `endsWith: "__send_message"`).
  - The approved-effect replay (`approvalReplayEffectToolName`).
  - Waiting cards, and Pi session history.
  - The instruction text that names the group "instantly" (`recruiting-defaults.ts:493`).
- Steps 5a–5c promise "工具名不变，开着的卡和排队输入照旧对上" (line 157).

Change: say how the names change (alias at the catalog, or stored names kept and only the model-facing name changed), what happens to waiting cards and approved effects under old names, and where 14e sits relative to R1 and 5c.

### 9. Stale line numbers, against the header's claim

Line 3 says every file:line the plan adds or changes was re-read on 4e4d8df. 62 references checked; 52 are right. These 10 carry 853a66a or 4a11be3 numbering:

| Plan reference | On 4e4d8df |
|---|---|
| `own-mailbox-sends.ts:64,67` (lines 25, 170) | `take: 500` is at `:76` |
| `mcp-connector.ts:733` (line 171) | `:714` |
| `mcp-connector.ts:818` (line 171) | `:799` |
| `mcp-connector.ts:1158` (line 174) | `:1139` |
| `executor.ts:5473` `requestApproval` (line 125) | `:5475` |
| `executor.ts:1607` (line 174) | `:1609` |
| `executor.ts:2649` (line 141) | `:2639-2651` |
| `executor.ts:9938-9939` (line 141) | `connectAnswerFirst` at `:9964-9965` |
| `executor.ts:4066` (line 141) | `:4068` |
| `executor.ts:9169-9400` (lines 21, 159) | replay starts at `:9189` |

Also `stuck-work.ts:9` (line 141) is `packages/core/src/stuck-work.ts:9`; in `packages/adapters/src/stuck-work.ts` line 9 is an import. That constant also expires `queued` and `waiting_takeover` runs (`STUCK_WORK_STATUSES`). R1 must say it removes expiry for waiting cards only, or a thread deleting the constant removes the queue's deadlock timeout too.

Change: correct the ten references, or drop the claim in line 3.

Confirmed correct on 4e4d8df (52):
- Adapters: `executor.ts:1427, 2350-2363, 2758-2780, 5476-5488`; `run-projection.ts:430, 560, 987-1000`; `session-host.ts:209-383, 347-383, 399-451, 419-429, 555, 600-614, 613, 727-736`; `session-tools.ts:701`; `guardrails.ts:51-127, 56, 106`; `approval-effect.ts:370-422`; `campaign-send-record.ts:79-81`; `mail-reply.ts:302, 321`; `web-provider-factory.ts:31-33`; `recruiting-research.ts:310, 428`; `recruiting-criteria-check.ts:17, 19, 270-282`; `outreach-stops.ts:228`; `recruiting-checkin-mail.ts:30-31`; `recruiting-round-check.ts:132-149, 146, 281`; `judge.ts:64, 79`; `contact-lookup.ts:28, 35, 39, 123-127`; `builtin-tools.ts:426-428` (one line off).
- Core: `match-score.ts:33-45`; `recruiting-candidates.ts:17, 27, 37` (no non-test caller); `action-approval.ts:29-40, 203-208`; `recruiting-defaults.ts:25-51, 349-361, 369, 382-486, 404-409, 493`; `run-state.ts:121`; `recruiting-reply-sorting.ts:24-35`; `live-work.ts:181, 216, 621`.
- Db, api, web, infra: `db/src/recruiting.ts:4928-4940`; `conversation-session.ts:66, 98`; `recruiting-search-quality.ts:259`; `recruiting-bootstrap.ts:43, 50-60, 53, 66`; `client.ts:38`; `router.ts:4993, 5012`; `env.ts:140-147`; `thread-message-pages.ts:72`; `IntegrationSetup.tsx:280-360`; `ShellMessage.tsx:380-393`; `simulated-ui.mjs:52-58`.
- Sizes and existence: `memory-tools.ts` 415 lines, `schedule-tools.ts` 771, `agent-session/harness-models.ts` and `tool-search.ts` exist, `card-e2e.mjs` and `card-deadlines.mjs` exist, all 50 existing journeys the plan names are on stage.
- Pi 0.87.1: `agent-loop.js:460-465`, `types.d.ts:51, 76`, `models.d.ts:94-95`, `lane.js:355-363, 884`, `lane.resume` / `abort` / `setModel` / `steer` / `followUp`, `./experimental/pico3` with `job.d.ts` `every` / `notBefore`.

## 3. Checks that passed

- **Appendix 21 coverage.** Every CONFUSING or STUCK row, the six hand-off rows, the A rows and M1–M16 appear in §7 (lines 449–506). None is missing.
- **E1–E48.** Each is assigned to an R step by the ranges in lines 114–120, and the seven that a journey cannot test are listed in line 121. The assignment conflicts with §7 (required change 1), but no expectation is unassigned.
- **P8.** Every piece of own harness code is in §5c with a reference, a package and a line cap. The plan requires reading Pi `pico3` before the background-job and hand-off code (lines 161, 209).
- **P9.** R1 ②, R3b, R6a and 14b all have the model read the words and code check structured fields. I found no step that adds a regex or word list in product code.
- **P17.** The R1 typed-approval mechanism reuses the card's effect, checks the argument hash and consumes once. Expired cards are closed at deploy. 5c forbids a late send with no recruiter present. The two P17 points still open are required changes 1 (negative journeys) and 4.

## 4. Can a thread execute it without asking?

Not yet, for four reasons:
- The exit check of each R step is ambiguous (required change 1).
- Two decisions are missing from §6 (required changes 3 and 4).
- Steps 5b, 5c and 6 leave the order of the confirmation move open (required change 6).
- R1's approved-send result path is not specified (required change 5).

W1a–W1f, steps 0–4, 8–12, 14a–14d and 15–17 are executable as written.

## 5. Optional suggestions

- Lines 5, 98 and 228 say appendices "0–21"; 22 now exists.
- Step 6 (line 160): name the five remaining blocks it deletes, or point at the appendix 7 rows.
- Step 4a (line 154): its two journeys would not catch context being rebuilt each run. A unit test that a second run adds no role-context message would.
- Step 14e: "旅程里加一条断言：回复里没有供应商名" reads Kruit's reply. `pr-recruiter-journeys.md` holds that a harness rule reading Kruit's text breaks P9, and `check:standard` refuses a new word list. Make it a judge goal, as `first-words-zh` does.
- R6a and step 8 both change how replies are read (20-thread cap, then `historyId` incremental read). Say that R6a only surfaces `complete:false` and step 8 does the reading, or that the cap fix survives as the backstop sweep.
- R2 wires Exa `/cancel` to the tool's abort signal, and step 8 turns the search into a job. Keep the cancel as one function both call.
- R1: say that an unrelated typed message consumes the waiting card (today's `messageAnswersCards`) and the model re-issues it, so "卡还在" means a new card with the same content.
- Step 12a: "已连的别的服务先查数量再定" and step 16 "类 E 先给维护者看方案" are decisions that belong in §6.
- Line 248 says the three JD journeys become `paid` "按规则定"; appendix 22 says the maintainer decides. Align the two.
- E25 says do-not-contact can be undone and M1 asks for "回到上一版"; R4 and R5 mention neither.
- W1a's replay numbers (9/7/7/7 against 4/8/5/5) show one figure dropping from 8 to 7 with no note.

VERDICT: not ready
