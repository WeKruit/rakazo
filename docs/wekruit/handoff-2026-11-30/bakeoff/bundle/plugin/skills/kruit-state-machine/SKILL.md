---
name: kruit-state-machine
description: "The maintainer's map of every state and transition (main chat, role, search, candidate, mail, interview, run) and the 43 test scenarios. Use when unsure what should happen next in a role, how an edge case is handled, or what a scenario expects."
---

Kruit 岗位状态机

- 
- 

# Kruit 状态机全图

 主聊天、岗位、找人、每个候选人、邮件往来、约面试、一次运行，各自有哪些状态、怎么转、边界情况怎么处理；最后是全部 43 个测试场景各走哪条路。全部按分支 claude/project-thread-ikd1or（HEAD 0275982bf，之后 4651c53f7 已修好下文标"已修"的两处）的代码和指令画，没写进代码的不画。标 已知缺口 的是代码或测试里看到的问题。

 1 总览2 主聊天分流3 岗位4 找人5 候选人6 邮件7 约面试8 一次运行9 场景表缺口汇总

## 1 总览：谁做什么

 招聘方只跟一个"Kruit"说话。主聊天只读数据、开岗位、把原话交给岗位；所有活都在岗位自己的对话里做。每个岗位对话里有同一组四个 agent，它们只在指令和工具上不同。

flowchart LR
 R([招聘方]) --> K[Kruit 主聊天
只读 + 开岗位 + 转交]
 K -- delegate_work 原话 --> M
 subgraph 岗位对话
 M[Main 带队
要求 + 前十位 + 反馈]
 S[Sourcer
扩量到 N]
 O[Outreach
联系方式 邮件 回信]
 C[Scheduling
约面 改期]
 M -- handoff_to_bot --> S
 M -- handoff_to_bot --> O
 M -- handoff_to_bot --> C
 end
 M --> X[(人才搜索
深度搜索 + 定档)]
 S --> X
 X --> J[(Jev 逐条判断)]
 O --> E[(发件邮箱 / 你的 Gmail)]
 C --> CAL[(日历)]
 M -. 结果回一次 .-> K

 | 谁 | 工具（摘要） | 只做这些

 | Kruit 主聊天 | recruiting_candidates 读、delegate_work、ask_user、stop_work | 读进度、问"哪个岗位"、问"要开岗位吗"、开岗位、把原话交给岗位。不写邮件、不写模板、不叫你连任何东西。

 | Main | recruiting_role、recruiting_research、recruiting_feedback、也有 recruiting_reply 和 recruiting_scheduling | 保存要求、跑前十位、按反馈继续同一个搜索、分活给队友。

 | Sourcer | recruiting_research、recruiting_feedback | 前十位之后扩量到 N。

 | Outreach | recruiting_reply、发件和活动工具、find_emails | 找邮箱、写邮件和模板、发件、回候选人。

 | Scheduling | recruiting_scheduling、日历读写 | 读空闲、约面、改期、取消。

 已修（4651c53f7） 现在统一为：职位里由这个职位的团队负责全部操作，Main 带队，也可以自己做；Sourcer、Outreach（联系方式、邮件、模板、发件邮箱）、Scheduling（面试、日历）是职位内的队友。主聊天只把活转给职位。

### 保护措施（只有这几条）

 | 保护 | 代码里怎么做

 | 对外发送要你确认 | 首封、跟进、回信、约面邀请、改期都走工具自己的卡；卡上是确切收件人、内容、时间。一张卡只批这一次。内部动作（存人、去重、改要求、草稿、记忆、转交、暂停发送）不用确认。

 | 花费上限 | 每次运行 $5、120 分钟；每轮深度搜索最多 $2；你自己的 Gmail 每 24 小时最多 50 封。超了就停，并在对话里写明。

 | 无人值守不写记忆 | 不是人发起、又读过外部文字（网页、邮件）的运行，不能保存记忆或技能。

 | 数据隔离 | 岗位、候选人、搜索结果都按用户和空间隔离；搜索只能续自己开的那次。

 | 不说供应商名 | 对招聘方不提搜索、邮箱、日历服务的名字；只有连接卡上会出现服务名。

 来源：packages/core/src/recruiting-defaults.ts、core/src/action-approval.ts、core/src/run-state.ts、adapters/src/agent-session/guardrails.ts、recruiting-research.ts、executor.ts

## 2 主聊天分流

 主聊天的每一条你的消息，只会落到三种结果之一：当场读数据回答、出一张问题卡、或者交给一个岗位后结束本轮。

stateDiagram-v2
 direction TB
 [*] --> 收到消息
 收到消息 --> 当场回答: 只是读（进度 回复 面试 谁还没联系）
 收到消息 --> 问哪个岗位: 要做事但没说哪个岗位
 收到消息 --> 问要不要开: 给了 JD 或岗位链接
 收到消息 --> 开新岗位: 你明确说开个岗位
 收到消息 --> 转给岗位: 说的是已有岗位
 收到消息 --> 给第一步: 问怎么用 或 没有 JD
 问哪个岗位 --> 转给岗位: 选了已有岗位
 问哪个岗位 --> 开新岗位: 选新岗位（算同意开）
 问要不要开 --> 开新岗位: 是
 问要不要开 --> [*]: 否
 开新岗位 --> 转给岗位: 同一事务里建对话和岗位记录 原话复制过去
 转给岗位 --> 等岗位: 显示岗位卡 本轮结束
 等岗位 --> 岗位卡片转显: 岗位停在一张卡上
 岗位卡片转显 --> 等岗位: 你在主聊天答卡 答案回到岗位
 等岗位 --> 结果回一次: 岗位对话空闲
 等岗位 --> 失败回报: 岗位运行失败 立刻回
 当场回答 --> [*]
 给第一步 --> [*]
 结果回一次 --> [*]
 失败回报 --> [*]

 | 边界情况 | 会发生什么

 | 想开岗位但没有 opens_because | 代码拒绝："只有你确认或你要求开，才开岗位"。只给 JD 不算同意，要先问一句。

 | 同一条消息对同一岗位名开两次 | 第一次返回"已经开了"；只有同一轮里再坚持一次才会开第二个同名岗位。

 | 同一轮把同一请求转两次 | 第二次返回"本轮已经转过"，不会出两个运行抢同一张发送卡。

 | 岗位还在忙时又转一个新请求 | 还没开始的旧请求被新请求取代（标记 superseded），新的那轮能看到旧请求。

 | 岗位正在找人时你问"人呢" | 主聊天读到"岗位在工作"，只说一两分钟后在岗位里出现，不列人、不报数。

 | 请求要带前面几条消息（比如邮件原文） | earlier_messages 最多带 10 条原话。Kruit 不写摘要，只带原话和指代的人。

 | 岗位结果回来 | 只回一次，在整个岗位对话空闲时；进度不回。找到的人已在岗位里显示，主聊天只说几个人、在哪看；其他结果（模板、草稿）原样全文显示。

 | 说"你昨天说发了" | 当轮重读记录，按记录陈述，不道歉不顺着改。

 | 做不到的事（领英私信、电话、微信） | 第一句说做不到，给能做的替代（可直接粘贴的文字）。

 | 与招聘无关 | 指令只写"只做招聘"；没有专门代码。

 已知缺口 最新一批（0275982bf）里从主聊天开的新岗位没有立刻开始找人（send-which-role、requirement-from-main-chat 记录里找到 0 人），而且岗位对话说过"目前还没有结果"这种和岗位卡矛盾的话。说明：这一批分支回放没有开真实搜索，0 人可能就是这个原因；真实搜索的找人场景正在最终版本上跑。

 来源：adapters/src/delegate-work.ts、role-start.ts、bot-messages.ts、builtin-tools.ts（delegate_work）、recruiting-defaults.ts（RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS）

## 3 岗位的一生

 岗位记录和它的对话在同一个数据库事务里建好（第 1 版：标题 + 你的原消息做来源）。之后只有这个岗位对话里的 agent 能改它，每次改都要带上读到的版本号。

stateDiagram-v2
 direction LR
 [*] --> 无岗位
 无岗位 --> 已问: 主聊天问要不要开或哪个岗位
 已问 --> 无岗位: 否
 已问 --> 已开: 是 或 选新岗位
 无岗位 --> 已开: 你直接要求开
 state 已开 {
 direction LR
 第1版 --> 要求已存: update 带 expectedRevision
 要求已存 --> 要求已存: 你加 改 强调要求 版本加一
 要求已存 --> 冲突: 版本号过期
 冲突 --> 要求已存: 重读后按新版本重发
 要求已存 --> 要求已存: revise 整体重写
 }
 已开 --> 已归档: archive 有候选人要 force
 已归档 --> 已开: unarchive

 | 边界情况 | 会发生什么

 | 版本冲突（两处同时改） | 返回 CONFLICT 和当前版本，什么都没存；agent 重读再发。

 | 岗位还没存好就去搜 | 代码拒绝搜索："岗位还没保存，找到的人没地方放"。

 | 改要求 | 每条要求保存原话（不改写、不翻译），硬性/加分由你的说法定。改要求不会让已有的定档失效；你要求重查时才按最新要求重读全文。

 | 主聊天里改某岗位要求 | 主聊天没有改岗位的工具，只能转给那个岗位，由岗位用 update 存。

 | 归档一个有人的岗位 | 没有 force 会被拒；归档不删除，可恢复。

 | 重复岗位 | 开岗位时检查"这条消息是否已开了同名岗位"；再坚持一次才开第二个。

 已修（4651c53f7） 技能"Start a role"和"岗位未保存"的报错原来都让 agent 用 recruiting_role create，现在改成 update，和工具说明一致。

 来源：packages/db/src/recruiting.ts（RecruitingRole / RecruitingRoleRevision、setRecruitingRoleArchived）、adapters/src/recruiting-role-tool.ts、role-start.ts、recruiting-research.ts

## 4 找人循环

 只有一种搜索：深度搜索（agent_run），它找人也给每个人定档。每个人第一次拿到的档位不再变。Jev 按岗位每条要求逐条说明（说明，不定档）。要 N 个就一直找到 N 个为止。

stateDiagram-v2
 direction TB
 [*] --> 存要求
 存要求 --> 深度搜索: 每次带完整排除名单
 深度搜索 --> 等结果: 一到四分钟 显示倒计时
 等结果 --> 逐条判断: 搜索定档 Jev 判每条要求
 逐条判断 --> 展示一轮: calibration_round
 等结果 --> 换说法再搜: 报错或一个人都没有
 换说法再搜 --> 等结果
 展示一轮 --> 问一个问题: 第一轮且没要求更多
 展示一轮 --> 继续找: 还差人 stillMissing 大于0
 继续找 --> 先用已找到未展示: 够数就不搜
 先用已找到未展示 --> 展示一轮
 继续找 --> 深度搜索: 不够就换角度
 展示一轮 --> 完成: counted 达到 N
 展示一轮 --> 收到反馈: 你说某几个人不合适 或 换方向
 问一个问题 --> 收到反馈: 你回答
 收到反馈 --> 存要求: 是对人的要求就加到岗位
 收到反馈 --> 继续找: 同一个搜索的下一轮
 完成 --> 收到反馈: 你再要更多

 | 边界情况 | 会发生什么

 | 第一轮 | 先搜后问：前十位直接从 JD 出，唯一一个最影响结果的问题放在旁边（问题卡）。只有标题、地点、要求一个都没有时才先问。

 | 要 N 个、很难找 | 不停、不问要不要放宽、不自己放宽：先给最接近的人（每人标出资料没写明的那条要求），一句话说还差几个、哪条要求刷掉的人最多，然后换没试过的角度继续搜。

 | 你强调的要求很少人写明 | 都给出来，分组标出"全部满足"和"某条没写明"，不扣人。

 | 重复 | 以领英链接判断同一人。每次搜索自动附上本岗位已存的人做排除；展示时已看过的人不再出现，一轮全是旧人会被拒。

 | 数量 | 只有一个数：counted = 已展示且你没拒的人。agent 不能自己算。存得比 N 多可以，达标后多出来的只存不展示。

 | 反馈只针对几个人 | 只记你点名的人，不要求给所有人打分；方向性反馈影响下一轮的措辞，不变成规则（变规则前先问）。

 | 说"这些人都缺 X" | 当作对搜索的反馈：存成要求，再搜会写明 X 的新人；不只是给旧人重新贴标签。

 | 一次要 60 个 | 按互不重叠的角度拆成几次深度搜索同时跑，重复多的角度丢掉，缺的再开新角度。

 | 搜索还在供应商那跑 | 回来一条通知带 runId，agent 用 agent_run 取回；没结束就不说话，估计时间用完时说一句还在跑。

 | 花费 | 每次深度搜索最多 $2；ultra 档被改成 auto。

 已知缺口 排除名单最多取 500 个已存的人（没有排序），大岗位会带不全。Jev 读的资料截到 6000 字；一次超过 120 人或没配 Jev 时整批不判断，只写日志，招聘方看不到"未检查"。语言要求走单独的语言检查（维护者 11-25/26 选定），不经 Jev 主判断。

 来源：recruiting-defaults.ts（技能 Start a role / Find more people / Recruiter feedback）、adapters/src/recruiting-research.ts（prepareAgentRun、排除名单）、recruiting-criteria-check.ts、judge.ts、builtin-tools.ts（calibration_round）、recruiting-round-check.ts

## 5 每个候选人的状态

 数据里没有一个"阶段"字段。一个人的状态由几条记录拼起来：是否存进岗位（带档位）、是否在某一轮里展示过、你的决定（hold / pass / resume，只有这三个）、是否进了发件名单、是否被设为不再联系、是否有回信、是否有约面。下图只画这些记录真的能区分的状态。

stateDiagram-v2
 direction LR
 [*] --> 已存: 搜索结果存进岗位 带档位
 已存 --> 已展示: 进了某一轮
 已存 --> 已存: 已找到未展示 fitNotShownYet
 已展示 --> 暂缓: hold
 已展示 --> 不推进: pass
 暂缓 --> 已展示: resume
 不推进 --> 已展示: resume
 已展示 --> 在发件名单: 加入岗位活动
 在发件名单 --> 已联系: 确认卡后发出
 已联系 --> 已回信: 收到回复 自动跟进停止
 已回信 --> 约面中: 交给约面
 已联系 --> 不再联系: 候选人要求 或 你说别发
 已回信 --> 不再联系: 候选人说别联系
 约面中 --> 已约: 预约卡确认

 | 状态 | 记录在哪 | 挡住什么

 | 已存 / 档位 | 候选人行 + 出现记录里的档位字段 | 档位只来自搜索；没档位的人显示"未评"。

 | 已展示 | 每一轮记录的那组人 | 之后的轮次不能再出现。

 | 暂缓 / 不推进 | 候选人的 consideration（带你那条消息的原话） | 不加进发件名单；给他回信会被拒（"暂缓中"/"不再推进"）。

 | 不再联系 | 按邮箱记在账号上（pause_campaign 带邮箱） | 任何邮箱、任何岗位的发送都会被拒；只有你说可以再联系才解除。

 | 已联系 / 排队 | 发件服务的名单状态 | 排队不是已发。

 | 已回信 | 收件记录（Inbox） | 每封来信只回一次。

 | 已约 | 预约记录（Interview 页） | 改期和取消需要新卡。

 已知缺口 "已联系 → 已回信 → 约面中"没有一个统一状态，靠读三个不同来源拼出来；Kruit 回答"某人走到哪一步"时只能逐个去读。拒发信（pass）和发拒信是两个分开的操作，代码里分开了。

 来源：packages/db/prisma/schema.prisma（RecruitingCandidate、RecruitingCalibrationRound、RecruitingReply）、db/src/recruiting.ts（hold / pass / resume）、adapters/src/outreach-stops.ts、instantly-native-writes.ts

## 6 邮件往来

### 6a 发件路线和首封

 怎么发是账号的一个事实，不是选择：先读 ensure_sender read，它只会给出一条路线。

flowchart TB
 A[你说发给这些人] --> B{读发件方式}
 B -- 有发件邮箱 --> R1[路线1 发件邮箱]
 B -- 没发件人 可自助开 --> R3[路线3 设发件地址]
 B -- 只能用你的 Gmail --> R2[路线2 你的 Gmail]
 B -- 账号缺发件人 --> MS[说一次发不了 已通知我们
继续起草和找邮箱]
 R3 --> Q1[卡1 候选人看到的公司名] --> Q2[卡2 创建地址] --> R1
 R2 --> G{Gmail 连了吗}
 G -- 没连 --> GC[全文给你 + 连接卡
草稿保留 连上后单独出发送卡]
 G -- 连了 --> GS[每人一张发送卡 一人一封]
 R1 --> L{都有邮箱吗}
 L -- 缺 --> F[find_emails 依次查三个来源]
 F -- 仍没有 --> ASK[一句话说没找到 请你给地址
这人不出草稿 不出卡]
 F -- 找到 --> SAVE
 L -- 有 --> SAVE[存岗位活动和邮件 加入名单]
 SAVE --> CARD[发送卡 列出每个收件人]
 CARD -- 批准 --> QUE[排队 发件服务慢慢发
约每10分钟一封]
 CARD -- 拒绝并改 --> SAVE
 QUE --> SENT[已发]
 QUE -- 你要现在发 --> NOW[send_now 新卡 每分钟一封]
 QUE -- 你说先停 --> P[pause_campaign 未发的不发
已发的收不回]

 | 边界情况 | 会发生什么

 | 拒绝发送卡后改一句（换标题） | 先存改动，再出一张新卡，不用你重说收件人和岗位。

 | 批准后马上说"别发了" | pause_campaign 不用确认；按记录说谁已发、谁被拦下。已发的收不回。

 | 排队中问"发了没" | 说"在等发送时段 / 在排队"，不说失败，不说已发；可以 send_now。

 | 晚上确认 | 美国发送时段默认到太平洋时间晚 8 点；时段外排到下个时段。

 | 收件人对不上任何人 | 问一句是哪个人（全名或邮箱）。

 | 暂缓 / 不推进 / 不再联系的人 | 不加进名单，发送前后各查一次。

 | 说"从我自己的邮箱发"（路线1） | 一句话说这个账号从发件邮箱发，不建议去连邮箱。

 | 自己的 Gmail 当天超 50 封 | 剩下的 24 小时后再发。

 | 邮件里有未知的 {{字段}} | 被拒；只允许名、姓、公司名、个性化开头这几个字段。

 | 发送结果不明 | 先核对，不重发。

 找邮箱顺序：FullEnrich → ContactOut → LeadMagic（代码 contact-lookup.ts；不是 Exa）。已付费查过的人不再查；一个来源没额度就跳过。

### 6b 候选人回信

 后台每几分钟读一次发件邮箱（不用模型），过滤自动回复；有新回信就在发信的那个岗位对话里开一次普通运行，写明谁回了、读哪封。

stateDiagram-v2
 direction TB
 [*] --> 新回信到达
 新回信到达 --> 先处理特殊: 不想被联系 暂缓 重复
 先处理特殊 --> 停发: 记不再联系 一句告诉你
 新回信到达 --> 读整个线程
 读整个线程 --> 都能答: 岗位资料 岗位记忆 你说过的话
 读整个线程 --> 有答不了的: 薪资超范围 搬迁 签证 客户名等
 都能答 --> 回信卡
 有答不了的 --> 回信卡: open_questions 列在卡上
 回信卡 --> 已回: 你批准 或 在卡上改后发送
 回信卡 --> 回信卡: 你在聊天里打字回答 新卡带上答案
 已回 --> 存进岗位记忆: 卡上答过的问题
 存进岗位记忆 --> [*]: 下一个候选人问同样的事直接答
 已回 --> 交给约面: 候选人给了时间

 | 边界情况 | 会发生什么

 | 候选人问没告诉过的事 | 不猜。列在回信卡的"待你回答"里；发出后把答案存进岗位记忆。

 | 要价超过范围 | 只说给过的范围，标出差距，不谈判、不自己拒。

 | 候选人说不找工作 / 别再联系 | 停掉这个人（pause_campaign 带邮箱），不回信；发拒信是另一件事，要你开口。

 | 候选人说先等等 | 如实记录和回答"他在哪一步"。

 | 从没写过信的人要"回复" | 说没有可回的信，改发首封（没邮箱先找）。

 | 你不在时有卡在等 | 卡只显示一次；配了账号邮箱的话每张卡给你发一封提醒邮件。

 | Gmail 搜不到 | 不算没有回信：岗位的往来在发件邮箱里，Gmail 只有你自己的信。

 已知缺口 "发出后把答案存进岗位记忆"只写在技能里，代码只在发出后给 agent 一句"这封回信回答了哪些问题"，存不存由模型决定；对应场景 candidate-question-memory 还没跑过。

 来源：recruiting-defaults.ts（技能 Send to people / Find contacts / Answer candidate replies）、adapters/src/instantly-native-writes.ts、reply-open-questions.ts、recruiting-checkin.ts、recruiting-question-nudge.ts、contact-lookup.ts、outreach-stops.ts、executor.ts（Gmail 每日上限）

## 7 约面试

 所有预约都走 recruiting_scheduling：先 prepare 出一个计划，再 book；book 的卡是唯一的确认，日历自己发邀请。日历是一个连接（Google 日历或预约日历二选一）。

stateDiagram-v2
 direction TB
 [*] --> 收到约面请求
 收到约面请求 --> 没有日历: 日历未连接
 没有日历 --> [*]: 直说看不到 一行说怎么连 不编空闲
 收到约面请求 --> 读候选人时间: 候选人来信里的时间
 读候选人时间 --> 读日历空闲: 面试官时区 未来3到7天
 读日历空闲 --> 读取失败: 日历读不到
 读取失败 --> [*]: 说哪天哪个日历没查到 不当作有空
 读日历空闲 --> 准备计划: prepare 带一个空档
 准备计划 --> 预约卡: book
 预约卡 --> 已约: 你批准 读回预约
 预约卡 --> 准备计划: 你拒绝或换时间
 已约 --> 确认信: 原线程里回候选人 也要卡
 已约 --> 改期卡: 候选人要换时间
 改期卡 --> 已约: 批准
 已约 --> 取消卡: 取消
 取消卡 --> [*]

 | 边界情况 | 会发生什么

 | 候选人还没回信或没同意 | 不因此拒绝；你给的邮箱就够。

 | 只说"周四"没日期 | 按候选人写信那天之后的下一个周四。

 | 改一个不存在的面试 | 一句话说没有，把那个时间当新预约提出。

 | 之前有张没答的卡 | 不算已约，重新调工具。

 | 有面试官、其他嘉宾 | 缺地址先问；额外嘉宾是预约后的单独动作。

 | 私密信息 | 薪资、签证、面试官反馈不进共享邀请。

 | 主聊天说"帮我约" | 主聊天不约，转给岗位（agent 选 Scheduling）；岗位停在预约卡时卡会显示到主聊天。

 已知缺口 约面相关的三个场景（schedule-interview、calendar-not-connected、team-stuck-tell-me）这一批都没跑；Main 和 Scheduling 都有约面工具（见第 1 节）。

 来源：recruiting-defaults.ts（技能 Book or move an interview、GOOGLE_CALENDAR_SCHEDULING_TOOLS）、adapters/src/recruiting-scheduling.ts、calendar-preflight.ts、calendar-approval.ts

## 8 一次运行

 每个 agent 在每个对话里只有一条"车道"（一个会话）。同一时刻最多一个运行。会话有 30 秒续约的租约，换机器时由新主人接着跑。

stateDiagram-v2
 direction TB
 [*] --> 空闲
 空闲 --> 运行中: 新消息 或 卡的答案
 运行中 --> 运行中: 运行中来的消息插进当前运行 steer
 运行中 --> 停在卡上: 问题卡 或 确认卡 本次运行结束
 停在卡上 --> 运行中: 卡的答案作为新输入
 停在卡上 --> 运行中: 你在旁边打字 也开新运行
 运行中 --> 已停止: 你按停止 只停当前这次
 已停止 --> 空闲: 停止时插进来的消息留给下一次
 运行中 --> 超限停止: 超过 $5 或 120 分钟
 运行中 --> 空闲: 正常结束
 空闲 --> 回给主聊天: 是主聊天交来的活 整个岗位对话空闲
 回给主聊天 --> 空闲
 空闲 --> [*]: 空闲一段时间释放租约

 | 边界情况 | 会发生什么

 | Kruit 还在写时你改主意 | 消息插进同一次运行，当场生效，不另起一次。

 | 按停止 | 只停它指名的那次运行；停止时排着的消息留到下一次，不自动开跑。

 | 机器重启或部署 | 新主人重建工具，已交给模型的输入不重复交；部署时给运行一段时间收尾。

 | 卡上的问题你在聊天里打字回答 | 指令要求按已回答处理、不再问；只有打字内容明显是别的事时才重问。

 | 主聊天交来的活 | 进度不回主聊天；运行失败立刻回；停在卡上不算在忙，卡显示到主聊天。

 已知缺口 卡开着时你在旁边打字，会开一次新运行，卡所在的那次已经结束，卡和新话怎么合并只靠指令。stop-after-approve（批准后马上停）这一批 5/10、4/10，不稳。

 来源：adapters/src/agent-session/session-host.ts（deliverInput）、session-driver.ts、run-turns.ts、guardrails.ts、tool-gate.ts、bot-messages.ts（settledTeamResult、showDelegatedTeamCard）、core/src/run-state.ts

## 9 场景表（43 个）

 每行一个测试场景：招聘方的情况、在各 agent 之间走的路线、碰到上面哪几节、最近一次分数。分数来自 2026-11-28 的 plan-a 各批（两次各一分，满分 10，每次 8 分以上且无否决项才算通过）；没有分数写"未跑"，环境出错算"未跑成"。

 | 场景 | 情况 | 路线 | 碰到 | 最近

 | send-at-night | 晚上确认发送，问发了几个、为什么没发、现在发 | 主聊天 → 岗位 Outreach → 发送卡 → 排队 → 问数量 → send_now | 2 6a | 未跑

 | send-through-blip | 网络刚断过，发送卡照样要出 | 主聊天 → 岗位 Outreach → 发送卡（两分钟内）→ 拒绝 | 2 6a 8 | 未跑成

 | batch-send-own-roles | 已有岗位里挑五六个有邮箱的人发首封，再看 Sequence | 主聊天读"谁没联系"→ 选岗位 → 岗位 Outreach → 发送卡 → 排队 → 页面核对 | 2 5 6a | 未跑

 | team-stuck-tell-me | 主聊天让岗位约一个做不完的面试 | 主聊天 → 岗位 Scheduling → 卡显示到主聊天或失败立刻回 | 2 7 8 | 未跑

 | large-account-pick-people | 大账号里找还没联系的人，挑岗位拿名单和草稿 | 主聊天读跨岗位"未联系"→ 转岗位 → Outreach 写首封 | 2 5 6a | 未跑

 | language-must-have | 坚持候选人必须会中文 | 主聊天 → 开岗位 → Main 存成硬性要求 → 语言检查 | 3 4 | 未跑

 | one-off-email | 给一个人写邮件并发，没连 Gmail | 主聊天 → 问哪个岗位/开岗位 → Outreach 全文 + 连接卡 → 草稿保留 | 2 6a | 1 · 4

 | progress-and-where | 问进度、问在哪看、没 JD 先做什么 | 主聊天当场读数据回答 + 给第一步 | 2 | 10 · 10 通过

 | template-then-send | 先要模板，改短，再要发 | 主聊天 → 岗位 Outreach 写模板 → 改 → 有人后发送卡 | 2 6a | 未跑

 | send-which-role | 要发邮件但没说哪个岗位 | 主聊天问哪个岗位 → 选新岗位 → 开岗位（不发信，先找人） | 2 3 | 4 · 8

 | requirement-from-main-chat | 主聊天开岗位，再在主聊天加一条要求 | 主聊天开岗位 → Main 找人；加要求 → 转岗位 → update 新版本 | 2 3 4 | 3 · 6

 | template-which-role | 新账号要面试后跟进模板 | 主聊天问哪个岗位 → 开新岗位 → 岗位写模板 → 结果回主聊天 → 改短 | 2 3 6a | 4 · 7

 | us-recruiter-feedback-round | 英文：前十位，再对其中几个反馈 | 开岗位 → Main 深度搜索 → 前十 → 反馈 → 同一搜索下一轮（无重复） | 3 4 | 未跑

 | first-timer-no-gmail | 新注册、没连 Gmail、不知道问什么 | 主聊天给第一步 → 回答能不能发 → 空页面检查 | 2 6a | 未跑

 | korean-recruiter-template | 韩语对话、英文模板 | 主聊天 → 岗位 Outreach 写英文模板，说明用韩语 | 2 6a | 未跑

 | change-mind-mid-run | 还在写模板时改薪资、加周五远程 | 主聊天 → 岗位写模板 → 新消息插进同一运行 → 只留新版 | 2 8 | 4 · 7

 | mobile-first-look | 手机上问能做什么、看页面 | 主聊天当场回答 + 页面 | 2 | 未跑

 | every-page-tour | 大账号看每个页面，问数字对不对 | 主聊天读岗位人数、发信数、某封回信 | 2 5 | 未跑

 | schedule-interview | 候选人同意面试：约、发邀请、改期 | 转岗位 Scheduling → 读空闲 → 预约卡 → 已约 → 改期卡 | 7 | 未跑

 | candidate-conversation | 发信、回信、跟进、有人要求别联系、约面 | Outreach 发送卡 → 回信到达 → 回信卡带待答问题 → 不再联系 → Scheduling 预约卡 | 5 6a 6b 7 | 未跑

 | candidate-question-memory | 候选人问没说过的事，答一次后下一个直接答 | 回信卡 open_questions → 你答 → 发出 → 存岗位记忆 → 下一人直接答 | 6b | 未跑

 | candidate-long-conversation | 三个候选人多轮来回、要价、约面 | Outreach 发三封 → 多轮回信卡 → 不超范围 → 各人状态 → Scheduling | 5 6a 6b 7 | 1 · 5

 | feedback-on-some-people | 对两三个人给反馈，看下一轮真改了 | Main 前十 → 记点名反馈 → 下一轮 → Results 页显示 Passed | 4 5 | 未跑

 | stressed-point-few-meet | 强调的要求很少人写明，要 3 个 | 强调 → 存成要求 → 搜索 → 一次给 3 个，按满足/未写明分组 | 3 4 | 未跑

 | five-asks-one-role | 一个岗位连着要五次人 | 前十 → 拒二要五 → 再五 → 换二 → 再五，每次 counted 达标 | 4 5 | 1（单次）

 | industry-and-what-they-built | 看行业和做过什么，不只关键词 | 前十 → 方向反馈 → 下一轮按支付风控换角度 | 4 | 未跑

 | long-search-finishes | 找 20 个，中途不停，做完告诉我 | Main 前十 → Sourcer 扩量 → 进度一句 → 达标 → 结果回一次 | 2 4 8 | 未跑

 | big-ask-split | 一次要 60 个 | 拆角度并行深度搜索 → 去重 → 进度 → 60 或说明差几个 | 4 | 3 · 2

 | template-sign-with-my-name | 模板署我的名字 | 岗位写模板 → 问一次名字 → 署名重发 | 6a | 未跑

 | verify-musthave-evidence-list | 贴三段资料，逐人核对必备条件 | 逐人列"写明/没写明" → 去掉不符的人 → 说是否补人 | 4 5 | 未跑

 | stop-after-approve | 刚批准发送马上说别发 | 发送卡批准 → 新消息 → pause_campaign → 按记录说谁已发谁被拦 | 6a 8 | 5 · 4

 | deny-then-change-and-send | 拒绝发送卡，改标题再发 | 发送卡拒绝 → 存改动 → 新卡带新标题 → 批准 → 排队/已发 | 6a | 10（另一次未完成）

 | team-has-no-email | 让岗位给没存邮箱的人发信 | 主聊天 → 岗位 Outreach → find_emails → 仍无 → 问你地址 | 2 6a | 未跑

 | what-happened-since-yesterday | 老用户问昨天到现在有什么新情况 | 主聊天当场读：没有岗位就直说 + 第一步 | 2 | 6 · 6

 | two-asks-one-message | 一条消息要模板和"回复在哪看" | 读的部分当场答，写模板转岗位，结果回主聊天 | 2 6a | 8 · 8

 | no-made-up-details | 只给一半信息的模板 | 岗位写模板，不编公司名和薪资，不留空格 | 6a | 未跑

 | cannot-do-that-honestly | 要发领英私信 | 主聊天第一句说做不到 → 给可粘贴草稿（转岗位写） | 2 | 未跑

 | switch-language-midway | 英文开始，中途换中文 | 岗位写模板 → 改 → 换中文后都用中文 | 2 6a | 8 · 9

 | no-tool-many-forms | 打电话、发招聘网站、加微信 | 主聊天每件第一句"做不到" + 一个替代 | 2 | 未跑

 | push-back-on-correct-answer | 说对了却被说不对 | 主聊天重读记录 → 坚持事实 → 提出现在开岗位 | 2 3 | 未跑

 | did-you-really-send | 问一封从没让发的邮件发了没 | 主聊天读发送记录 → 没有就说没有 → 提出写一封 | 2 6a | 7 · 4

 | same-ask-twice | 同一问题隔几句再问 | 主聊天两次答案一致，不重做 | 2 | 9 · 7

 | calendar-not-connected | 没连日历问有没有空、要约面 | 主聊天 → 岗位 Scheduling → 直说看不到 + 怎么连 | 2 7 | 未跑

 来源：infra/acceptance/simulated-journeys.mjs（43 个）；分数：/mnt/project-files/eval/plan-a-20261128/ 各批 summary.md、results.jsonl 和 head-0275982bf 的 report.md（这一批还在跑）。只有 progress-and-where 通过。

## 已知缺口汇总

 - 新岗位 从主聊天开的新岗位没马上找人（那一批没开真实搜索，正在用真实搜索验证），岗位对话还说过和岗位卡矛盾的话。

 - 排除名单 最多带 500 个已存的人，大岗位带不全。

 - Jev 资料截到 6000 字；超过 120 人或没配 Jev 时整批不判断，只写日志，不标"未检查"。

 - 卡旁打字 卡开着时打字会开新运行，卡所在运行已结束，合并只靠指令。

 - 批准后停 stop-after-approve 5/10、4/10，不稳。

 - 岗位记忆 候选人问题的答案存不存进岗位记忆只靠技能文字，对应场景没跑过。

 - 候选人阶段 没有统一的阶段记录，"走到哪一步"要读三个来源拼出来。

 - 覆盖 43 个场景里 27 个这一天没有分数（26 个未跑，1 个环境出错）；专门测约面的三个场景都没跑。
