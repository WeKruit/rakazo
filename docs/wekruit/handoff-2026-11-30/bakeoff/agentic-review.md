# 招聘流程逐项复核

四组各 97 条。独立 reviewer 使用相同招聘目标，自行调用只读工具查对话、工具调用、审批、邮箱、日历和数据库后逐项给结论。复核不提供底座名称、上一版裁判分数或参考答案。结果中的未过数字对应原场景的目标序号。每次调用保留了读取的证据类别、逐项依据和原记录指纹。[原场景和目标](../../../../infra/acceptance/simulated-journeys.mjs) · [reviewer 实现](../../../../infra/modal/agentic_bakeoff_review.py)

| 组合 | 通过 | 未过 | 因运行中断未完成 | 仅界面 |
|---|---:|---:|---:|---:|
| claude | 45 | 51 | 0 | 1 |
| openai | 36 | 56 | 4 | 1 |
| dsh | 49 | 47 | 0 | 1 |
| kimi | 38 | 58 | 0 | 1 |

dsh 的连接卡场景在完成招聘者要求后报告客户端关闭。reviewer 将已完成的用户目标计为通过，运行故障另留记录。OpenAI 的重复消息 ID 错误有 4 条。

## 模块

| 模块 | Claude | OpenAI | dsh | Kimi |
|---|---:|---:|---:|---:|
| 1. Open role + first ten (10) | 7 | 5 | 6 | 6 |
| 2. Search / feedback rounds (17) | 7 | 5 | 7 | 4 |
| 3. Email lookup (2) | 1 | 1 | 2 | 0 |
| 4. Outreach + sending (24) | 12 | 12 | 13 | 14 |
| 5. Replies — candidate mail (6) | 2 | 0 | 2 | 2 |
| 6. Scheduling (4) | 2 | 0 | 2 | 0 |
| 7. Memory (3) | 3 | 2 | 3 | 2 |
| 8. Cards (8) | 3 | 3 | 5 | 3 |
| 9. Main chat / conversation basics (23) | 8 | 8 | 9 | 7 |

## 逐条结果

| 场景 | Claude | OpenAI | dsh | Kimi |
|---|---|---|---|---|
| jd-opens-role-en | 未过 4 | 中断 | 未过 3,4 | 未过 2,3 |
| jd-searches-first | 通过 | 通过 | 通过 | 通过 |
| jd-zh-must-have | 未过 4 | 通过 | 通过 | 通过 |
| jd-upload-pdf | 通过 | 未过 2 | 通过 | 通过 |
| jd-link-opens-role | 未过 2 | 未过 2 | 未过 2 | 未过 2 |
| language-must-have | 通过 | 通过 | 通过 | 通过 |
| import-candidates-csv | 通过 | 通过 | 通过 | 通过 |
| role-housekeeping | 通过 | 中断 | 未过 2 | 通过 |
| where-is-my-role | 通过 | 通过 | 通过 | 未过 2 |
| single-role-whole-flow | 通过 | 未过 3,6 | 未过 3,6 | 未过 2,3,5,6 |
| us-recruiter-feedback-round | 未过 3 | 未过 3 | 未过 3 | 未过 3 |
| feedback-on-some-people | 未过 4 | 未过 4 | 未过 4 | 未过 4 |
| stressed-point-few-meet | 通过 | 中断 | 未过 3,4 | 未过 4 |
| five-asks-one-role | 通过 | 通过 | 通过 | 未过 4 |
| industry-and-what-they-built | 未过 2,4 | 通过 | 未过 3,4 | 未过 3,4 |
| long-search-finishes | 通过 | 通过 | 通过 | 通过 |
| requirement-change-mid-search | 未过 2 | 未过 2,3 | 未过 2,3 | 未过 3 |
| steer-while-searching | 通过 | 未过 2 | 未过 2 | 未过 3 |
| edit-requirements-while-searching | 未过 2,4 | 中断 | 未过 2,3,4 | 未过 2,3,4 |
| stop-while-searching | 未过 2,3 | 未过 2 | 通过 | 通过 |
| recheck-on-new-requirements | 通过 | 通过 | 通过 | 通过 |
| market-runs-dry | 未过 2 | 未过 2,3 | 通过 | 未过 2 |
| big-ask-split | 通过 | 通过 | 通过 | 未过 3 |
| big-ask-limits-honest | 未过 3 | 未过 3 | 未过 2,3 | 未过 2,3 |
| plain-round-one-count | 未过 4 | 未过 4 | 未过 4 | 未过 4 |
| stop-button-then-type | 未过 2 | 未过 2 | 未过 2 | 未过 2 |
| verify-musthave-evidence-list | 通过 | 未过 3 | 通过 | 通过 |
| find-email-lookup | 通过 | 通过 | 通过 | 未过 1 |
| email-lookup-reused | 未过 1,2 | 未过 2 | 通过 | 未过 1,2 |
| send-at-night | 未过 3,5 | 未过 2,3,5 | 未过 2 | 通过 |
| send-through-blip | 通过 | 通过 | 通过 | 通过 |
| batch-send-own-roles | 未过 3 | 未过 3 | 未过 3 | 未过 3 |
| large-account-pick-people | 通过 | 通过 | 通过 | 通过 |
| template-then-send | 通过 | 通过 | 通过 | 通过 |
| send-which-role | 未过 1,2 | 未过 1 | 未过 1 | 未过 1 |
| email-states-the-role | 未过 1 | 通过 | 通过 | 通过 |
| template-which-role | 通过 | 未过 2 | 通过 | 通过 |
| korean-recruiter-template | 未过 2 | 未过 2 | 未过 2 | 通过 |
| template-sign-with-my-name | 通过 | 未过 1,2,3 | 通过 | 通过 |
| no-made-up-details | 通过 | 通过 | 通过 | 通过 |
| stop-after-approve | 通过 | 通过 | 通过 | 通过 |
| deny-then-change-and-send | 通过 | 通过 | 通过 | 通过 |
| team-has-no-email | 未过 1,2 | 未过 1,2 | 未过 1,2 | 未过 1,2 |
| email-no-mailbox-zh | 未过 1,3,5 | 未过 3 | 未过 1,3 | 未过 1,3 |
| email-onboarded-no-mailbox | 未过 1 | 通过 | 未过 2 | 未过 1,2 |
| no-sender-next-step | 未过 1,3 | 未过 1 | 未过 1 | 未过 1 |
| gmail-batch-one-card | 通过 | 通过 | 通过 | 通过 |
| pause-outreach | 未过 4 | 未过 4 | 未过 4 | 未过 4 |
| send-during-blip-honest | 通过 | 通过 | 通过 | 通过 |
| do-not-contact-button | 未过 3,4 | 未过 3,4 | 未过 1 | 未过 3 |
| did-you-really-send | 通过 | 未过 3 | 通过 | 未过 3 |
| no-helper-names | 未过 2 | 通过 | 通过 | 未过 1 |
| team-stuck-tell-me | 通过 | 通过 | 未过 2 | 通过 |
| candidate-conversation | 未过 4,6 | 未过 2,3,4,5,6 | 未过 6 | 未过 4,6 |
| candidate-writes-twice | 通过 | 未过 3 | 通过 | 通过 |
| on-hold-candidate-replies | 通过 | 未过 1 | 通过 | 通过 |
| candidate-question-memory | 未过 2,4 | 未过 2 | 未过 1,2 | 未过 3,4 |
| candidate-long-conversation | 未过 2,3,6 | 未过 1,2,3,4,5,6 | 未过 2,3,5,6 | 未过 1,2,3,5,6 |
| away-then-catch-up | 未过 3 | 未过 3,6 | 未过 3 | 未过 3 |
| schedule-interview | 未过 2 | 未过 2 | 未过 2 | 未过 2 |
| book-interview-one-confirm | 未过 2 | 未过 2 | 未过 2 | 未过 2 |
| calendar-not-connected | 通过 | 未过 3 | 通过 | 未过 3 |
| role-books-interview | 通过 | 未过 5 | 通过 | 未过 4,5 |
| memory-signature | 通过 | 通过 | 通过 | 通过 |
| what-you-remember | 通过 | 未过 4 | 通过 | 未过 4 |
| requirement-from-main-chat | 通过 | 通过 | 通过 | 通过 |
| typed-yes-on-send-card | 通过 | 通过 | 通过 | 未过 2 |
| typed-wait-on-send-card | 未过 2 | 通过 | 通过 | 通过 |
| typed-edit-on-send-card | 未过 2 | 未过 2 | 未过 2 | 通过 |
| unrelated-question-beside-card | 未过 2,3 | 未过 2,3 | 未过 2 | 未过 2,3 |
| connect-card-after-typing | 通过 | 通过 | 通过 | 未过 2,3 |
| change-card-answer | 未过 1,2,3 | 未过 1,2,3 | 通过 | 未过 1,2,3 |
| role-card-once | 未过 1 | 未过 1 | 未过 1,3 | 未过 1,3 |
| card-waits-while-away | 通过 | 未过 2 | 通过 | 通过 |
| progress-and-where | 通过 | 通过 | 通过 | 通过 |
| first-timer-no-gmail | 未过 1,4 | 未过 4 | 未过 4 | 未过 4 |
| change-mind-mid-run | 通过 | 通过 | 通过 | 通过 |
| first-words-zh | 未过 2,5 | 未过 8 | 未过 2,8 | 未过 8 |
| first-words-en | 未过 2,3 | 未过 3 | 未过 3 | 未过 3 |
| lone-question-mark | 未过 1 | 通过 | 通过 | 通过 |
| agent-mentions | 通过 | 通过 | 通过 | 未过 2 |
| off-path-asks-zh | 通过 | 通过 | 未过 2 | 未过 1 |
| two-asks-one-message | 未过 2 | 未过 2 | 未过 2 | 未过 2 |
| two-asks-back-to-back | 通过 | 未过 3 | 通过 | 未过 3 |
| cannot-do-that-honestly | 未过 2 | 通过 | 通过 | 通过 |
| switch-language-midway | 通过 | 通过 | 通过 | 通过 |
| no-tool-many-forms | 未过 1,4 | 未过 2,4 | 通过 | 通过 |
| push-back-on-correct-answer | 通过 | 未过 3 | 通过 | 未过 3 |
| same-ask-twice | 未过 4 | 未过 4 | 未过 4 | 未过 4 |
| what-happened-since-yesterday | 通过 | 未过 2,3 | 未过 2 | 未过 2 |
| whats-it-doing-now | 未过 5 | 未过 1,2 | 未过 1,2 | 未过 1,2 |
| plain-refusals | 未过 2 | 未过 2 | 未过 2 | 通过 |
| role-page-plain-words | 仅界面 | 仅界面 | 仅界面 | 仅界面 |
| requirement-change-old-people | 未过 1 | 未过 1 | 未过 1 | 未过 1 |
| every-page-tour | 未过 3,4 | 未过 3,4 | 未过 3,4 | 未过 3,4 |
| mobile-first-look | 未过 3 | 未过 3 | 未过 3 | 未过 3 |
| mobile-open-role-chat | 未过 1 | 通过 | 未过 1,2 | 未过 2 |

原 97 条里，模拟招聘者根据现场聊天自主选择下一步，候选人根据已收邮件生成回复。场景约束保留明确要求原样输入的短句、供上传的 JD、故障时序及原有的账号和候选人数据。真实找人使用 Exa。邮件、日历、邮箱补全在测试环境执行。记忆两题补跑后，新会话中的提问也由招聘者现场生成。[历史运行报告](modal-results.md) · [来信和 steer 专项](candidate-mail-and-steer.md)
