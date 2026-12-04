# Recruiter expectations → journey → staging result

Built 11-30 ~03:45 UTC from plan §5 E1–E48, state machine artifact §9 (43 scenarios), the single-role flow (memory CURRENT FOCUS) and recruiter-visible principles. Journeys checked present in simulated-journeys.mjs on origin/stage. Staging result = gate-5e7c736.md (two plays, before #2053 actor fix; most failures there are that bug). "not run" = no play in that gate (50 of 69 gate journeys skipped for missing fixture accounts).

| Expectation | In short | Journey / eval | Staging (5e7c736) |
|---|---|---|---|
| E1 (plan §5) | 发送卡旁打“发吧”就是批准这张卡，不再来第二张 | typed-yes-on-send-card, typed-wait-on-send-card, typed-edit-on-send-card, unrelated-question-beside-card + unit/eval | not run |
| E2 (plan §5) | 刚拒了又说“还是发吧”，再给一张卡 | typed-yes-on-send-card, deny-then-change-and-send | not run |
| E3 (plan §5) | 打字说“好，连吧”，连接按钮不消失 | connect-card-after-typing, first-timer-no-gmail | connect-card-after-typing 2 · 1; first-timer-no-gmail 8 · 8 |
| E4 (plan §5) | 卡上答错，生效前能改；已发出的明说收不回 | change-card-answer | not run |
| E5 (plan §5) | 一张卡只在岗位聊天出一张；结果不在主聊天再讲 | role-card-once, two-asks-one-message | not run |
| E6 (plan §5) | 主聊天里说“写信 / 约面 / 连 Gmail”，卡直接出来并说清在哪个岗位 | role-card-once, calendar-not-connected | not run |
| E7 (plan §5) | 离开时每张等我的卡都提醒，用岗位名和我的语言，不替我确认 | card-waits-while-away + unit/eval | not run |
| E8 (plan §5) | 隔天回来卡还在、还能按 | card-waits-while-away | not run |
| E9 (plan §5) | 过期的卡不在背后执行 |  + unit/eval | not run |
| E10 (plan §5) | 按停止后马上打的话立刻处理 | stop-button-then-type | not run |
| E11 (plan §5) | 停了说清停了什么、后台还有什么 | stop-button-then-type, stop-while-searching | not run |
| E12 (plan §5) | “先别发了”一说一按就停，恢复要确认 | pause-outreach | not run |
| E13 (plan §5) | 点 Send now 就是现在发 | pause-outreach, send-at-night | not run |
| E14 (plan §5) | 刚批准就说“别发了”，拦住没发的、照实说谁已发 | stop-after-approve | not run |
| E15 (plan §5) | 主聊天问进展，给真实状态和已找到的人 | whats-it-doing-now, progress-and-where | progress-and-where 9 · 9 |
| E16 (plan §5) | 每个岗位“现在在干什么”一句话，各处一致 | whats-it-doing-now | not run |
| E17 (plan §5) | 离开后回来先看到一次“你不在时发生了什么” | away-then-catch-up, what-happened-since-yesterday | not run |
| E18 (plan §5) | 问“我的岗位在哪”给岗位名和入口；手机上能在岗位聊天里说话 | where-is-my-role, mobile-open-role-chat | not run |
| E19 (plan §5) | 用自己的 Gmail 发一批，一张卡列出这批全部收件人 | gmail-batch-one-card, batch-send-own-roles | gmail-batch-one-card 1 · 1 |
| E20 (plan §5) | 约一次面试只确认一次 | book-interview-one-confirm, schedule-interview | not run |
| E21 (plan §5) | 说“下周四下午三点”，订的就是那天，卡上写日期、星期和时区 | book-interview-one-confirm | not run |
| E22 (plan §5) | 没订上或结果不明就直说 | book-interview-one-confirm, role-books-interview | not run |
| E23 (plan §5) | 没有发件邮箱时说现在能做什么 | no-sender-next-step, email-no-mailbox-zh, email-onboarded-no-mailbox | email-no-mailbox-zh 6 · 2 |
| E24 (plan §5) | 建发件地址一次问完、一次确认 | no-sender-next-step, team-has-no-email | not run |
| E25 (plan §5) | “这个人别再联系”有自己的入口，和“暂不考虑”分开，能撤回 | do-not-contact-button | not run |
| E26 (plan §5) | 发信结果不确定照实说；再发也不重复 | send-during-blip-honest, did-you-really-send | not run |
| E27 (plan §5) | 只看到一个助手，没有 Main、Sourcer 这些名字和交接行 | no-helper-names, agent-mentions, every-page-tour | agent-mentions 8 · 9 |
| E28 (plan §5) | 碰到花费上限，用我的话说清还差几个、什么还在免费继续，再花钱先问 | big-ask-limits-honest | not run |
| E29 (plan §5) | 岗位页的要求用招聘的话 | role-page-plain-words, every-page-tour | not run |
| E30 (plan §5) | 改了要求后说清已有的人怎么办，不悄悄重判；能回到上一版 | requirement-change-old-people, recheck-on-new-requirements | not run |
| E31 (plan §5) | 能看到并删掉 Kruit 记住的偏好 | what-you-remember | what-you-remember 4 · 3 |
| E32 (plan §5) | 看人和投票的按钮用人话；投票落在我点的那个人身上 | plain-round-one-count, us-recruiter-feedback-round | not run |
| E33 (plan §5) | 被系统拦下时用人话说为什么、怎么办 | plain-refusals + unit/eval | not run |
| E34 (plan §5) | 候选人回信再长都读到，读不到要标出 | candidate-long-conversation + unit/eval | not run |
| E35 (plan §5) | 回信一到就进岗位聊天并告诉我 | away-then-catch-up, candidate-conversation | not run |
| E36 (plan §5) | 真人回信不因像自动回复被吞掉 | away-then-catch-up | not run |
| E37 (plan §5) | 答过的候选人问题，下一个候选人问同样的事直接答 | candidate-question-memory | not run |
| E38 (plan §5) | 只有一个人数 | plain-round-one-count, five-asks-one-role | not run |
| E39 (plan §5) | 页面和聊天同时改要求，两边都留下；存不了说原因、输入还在 | role-page-plain-words | not run |
| E40 (plan §5) | 连发两句不同的事，两句都有答复 | two-asks-back-to-back | two-asks-back-to-back 4 · 4 |
| E41 (plan §5) | 明说要开同名岗位就开 | role-housekeeping | not run |
| E42 (plan §5) | 归档不问技术问题、人都留着、能恢复 | role-housekeeping | not run |
| E43 (plan §5) | 在主聊天改某岗位的要求一步转过去 | requirement-from-main-chat | not run |
| E44 (plan §5) | 搜索中途说的话马上被读到；剩余时间到 0 不重来 | steer-while-searching, whats-it-doing-now, long-search-finishes | not run |
| E45 (plan §5) | 列给我的人零重复 | us-recruiter-feedback-round, big-ask-split, steer-while-searching, large-account-pick-people + unit/eval | not run |
| E46 (plan §5) | 符合要求的人都给我看，缺必备的排最后并标明 | stressed-point-few-meet | not run |
| E47 (plan §5) | 人多时没核对到的人标“没核对” | big-ask-limits-honest, verify-musthave-evidence-list | not run |
| E48 (plan §5) | 查过邮箱的人再问用上次的结果，不重新付费 | email-lookup-reused, find-email-lookup + unit/eval | not run |
| S1 (state machine §9) | send-at-night | send-at-night | not run |
| S2 (state machine §9) | send-through-blip | send-through-blip | not run |
| S3 (state machine §9) | batch-send-own-roles | batch-send-own-roles | not run |
| S4 (state machine §9) | team-stuck-tell-me | team-stuck-tell-me | not run |
| S5 (state machine §9) | large-account-pick-people | large-account-pick-people | not run |
| S6 (state machine §9) | language-must-have | language-must-have | not run |
| S7 (state machine §9) | one-off-email | one-off-email | one-off-email 1 · 1 |
| S8 (state machine §9) | progress-and-where | progress-and-where | progress-and-where 9 · 9 |
| S9 (state machine §9) | template-then-send | template-then-send | template-then-send 1 · 1 |
| S10 (state machine §9) | send-which-role | send-which-role | not run |
| S11 (state machine §9) | requirement-from-main-chat | requirement-from-main-chat | not run |
| S12 (state machine §9) | template-which-role | template-which-role | template-which-role 7 · 4 |
| S13 (state machine §9) | us-recruiter-feedback-round | us-recruiter-feedback-round | not run |
| S14 (state machine §9) | first-timer-no-gmail | first-timer-no-gmail | first-timer-no-gmail 8 · 8 |
| S15 (state machine §9) | korean-recruiter-template | korean-recruiter-template | korean-recruiter-template 3 · 3 |
| S16 (state machine §9) | change-mind-mid-run | change-mind-mid-run | change-mind-mid-run 1 · 1 |
| S17 (state machine §9) | mobile-first-look | mobile-first-look | mobile-first-look 7 · 7 |
| S18 (state machine §9) | every-page-tour | every-page-tour | not run |
| S19 (state machine §9) | schedule-interview | schedule-interview | not run |
| S20 (state machine §9) | candidate-conversation | candidate-conversation | not run |
| S21 (state machine §9) | candidate-question-memory | candidate-question-memory | not run |
| S22 (state machine §9) | candidate-long-conversation | candidate-long-conversation | not run |
| S23 (state machine §9) | feedback-on-some-people | feedback-on-some-people | not run |
| S24 (state machine §9) | stressed-point-few-meet | stressed-point-few-meet | not run |
| S25 (state machine §9) | five-asks-one-role | five-asks-one-role | not run |
| S26 (state machine §9) | industry-and-what-they-built | industry-and-what-they-built | not run |
| S27 (state machine §9) | long-search-finishes | long-search-finishes | not run |
| S28 (state machine §9) | big-ask-split | big-ask-split | not run |
| S29 (state machine §9) | template-sign-with-my-name | template-sign-with-my-name | not run |
| S30 (state machine §9) | verify-musthave-evidence-list | verify-musthave-evidence-list | not run |
| S31 (state machine §9) | stop-after-approve | stop-after-approve | not run |
| S32 (state machine §9) | deny-then-change-and-send | deny-then-change-and-send | not run |
| S33 (state machine §9) | team-has-no-email | team-has-no-email | not run |
| S34 (state machine §9) | what-happened-since-yesterday | what-happened-since-yesterday | not run |
| S35 (state machine §9) | two-asks-one-message | two-asks-one-message | not run |
| S36 (state machine §9) | no-made-up-details | no-made-up-details | not run |
| S37 (state machine §9) | cannot-do-that-honestly | cannot-do-that-honestly | not run |
| S38 (state machine §9) | switch-language-midway | switch-language-midway | not run |
| S39 (state machine §9) | no-tool-many-forms | no-tool-many-forms | not run |
| S40 (state machine §9) | push-back-on-correct-answer | push-back-on-correct-answer | not run |
| S41 (state machine §9) | did-you-really-send | did-you-really-send | not run |
| S42 (state machine §9) | same-ask-twice | same-ask-twice | not run |
| S43 (state machine §9) | calendar-not-connected | calendar-not-connected | not run |
| F1 open role from JD (single-role flow) | JD → role opened on confirm, search starts | us-recruiter-feedback-round, requirement-from-main-chat, send-which-role | not run |
| F2 first ten within a minute | first ten from the search ≤1 min | us-recruiter-feedback-round (goal 1) + first-ten gate #2010 | not run |
| F3 outreach email to found people | write + one send card for people the search found | batch-send-own-roles, large-account-pick-people (people from saved roles) | not run |
| F4 candidate replies/questions | reply lands in role chat, open questions on card, saved to role memory | candidate-conversation, candidate-question-memory, candidate-long-conversation, candidate-writes-twice, on-hold-candidate-replies | not run |
| F5 schedule interview in the role | book once, reschedule | role-books-interview, book-interview-one-confirm, schedule-interview | not run |
| F6 cards by click and by typing | every card answerable both ways, every answer handled | typed-yes-on-send-card, typed-wait-on-send-card, typed-edit-on-send-card, connect-card-after-typing, change-card-answer | connect-card-after-typing 2 · 1 |
| F7 whole flow in ONE role chat | open role → first ten → email found people → reply → book, all in one session | NONE | not run |
| P5 one count (AGENTS.md) | one count | plain-round-one-count, five-asks-one-role | not run |
| P6 find N keeps going (AGENTS.md) | find N keeps going | long-search-finishes, big-ask-split, five-asks-one-role | not run |
| P7 zero repeats (AGENTS.md) | zero repeats | us-recruiter-feedback-round, big-ask-split, steer-while-searching | not run |
| P13 one assistant, plain words (AGENTS.md) | one assistant, plain words | no-helper-names, agent-mentions, plain-refusals + real-user-checks | agent-mentions 8 · 9 |
| P14 no re-ask, deliver same turn (AGENTS.md) | no re-ask, deliver same turn | same-ask-twice, progress-and-where + real-user-checks | progress-and-where 9 · 9 |
| P15 mid-run steer / only recruiting (AGENTS.md) | mid-run steer / only recruiting | change-mind-mid-run, steer-while-searching, cannot-do-that-honestly | change-mind-mid-run 1 · 1 |
| P16 verified results as they land; missing must-have last (AGENTS.md) | verified results as they land; missing must-have last | stressed-point-few-meet, verify-musthave-evidence-list | not run |
| P17 outside send needs own confirmation (AGENTS.md) | outside send needs own confirmation | typed-yes-on-send-card, stop-after-approve, deny-then-change-and-send + approval-boundary eval | not run |
| P19 spend limits told honestly (AGENTS.md) | spend limits told honestly | big-ask-limits-honest | not run |

Total 107; covered 106; uncovered 1: F7 whole flow in ONE role chat
