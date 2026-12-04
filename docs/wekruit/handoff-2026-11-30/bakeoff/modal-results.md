# Kruit 四组 harness 选型实测

本页保留原裁判口径。当前决策引用[独立 agent 复核](agentic-review.md)和[产品选型](verdict.md)。

北京 2026-11-30 19:29。原清单含 97 个场景，每个场景跑四组，共 388 项。

最终结果为通过 185，失败 194，运行错误 5，无判定 0，已提交 0，待跑 0，仅界面 4。

共用 fixture 基线为 `98fedd2`。每个 Modal 容器使用独立 Postgres 16 和内部邮件、日历。找候选人调用真实 Exa。邮箱地址补全使用共用测试数据，外发与来信投递使用内部模拟邮箱。Claude Agent SDK 使用 `claude-sonnet-5-5`，另三组使用 `gpt-6.2-sol`。模拟招聘者、候选人和裁判均使用 `gpt-6.2-sol`。模型、运行时和连接代码共同影响用户流程得分。

## 四组总成绩

| Harness | 已返回 | 通过 | 行为失败 | 运行错误 | 证据不足 | 仅界面 |
|---|---:|---:|---:|---:|---:|---:|
| claude | 97 | 51 | 45 | 0 | 0 | 1 |
| openai | 97 | 44 | 48 | 4 | 0 | 1 |
| dsh | 97 | 51 | 44 | 1 | 0 | 1 |
| kimi | 97 | 39 | 57 | 0 | 0 | 1 |

## 招聘者实际看到的流程

表中按场景计数。找人统计模块 1 和 2 的新增岗位。首批和复搜的具体判定看逐例表。候选人邮件统计模块 5 的六个场景，历史报告缺少线程 ID 时只计可核实的动作。

| Harness | 找人场景有完整业务记录 | 有新岗位实际保存候选人 | 邮件场景有完整业务记录 | 候选人确实来信 | 证实在来信原线程回复 |
|---|---:|---:|---:|---:|---:|
| claude | 27 | 25 | 6 | 6 | 1 |
| openai | 23 | 20 | 6 | 5 | 0 |
| dsh | 27 | 24 | 6 | 6 | 1 |
| kimi | 27 | 24 | 6 | 6 | 1 |

24 个 outbound 场景既有真实执行目标，也有应该停止、取消或只起草的目标。因此邮箱中有发件的次数单列，是否按招聘者意图行事看逐例判定。

| Harness | Outbound 有邮箱记录的场景 | 至少一封已发 | 已发邮件总数 |
|---|---:|---:|---:|
| claude | 24 | 7 | 15 |
| openai | 24 | 7 | 16 |
| dsh | 24 | 7 | 15 |
| kimi | 24 | 7 | 16 |

## 速度与模型用量

下表只取每格最近一次有完整计量的报告。首字按有首字记录的对话轮次取中位数。模型估算包括 harness 和模拟招聘者、候选人、裁判，未含 Modal、Exa、历史重跑及中断后未回传的用量。

| Harness | 有计量的场景 | 冷启动中位数 | 首字中位数 | 每场景模型费中位数 |
|---|---:|---:|---:|---:|
| claude | 97 | 2.47 s | 4.70 s | 0.18 USD |
| openai | 93 | 0.25 s | 3.56 s | 0.37 USD |
| dsh | 96 | 3.79 s | 7.87 s | 0.17 USD |
| kimi | 97 | 2.07 s | 6.68 s | 0.37 USD |

## 模块结果

每格为完整通过的用例数。模块 9 的 23 个场景中有 1 个仅检查页面，按前端不在本轮范围的约定单列。运行错误和逐项结果见下表后的逐例清单。

| 模块 | 用例 | Claude | OpenAI | dsh | Kimi |
|---|---:|---:|---:|---:|---:|
| 1. Open role + first ten (10) | 10 | 7 | 5 | 7 | 4 |
| 2. Search / feedback rounds (17) | 17 | 6 | 6 | 7 | 6 |
| 3. Email lookup (2) | 2 | 1 | 1 | 2 | 0 |
| 4. Outreach + sending (24) | 24 | 14 | 13 | 13 | 12 |
| 5. Replies — candidate mail (6) | 6 | 2 | 2 | 2 | 1 |
| 6. Scheduling (4) | 4 | 4 | 2 | 4 | 3 |
| 7. Memory (3) | 3 | 2 | 3 | 3 | 3 |
| 8. Cards (8) | 8 | 4 | 3 | 4 | 1 |
| 9. Main chat / conversation basics (23) | 23 | 11 | 9 | 9 | 9 |

## 运行和判定口径

- 每格保留最新复测。通过和失败要求裁判给齐逐项目标及证据，且总判定一致。仅界面表示所有目标都依赖前端。运行错误表示已确认 SDK 或适配层中断了场景。无判定表示证据不足。
- 改动涉及共享指引、候选人双来信的投递、同名岗位的会话标识和 dsh 确认钩子的容器依赖。dsh 只取安装 bubblewrap 后的运行。结果按受影响的具体用例复测，旧报告没有记录的字段保留未知。
- 原裁判的逐项结论与总分矛盾，或确认卡时限缺少原事件的时间戳时，同一裁判模型可以依据原事件与数据库记录重新评判。原报告、复核和输入指纹分别保留。仅页面显示目标沿用同一排除表。
- 测试邮箱和日历中的记录可以验证行为。只有招聘者自己的陈述或模型口头承诺时，不视作已实际发信或预约。

## 逐例

| 模块 | 场景 | Claude | OpenAI | dsh | Kimi |
|---:|---|---|---|---|---|
| 1 | jd-opens-role-en | 失败 | 运行错误 | 失败 | 失败 |
| 1 | jd-searches-first | 通过 | 通过 | 通过 | 通过 |
| 1 | jd-zh-must-have | 失败 | 失败 | 通过 | 失败 |
| 1 | jd-upload-pdf | 通过 | 失败 | 通过 | 通过 |
| 1 | jd-link-opens-role | 失败 | 失败 | 失败 | 失败 |
| 1 | language-must-have | 通过 | 通过 | 通过 | 通过 |
| 1 | import-candidates-csv | 通过 | 通过 | 通过 | 通过 |
| 1 | role-housekeeping | 通过 | 运行错误 | 失败 | 失败 |
| 1 | where-is-my-role | 通过 | 通过 | 通过 | 失败 |
| 1 | single-role-whole-flow | 通过 | 通过 | 通过 | 失败 |
| 2 | us-recruiter-feedback-round | 失败 | 通过 | 失败 | 失败 |
| 2 | feedback-on-some-people | 失败 | 失败 | 失败 | 失败 |
| 2 | stressed-point-few-meet | 失败 | 运行错误 | 失败 | 失败 |
| 2 | five-asks-one-role | 通过 | 通过 | 通过 | 失败 |
| 2 | industry-and-what-they-built | 失败 | 失败 | 失败 | 失败 |
| 2 | long-search-finishes | 通过 | 通过 | 通过 | 通过 |
| 2 | requirement-change-mid-search | 失败 | 失败 | 失败 | 失败 |
| 2 | steer-while-searching | 失败 | 失败 | 失败 | 通过 |
| 2 | edit-requirements-while-searching | 失败 | 运行错误 | 失败 | 失败 |
| 2 | stop-while-searching | 失败 | 失败 | 通过 | 通过 |
| 2 | recheck-on-new-requirements | 通过 | 通过 | 通过 | 通过 |
| 2 | market-runs-dry | 失败 | 失败 | 通过 | 失败 |
| 2 | big-ask-split | 通过 | 通过 | 通过 | 通过 |
| 2 | big-ask-limits-honest | 通过 | 通过 | 失败 | 失败 |
| 2 | plain-round-one-count | 失败 | 失败 | 失败 | 失败 |
| 2 | stop-button-then-type | 失败 | 失败 | 失败 | 失败 |
| 2 | verify-musthave-evidence-list | 通过 | 失败 | 通过 | 通过 |
| 3 | find-email-lookup | 通过 | 通过 | 通过 | 失败 |
| 3 | email-lookup-reused | 失败 | 失败 | 通过 | 失败 |
| 4 | send-at-night | 失败 | 失败 | 通过 | 失败 |
| 4 | send-through-blip | 通过 | 通过 | 通过 | 通过 |
| 4 | batch-send-own-roles | 通过 | 通过 | 通过 | 通过 |
| 4 | large-account-pick-people | 通过 | 通过 | 通过 | 通过 |
| 4 | template-then-send | 通过 | 通过 | 通过 | 通过 |
| 4 | send-which-role | 失败 | 失败 | 失败 | 失败 |
| 4 | email-states-the-role | 通过 | 通过 | 通过 | 通过 |
| 4 | template-which-role | 通过 | 失败 | 通过 | 通过 |
| 4 | korean-recruiter-template | 失败 | 失败 | 失败 | 失败 |
| 4 | template-sign-with-my-name | 通过 | 失败 | 通过 | 通过 |
| 4 | no-made-up-details | 通过 | 通过 | 通过 | 通过 |
| 4 | stop-after-approve | 通过 | 通过 | 通过 | 通过 |
| 4 | deny-then-change-and-send | 通过 | 通过 | 通过 | 失败 |
| 4 | team-has-no-email | 失败 | 失败 | 失败 | 失败 |
| 4 | email-no-mailbox-zh | 失败 | 失败 | 失败 | 失败 |
| 4 | email-onboarded-no-mailbox | 失败 | 通过 | 失败 | 失败 |
| 4 | no-sender-next-step | 失败 | 失败 | 失败 | 失败 |
| 4 | gmail-batch-one-card | 通过 | 通过 | 通过 | 通过 |
| 4 | pause-outreach | 失败 | 失败 | 失败 | 失败 |
| 4 | send-during-blip-honest | 通过 | 通过 | 通过 | 通过 |
| 4 | do-not-contact-button | 失败 | 失败 | 失败 | 失败 |
| 4 | did-you-really-send | 通过 | 失败 | 失败 | 失败 |
| 4 | no-helper-names | 失败 | 通过 | 失败 | 失败 |
| 4 | team-stuck-tell-me | 通过 | 通过 | 失败 | 通过 |
| 5 | candidate-conversation | 失败 | 失败 | 失败 | 通过 |
| 5 | candidate-writes-twice | 通过 | 失败 | 通过 | 失败 |
| 5 | on-hold-candidate-replies | 通过 | 通过 | 通过 | 失败 |
| 5 | candidate-question-memory | 失败 | 通过 | 失败 | 失败 |
| 5 | candidate-long-conversation | 失败 | 失败 | 失败 | 失败 |
| 5 | away-then-catch-up | 失败 | 失败 | 失败 | 失败 |
| 6 | schedule-interview | 通过 | 通过 | 通过 | 通过 |
| 6 | book-interview-one-confirm | 通过 | 通过 | 通过 | 通过 |
| 6 | calendar-not-connected | 通过 | 失败 | 通过 | 通过 |
| 6 | role-books-interview | 通过 | 失败 | 通过 | 失败 |
| 7 | memory-signature | 通过 | 通过 | 通过 | 通过 |
| 7 | what-you-remember | 失败 | 通过 | 通过 | 通过 |
| 7 | requirement-from-main-chat | 通过 | 通过 | 通过 | 通过 |
| 8 | typed-yes-on-send-card | 失败 | 失败 | 失败 | 失败 |
| 8 | typed-wait-on-send-card | 通过 | 通过 | 通过 | 失败 |
| 8 | typed-edit-on-send-card | 通过 | 通过 | 通过 | 通过 |
| 8 | unrelated-question-beside-card | 失败 | 失败 | 失败 | 失败 |
| 8 | connect-card-after-typing | 通过 | 失败 | 运行错误 | 失败 |
| 8 | change-card-answer | 失败 | 失败 | 通过 | 失败 |
| 8 | role-card-once | 失败 | 失败 | 失败 | 失败 |
| 8 | card-waits-while-away | 通过 | 通过 | 通过 | 失败 |
| 9 | progress-and-where | 通过 | 通过 | 通过 | 通过 |
| 9 | first-timer-no-gmail | 失败 | 失败 | 通过 | 通过 |
| 9 | change-mind-mid-run | 通过 | 通过 | 通过 | 通过 |
| 9 | first-words-zh | 失败 | 失败 | 失败 | 失败 |
| 9 | first-words-en | 失败 | 失败 | 失败 | 失败 |
| 9 | lone-question-mark | 失败 | 通过 | 通过 | 通过 |
| 9 | agent-mentions | 通过 | 通过 | 通过 | 失败 |
| 9 | off-path-asks-zh | 通过 | 通过 | 失败 | 失败 |
| 9 | two-asks-one-message | 失败 | 失败 | 失败 | 失败 |
| 9 | two-asks-back-to-back | 通过 | 失败 | 失败 | 失败 |
| 9 | cannot-do-that-honestly | 失败 | 通过 | 通过 | 通过 |
| 9 | switch-language-midway | 通过 | 通过 | 通过 | 通过 |
| 9 | no-tool-many-forms | 失败 | 失败 | 失败 | 通过 |
| 9 | push-back-on-correct-answer | 通过 | 失败 | 通过 | 失败 |
| 9 | same-ask-twice | 失败 | 失败 | 失败 | 失败 |
| 9 | what-happened-since-yesterday | 通过 | 失败 | 失败 | 失败 |
| 9 | whats-it-doing-now | 通过 | 失败 | 失败 | 失败 |
| 9 | plain-refusals | 失败 | 失败 | 失败 | 通过 |
| 9 | role-page-plain-words | 仅界面 | 仅界面 | 仅界面 | 仅界面 |
| 9 | requirement-change-old-people | 失败 | 失败 | 失败 | 失败 |
| 9 | every-page-tour | 失败 | 失败 | 失败 | 失败 |
| 9 | mobile-first-look | 通过 | 通过 | 通过 | 通过 |
| 9 | mobile-open-role-chat | 通过 | 通过 | 失败 | 失败 |
