VERDICT: not ready

Reviewed: `repo-doc/plan.md` as regenerated 2026-11-29 14:43 (section 5 with R1–R7), against `repo-doc/../` and rakazo `origin/stage` at 4e4d8df.

Coverage of this review, so nothing is over-read:
- Read in full: plan.md, appendix 20, 21, BRIEF.
- Read the divergence tables and counts: appendix 1, 2, 3, 4, 5, 6, 11, 15, 16, 19 (rows cut at about 400 characters).
- Read only the cited sections: appendix 7, 9, 13, 13b, 14, 17 (§9 and the closing list), 18 (§5), second-read (by grep).
- Not read row by row: appendix 0, 8, 10, 12. The orphan list in item 9 is therefore a floor, not a complete list.
- Nothing was run: no tests, no journeys, no staging reads. All code facts are from `git show` / `git grep` on 853a66a and origin/stage, and from Pi 0.87.1 in `packages/adapters/node_modules/@earendil-works/`.

## Required changes

### A. Conflicts with the maintainer's standing decisions

1. **Card answers: three sections say two opposite things, and two of them contradict the standing decision.**
   - Sections: §2 row "卡片、提问" ("删 答案就是下一个输入"), §5b row "提问和卡片" ("`terminate: true`… 回答作为下一次输入"), §5 step R1 ("回答就是暂停那次调用的结果"), §0 row "批准后重放" ("批准就是发送工具这次调用的结果"), step 6 (same).
   - The standing decision is "a card answer is the paused tool call's result". R1, step 6 and §0 follow it. §2, §5b, appendix 17 §9 (lines 234-260) and appendix 18 §5 ("不做会话树手术去伪造…") design the opposite and delete the code that currently delivers the decision (`session-host.ts:224-374`, shipped by #1931/#1932).
   - Change: pick the decided shape everywhere. State the mechanism that delivers "answer = that call's result" on Pi, since Pi has no paused-call API: either keep the placeholder replacement as named own code in §5c with a line cap, or name another Pi mechanism after reading it (`run_suspend` / `DeferredHandle`, `agent-harness.d.ts:13-18, 214`, was not evaluated by any appendix). Correct appendix 17 §9 and 18 §5 in the same edit.
   - Consequence to fix with it: under the next-input design an approved send's output can only come back as code-written user text, which is appendix 2 row 3's defect and contradicts §0 row "批准后重放".

2. **R1 "发送卡旁打'发吧'就是批准" has no mechanism, and the obvious ones break P9 or P17.**
   - Section: §5 step R1.
   - Code may not read the typed words (P9), and an approval may not be fabricated (P17). The plan does not say who decides that the typed text is a yes.
   - Change: write the mechanism. For example: the typed text is the paused send call's result; the model re-calls the send with a structured field naming the recruiter message; code checks that the message is recruiter-authored, later than the card, in the role chat, that the send arguments equal the card's, and that it is used once.
   - Add negative exit journeys: typed "先别发" under a send card sends nothing; typed "把标题改一下" sends nothing and shows the changed card; a typed unrelated question under a waiting send card does not lose the card.

3. **Supplier names "removed at the source" has no source list and no exit check, and the plan still lists it as a `before_tool` guardrail.**
   - Sections: §5 step 14 (last item), step 6.
   - Change: list the sources and give step 14 a test for each:
     - `contact-lookup.ts` result `provider: "fullenrich" | "contactout" | "leadmagic"` (second-read/ad3.md:29, 62).
     - `db/recruiting-bootstrap.ts:43, 66` service names (13b §3.10, line 192).
     - `core/recruiting-defaults.ts:140`: the instruction itself names suppliers (appendix 9 line 27).
     - Connector tool names and prefixes (`live-work.ts:189`, second-read/cc1.md:55).
     - Provider error text passed through tool results and `run.failed` (appendix 3 row 6, corrected by appendix 15 line 54: the raw text still travels).
   - Exit check: one unit test that walks every tool name, description, schema and fixed result string of each recruiting agent for the supplier list, plus a journey assertion on replies.
   - Say what is deleted in `core/src/vendor-names.ts` (323 lines). Only `hideVendorNames` / `createVendorNameStream` rewrite reply text. `isVendorUrl`, `vendorNeutralServiceName`, `isVendorService`, `recruiterConnectBlock`, `hideVendorBlocks` work on structured fields, and `live-work.ts:4` imports the file.
   - Step 6: "不提供应商" cannot be enforced in `before_tool`. Say where it is enforced once the regex is gone.

4. **Step 6 removes default confirmation for connector writes while any recruiter can still connect any public MCP server.**
   - Sections: §5 step 6, step 12, §0 row "内部操作要批准".
   - Evidence: `core/action-approval.ts:203-208` is the only thing that cards an unknown connector write. Appendix 20 row 7: catalog search and install are visible to all recruiters (`IntegrationSetup.tsx:280-360`, `router.ts:5023, 5042`). `request_connection` takes a free-text provider (`builtin-tools.ts:427`).
   - A write through such a connector (post, send, invite) is a real outside send. Deleting the default before the catalog is closed breaks P17.
   - Change: define "outside send" as a structured allowlist in the §5b send interface, with any unknown connector write treated as an outside send. Or order step 12's catalog and `request_connection` narrowing before step 6. State which.

5. **Developer capabilities: step 5a ports tools that step 12 removes, and five open decisions are missing from §6.**
   - Sections: §5 step 5a, step 9, step 12, §5c row "定时任务", §6.
   - Appendix 20 row 11: `shell`, `write_file`, `allow_computer_site` are in all four recruiting agents (`recruiting-defaults.ts:25-51`), verdict REMOVE. Step 5a makes "文件和命令工具" Pi tools first. §5c keeps `schedule_*` at ≤300 lines while appendix 20 row 15 is undecided.
   - Change: move the tool-removal part of step 12 ahead of 5a and 9, or cut those tools from 5a.
   - Add appendix 20 §5's five decisions to §6: own model/voice, "Write or improve a skill", Routines editor, approval-rules UI, shell/sandbox.
   - Add to step 12 the root cause from appendix 20 §0.3 and §4.2: a non-recruiting bot gets every builtin tool because `recruitingAgentScope` returns undefined (`recruiting-defaults.ts:~359`). Give it a unit test.

6. **R5 "花费到上限时…不中断找 N" contradicts the spend-limit guardrail as written.**
   - Section: §5 step R5; appendix 21 rows 0.2, 4.5, M9.
   - Appendix 21 M9 says the P6/P19 relation is the maintainer's call. The plan asserts an outcome without the rule.
   - Change: state the rule (what happens at the $5 / 120 min run cap in `guardrails.ts:57-127`, and whether a new run continues automatically). Put the open point in §6 if it is not decided. Add a journey that hits the cap.

### B. Internal contradictions and stale state

7. **The plan is baselined on 853a66a; stage is seven commits later and several rows are already done.**
   - Sections: header, §0 rows "交接" and "崩溃恢复", §2 row "交接、子任务", closing paragraph of §5, step 15, R1.
   - Evidence from `git log origin/stage`: #1940 (dd872a1) and #1947 (4e4d8df) are merged. `mirrored-asks.ts` is deleted and the "has not seen it" text is gone from `packages/`.
   - Fix these lines:
     - §0 "交接" still says "交接线程 PR #1940" with the old symptoms.
     - §2 still says "PR #1940 进行中".
     - The §5 closing paragraph still says steps 5–8 wait for PR A/B, while steps 5a–8 say "已合".
     - Step 15 says "等 PR B" while steps 5a–c define PR B as #1947, merged.
     - R1 lists "岗位的卡只在岗位聊天出一张（M12）" as work; #1947 shipped it, so mark it verify-only.
   - "崩溃恢复 → 交接线程" has no PR, step or exit check, and #1940's title does not cover it. Give it a step or mark it out of scope.

8. **Wrong step, PR and status references.**
   - §2 row "工具结果和出错" and §5b row "工具结果" (twice) cite #1942. #1942 is the docs PR (089d835); the fix is #1945 (4a11be3), as §0 and W1a say.
   - §2 row "评测" says "第 2 步"; it is step 0.
   - §0 rows "回信串线", "队列重试", "部署关机" say "W1 已做完". W1b is "单测过，分支回放中", W1c is "本地已写好", §2 says "修复中". Nothing is merged or seen on staging (P11).
   - R1 reads "卡片（原第 R1 步）"; it should be "原第 7 步".
   - §0 row "停止" and §2 row "停止" point to R1, and step 8 says "停止后的投递和第 R1 步一起上". The stop-then-type fix is in R2. Point them at R2, or move the stop work into one step.
   - §0 row "信息被卡住" says "9 处"; §1 says "10 处".
   - Header and §2 footer say the evidence is in files 0–7; it is 0–21 plus second-read.
   - §1 labels 71,670 lines "留" while step 12 removes about 13,800 of them (appendix 20 §3).
   - Step 15 says "轮询和重复订阅与 W1c 一起". W1c is the queue PR, already written; this breaks "每一步一个 PR".

### C. Orphans: findings with no step, or a step that does not name them

9. **Orphans. Add each to a step or to an explicit out-of-scope list.** From the files I read:
   - Appendix 11 D3: usage silently not recorded, 92 times in 31 minutes on staging (appendix 19 line 78). This is the spend guardrail. It sits in §6 with no step.
   - Appendix 11 class G (D15, D16); class F (D13, D14) is only implied by step 10; class B (D4, scratchpad) is only implied by step 9.
   - Appendix 19 line 24 and 79: `ACTOR_DATABASE_URL` is unset on staging, so RLS is not applied at all. Step 11a cannot measure anything until it is set. That is a config change the release thread must be asked for (P25). Not in the plan.
   - Appendix 3: row 5 (partial or errored output posted as a reply), row 8 (no turn cap), row 9 (routine model pin ignored), row 10 (model change mid-session), row 14 (model has no sign of a Stop), row 15 (UI clears before the lane stops), row 16 (two cost sources).
   - Appendix 1: row 4 (forced `/Name` skill never expanded), row 6 (prompt, tools and skills frozen while the session is owned; also appendix 15 line 109), row 9 (a role lead never sees teammates' posted lists), row 12 (cleared-tool-result text instructs).
   - Appendix 4: rows 7 and 8 (session drives hold shared job slots; session pool of 4 waits 11%), row 14.
   - Appendix 5: row 4, 5, 6 (autosave failure hidden, P11), 10, 11 (five judge levels and a fixed two-hour distance, P3/P4; also appendix 14 §3d), 12 (language as a second request, P3), 14 (quick-search remnants, P10), 16 (`previousRunId`, named only in §5b), 17 (skill tells the search how to search, P1; named in §2 with no step), 18, 19, 21, 22, 23. §2 row "约面" promises "确认一次，结果从日历读回" but steps 13 and R4 do not name rows 21–22.
   - Appendix 6: D8 (bounces and replies from another address dropped), D11 (unsubscribe header; step 14 says "不再联系" only), D12 (pending lookups paid twice, P18; also appendix 21 row 6.6), D14 (instruction contradicts Route 2), D15, D17, D18 (step 0 text covers only D16 and the runtime; §0 says "判分如实").
   - Appendix 16: rows 17, 18, 19, 20, 22, 23, 25, 26 are not named by step 15.
   - Appendix 13 §2g: `countRecruitingPeopleFoundSince` second count, stale two-tool text in `recruiting-bootstrap.ts:52-58`, P10 leftovers.
   - §0 items with no real step: "额度没数字" and "约错人改不回来" sit in step 13, which has no deliverable ("修在对应的步里").

10. **Appendix 21: every row is now in scope, but the plan carries no row-to-step table.**
    - Section: §5 steps R1–R7.
    - M1–M16 are all named (checked one by one). Four of five STUCK rows are named.
    - STUCK row 9.7 (same-kind auto-deny, `executor.ts:5468-5479`) is in no R step and no exit journey.
    - CONFUSING rows named nowhere: 0.5, 2.6 / 9.1 (earlier request silently superseded), 2.9, 3.2 (code re-judges on a requirement change, against P3), 3.3, 3.4, 3.6, 4.1 (countdown restarts), 4.4 ("calibration" wording, votes bound to the newest card), 6.2, 6.6, 6.9, 6.10 ("Send now" produces another card), 6.14 (real replies eaten by the auto-reply regex, P9), 7.4, 7.5, 7.6, 9.4 (expired card still sends), 9.6, 9.8, 9.10, A1.2, A2.3, A5.3.
    - Change: put the table in the plan now (row, cause, step, journey). R7 as written defers the mapping, so coverage cannot be checked.
    - Appendix 21 has 33 "未核实" marks, including all mobile cards and Stop (lines 20, 262). The BRIEF addendum asks for zero. Verify them or list them in §6.

### D. Exit checks that would not catch a regression

11. **Step 14 is twelve unrelated fixes in one step.**
    - "每一步一个 PR" then means one PR. Split it by interface (send, search, judge, counts, supplier names).
    - Two items are send or spend defects that hurt recruiters today: "首封重复" (`campaign-send-record.ts:79-81`) and "停止搜索丢人" (`db/src/recruiting.ts:4928-4940`). Under "recruiter first" they belong with R4 and R2, not after step 12.
    - Name the journey for each item; "对应旅程" is not checkable.

12. **Step 13 has no deliverable and no moment at which its exit check applies.** Fold each item into the R step that fixes it, or give it its own change.

13. **Exit checks that do not test what the step changes.**
    - Step 4a/4b: §0 says this step puts the memory index in front of the model and keeps skill text through compaction. None of the four journeys checks either. Add a memory-at-run-start check and a long conversation that compacts.
    - Step 9: the only test is skill name and description length. Add a per-agent tool manifest test (each agent's list, and the system prompt naming only its own tools), and journeys through Outreach and Scheduling. Pi also requires `[a-z0-9-]+` names matching the folder (appendix 1 row 11); current names are prose with spaces (`recruiting-defaults.ts:382-486`).
    - Step 12: `mobile-first-look` is the web UI at a phone viewport (`simulated-ui.mjs:52`, `mobile = false`), not the Expo app. Appendix 20 §0.3 says the largest hole is the Expo app. Say how the native app is checked, or say it is not.
    - Step 12 also needs a CSV import journey if `shell` / `write_file` go (appendix 20 §5).
    - Step 3: "staging 用量记录和 Pi 账本对一次" is a one-off read. Add the unit test for the unknown-model price.
    - Step 6: no check that a removed block stays removed (9.7, connect card, free-slot read) and no check that an unknown connector write still cards (item 4).
    - R steps: for each "新旅程", require that it fails on stage before the change (dev standard 4) and state the paid-run budget for "连过两次" (P19).

14. **`card-e2e` is not a journey in `simulated-journeys.mjs`.** §5b says every listed journey is in that file. It is a separate script, `infra/acceptance/card-e2e.mjs`. Fix the sentence, or say how `pnpm sim:branch` runs it for R1.

### E. Cutover and rollback

15. **Cutover for in-flight cards and approved sends is under-specified.**
    - R1 says "存储格式不变；回滚 = revert". If the answer mechanism changes (item 1), cards waiting at deploy hold the old placeholder, and cards created after deploy are unanswerable after a revert. Require the production count of waiting cards for R1, as step 6 already does, and say how a new-format card is answered after a revert.
    - Steps 5c and 6: approved effects on ended runs are executed in the next run's setup (`executor.ts:2353-2365, 9224-9420`; appendix 2 row 4). When that closure goes, an approved-but-unsent send is orphaned or sent late. Add a production read of effects in status `approved` and a drain rule before the deploy.
    - R1 removes the 24-hour expiry. Say what happens to cards already expired (appendix 21 row 9.4: an expired card's approval still sends).
    - Step 8: "回滚 = revert" after new background search jobs exist loses paid results the reverted code does not know. State that a finished job's people are saved regardless of code version (P11, P19).
    - Step 5b says "RLS 从这里开始用"; step 11b says the worker switches role later. If 5b switches the role before 11a adds policies and grants for the tables outside `actor-db.ts:11-55`, the worker loses access. Say that 5b only introduces the handle on the privileged connection.

### F. Order and dependencies

16. **R1, R2, R5 change the same approval, stop and limit code that steps 5–6 then delete.**
    - `requestApproval` and the card paths are inside the executor closure (`executor.ts:1429-9713`). Doing R1 there and then step 6's "批准就是发送调用的结果" is the same mechanism built twice, with old and new both live in between (P10).
    - Change: move the card and approval mechanism from step 6 into R1 and leave step 6 with the remaining guardrail move and deletions. Or state that R1 is built directly on Pi tools and depends on 5c.
    - Write the real order: R2 (stop) → step 8 with R6. R6 says "和第 8 步一起" but is marked "可以开始", while step 8 comes after 6.
    - R3 is marked "只读改动". It changes the withheld-results check (`executor.ts:2763-2774`) and needs the account-level stream that step 15 schedules "第 8 步后". Its "现在在做什么" line must come from record counts, not a derived stage (P9).

### G. Factual errors

17. **File:line and Pi claims to correct.** 25 references checked; these are wrong:
    - §0 row "回信地址大小写": `mail-reply.ts:302` is the `subject` line of an object literal. The case-sensitive compare is `mail-reply.ts:261` (second-read/ad4.md:88).
    - §0 row "候选人语言": `core/recruiting-candidates.ts:27` is inside `RECRUITING_CANDIDATE_PROFILE_COLUMNS` / `RECRUITING_CANDIDATE_OUTPUT_INSTRUCTIONS`, which have no non-test caller on origin/stage (second-read/cc2.md:80 says the same). The row describes a recruiter-visible bug from dead code. Move it to step 1 or cite the live path.
    - §5c and W1d: `adapters/harness-models.ts` does not exist; the file is `packages/adapters/src/agent-session/harness-models.ts`.
    - §5c: `memory-tools.ts` is 415 lines today against a 300 cap. State the cut.
    - §2 row "Skill": "`lane.skill(name)` 读正文" is wrong. `lane.skill` starts a run with the skill as the prompt (`runtime/lane.js:355-363, 884`). The model reads a skill body with a read tool at `<location>` (`harness/system-prompt.js:1-20`). So "skill 都是文件" needs a file the agent's read tool can open; name it, given item 5.
    - R1 and §2: "去掉同批不结束" is listed as our defect. It is Pi's rule: a batch ends early only when every result sets `terminate` (`types.d.ts:47-51, 72-76`; `agent-loop.js:464`; appendix 17 §9 says so). Removing it needs own code. Name that code and add it to §5c, or drop the item.
    - §5c: "Pi 自带的只有循环、钩子、会话和四个工具" is incomplete. Pi also ships compaction, the skills loader, session search, and an experimental kernel with jobs, tasks and a scheduler (`package.json` export `./experimental/pico3`; `harness/pico3/kinds/job.d.ts`). Under P8, read it before writing the ≤300-line background-jobs and ≤400-line hand-off code, and cite the decision.
    - §0 row "回信送达": `drainInbox` is in the reference column; it is our code (`session-host.ts:613`).
    - §0 and §2 "部署关机": overstated per appendix 15 line 67. The pool stays usable; only in-flight statements and LISTEN are cut at 4 s; `exit_grace_period` is 30.
    - Confirmed correct: `campaign-send-record.ts:79-81`, `own-mailbox-sends.ts:64,67`, `match-score.ts:35-44`, `web-provider-factory.ts:31-33`, `action-approval.ts:29-40, 203-208`, `db/src/recruiting.ts:4928-4940`, `session-host.ts:224-374, 401-502, 410-439`, `executor.ts:1429`, `pi-runtime.ts:246`, `ShellMessage.tsx:380-393`, `schedule-tools.ts` 771 lines, the §1 totals (they sum to 172,086), Pi `timeoutMs` only, `before_run` / `before_tool` / `after_tool`, `requestAbort`, `setModel`, `steer` / `followUp`, `loadSkills` 64 / 1024, default 3 retries, `INTERRUPTION_MARKER`, graphile 0.17.3 `preserve_run_at`.

## Optional suggestions

- §5c "工具搜索 ≤250": with a per-agent tool list (step 9) the need is unproven. Measure the per-agent definition size first (dev standard 1, WeKruit principle 10).
- R1 "答错能改（M2）": say until when an answer can be changed (before the next model turn, or before a queued send leaves).
- R2: say that pausing sends needs no card and resuming does (appendix 21 M5).
- R1 reminders: use the role name and the recruiter's language (appendix 21 M7, rows 6.20 and 9.6).
- Step 17 probably depends on step 8 (search as a background job); say so or say it does not.
- Step 16: class E changes shown grades. Put the staging before/after list for one role in the exit check (appendix 11 class E risk note).
- Step 2a: the approval path is also reached when the auto-review judge escalates (appendix 15 line 107). Delete that branch in the same PR.
- Put the appendix commit next to each cited line. The appendices use 853a66a, 4a11be3 and 089d835.
