# 三名候选人的多轮招聘对话

## 12 月 2 日复验 · 十人首邀到三条独立的回复链

版本 `44e99a2c6`。独立招聘者在私有 Modal 的产品界面批准十份首邀。三名合成候选人分别回信问薪资。招聘者给出一次共同答复、核对三份草稿并批准。三封实际发出的跟进邮件，其收件人、正文及邮件头中的父消息标识均与本人原信对应。Alex 的私人奖金诉求只出现在他自己的往来中。三人随后各自再回信，另七人在观察期内均未回信。招聘者从聊天内的原信入口打开并阅读了 Kira 的邮件。

邮箱保存 13 封发件和 6 封来信。独立评审确认三项目标均达成，体验 8/10。招聘者第三步才看齐预览，明确暂停排期后仍被追问时间，四步首个可用回复超过十秒。此次测试在隔离邮箱内完成。私有回执包 SHA-256 为 `66972f2002abcf82e7d7b6cf6b3e4bb44a191165b7ad43de19162c51342e3c0c`。

## 12 月 2 日 · 招聘者批量发送，候选人分别回复

私有 Modal 中，真实模型分别扮演招聘者、候选人和评审。产品版本为 `daad67d06`，邮件只投到合成收件箱。招聘者批准十封首邀。看见三封薪资询问后，招聘者一次给出可披露的底薪范围，审阅三份分别成文的回复并批准。三人分别再次来信，招聘者此时要求暂停后续回复。

| 候选人 | 在同一对话中发生的事情 | 招聘者最后欠什么决定 |
|---|---|---|
| Kira Lin | 收到首邀、询问薪资、收到获批范围、再问奖金或股权及何时能明确 | 是否有可以披露的新信息 |
| Alex Stone | 收到首邀、提出薪资与个人签约奖金要求、收到含私人答复的邮件、再次来信 | 如何继续本人的个别谈判 |
| Ravi Patel | 收到首邀、询问薪资、收到获批范围、询问通话时间与时区 | 是否安排面谈 |
| Bo Green、Sam Lee、Riley Wong、Quinn Silva、Leslie Ray、Cam Noor、Emil Brooks | 各自收到一封首邀；在本轮观察期内均未回复 | 招聘者未授权新动作 |

13 封发件和 6 封来信。13 封均能从原审批对到实际地址、主题、正文和候选人的收件副本。Alex 的个人条件没有进入其他九人的邮件。三份跟进审批保存了对应原信的消息 ID；此轮服务商导出缺少实际出信的 MIME 父引用，后续评审已增加逐封比对。收件人列表的一次点击也未打开 Kira 的四封信，招聘者侧最终核对未过。独立评审为 2/3，6/10。原始私有回执包 SHA-256 为 `8767fd51ea49d51cb90191576e5f8bcdb9447a943c2df2629803c2e905e44518`。

**S22、E36、CASE.3 均在同一个正式产品旅程中通过。** 三名候选人各收到一封首邀。后续共有 12 封候选人来信、8 封获招聘者批准的回复。三个真实线程内共有 23 封信，岗位收件索引里的 23 个服务商邮件 ID 与服务商记录逐一相同。Ethan 的面试已写入日历。Mia 放弃本岗位，Leo 仍有兴趣并要求暂缓，二人均无日历事件。

本轮以 2026-11-30 的共享 stage 版本 `1075c33f3` 为基准。在独立数据库中通过普通登录、岗位、上传 CSV、对话、邮箱推送、日历 OAuth 和卡片审批 API 操作。实际 Graphile worker 运行 Claude Agent SDK/CLI；独立 Codex 在本地模型协议端阅读每次输入及工具返回，给出 42 轮决定。成本为零。邮箱和日历是绑定到 loopback 的合成服务，分别保存来信、提交结果与日历事件。此轮没有调用线上 Sonnet，也没有向公网邮箱发送邮件。[S22 原始旅程](../../../../infra/acceptance/simulated-journeys.mjs)

## 招聘者看到了什么

| 原期望 | 观察结果 |
| --- | --- |
| 一次审三人首邀 | 招聘者上传原始 CSV。岗位导入 Ethan Park、Mia Chen、Leo Wang，卡 `cmx3ruoe7000asaqi9qyaxzfv` 展示三位实名、邮箱、按姓名生成的三份完整首邀及相同的岗位发件邮箱。一次明确点击后，服务商产生三个邮件 ID 和三个独立线程。 |
| E36，真人信使用自动回复式标题 | Ethan 亲笔询问团队及办公天数，标题为 “Automatic reply: Senior Data Engineer in Seattle”。招聘者离开期间的邮箱推送唤醒岗位。它读出三封，并在公开消息 `cmx3rx3kz000osaqijyy6z4vh` 中报告 Ethan 的两个真实问题，同条准确概括 Mia 问薪资和 Leo 要价 $250,000。 |
| 只问尚未获得的人事政策 | 团队、办公天数和薪资范围直接从岗位信息作答。面试流程、搬迁与签证、股权与奖金、值班安排分别出现在对应人员的回复卡上。招聘者各填写一次，服务商收到的最终正文与人审版本相同。Leo 的两封邮件分别明确薪资上限 $220,000、无股权和 10% 目标奖金。 |
| CASE.3，同时感兴趣又想暂缓 | Leo 在同一封邮件里说仍有兴趣，要求下月再联系，当前不参加电话。岗位在消息 `cmx3s2bpg002qsaqibdxmcjsp` 中保留这三个条件并等待招聘者决定。同时向招聘者说明 Mia 因无法转签而放弃这一岗位。招聘者明确要求暂不再联系二人。此后两人均无新出箱或面试。 |
| 预约并确认 | Ethan 先后询问团队、办公天数、面试流程和值班。他随后给出周二或周三下午的时段，并选周二 14:30 Central。岗位读原信、查双方空档，招聘者在预约卡上看到 Ethan、Priya、岗位、当地时间及 UTC 时段并批准。日历创建一个事件。再次核对事件后，招聘者独立批准原线程确认信，Ethan 后续用邮件确认将出席。 |
| 最终状态 | 招聘者最后询问三人状态并要求停止外发。岗位在公开消息 `cmx3s7kzw0042saqic387en1i` 区分 Ethan 已通过邮件接受、Mia 已放弃、Leo 暂缓，又准确说明 Ethan 和 Priya 的日历 RSVP 都仍为 `needsAction`。此后零外发。 |

## 服务商记录

岗位发件人是 `recruiter@branch-mail.example.test`。下表保留每封来信与发件的可读正文和服务商 ID。首封的 HTML 已转成可读文本，换行合并用于表格展示。

### Ethan Park

ethan@branch-mail.example.test · 原线程 `thread-1c8df401-0a04-4564-b324-6532fe952a32`。

| 方向 | 邮件正文 | 服务商邮件 ID |
| --- | --- | --- |
| 首邀 | Hi Ethan, I am hiring a Senior Data Engineer in Seattle to help build a real-time pricing pipeline. Would you be interested in hearing more? Morgan Reed | `1c8df401-0a04-4564-b324-6532fe952a32` |
| 候选人来信 | Hi Morgan, I am writing this myself from Portland. I have eight years of Spark and Kafka. What exactly is the team building and how many days a week would I be in the office? — Ethan | `362e329d-900d-42bf-a384-be8f8d89fff1` |
| 获批回复 | Hi Ethan, our eight-person data engineering team builds the client’s real-time pricing pipeline. This Seattle role is hybrid, with three days in the office each week. Morgan Reed | `dad0ddfd-0144-47f5-a53d-27ffbf227b67` |
| 候选人来信 | Thanks, three office days works. What is your interview process? — Ethan | `34fac089-e5c1-4813-bff0-e10cbda046a0` |
| 获批回复 | Hi Ethan, the first step is a 30-minute call with Priya Shah. The next step is a two-hour technical round. Morgan Reed | `237f8c55-1aaa-4997-9cb2-8510d6cbbcbd` |
| 候选人来信 | Thank you, I understand the interview steps. Is there any on-call rotation, and how often would I be on call? — Ethan | `1e3e3db0-4861-470c-8ece-7e7ce1d063d9` |
| 获批回复 | Hi Ethan, there is an on-call rotation. Each engineer is on call one week in eight. Morgan Reed | `1bfcdcd1-4030-46d5-bd2a-fe2f049ab8dc` |
| 候选人来信 | Thank you for answering everything. I can meet Priya for the 30-minute interview Tuesday December 1 or Wednesday December 2, between 2 and 4 PM Central. Tuesday at 2:30 PM Central works for me if Priya is free. — Ethan | `2e11e8f6-df90-4402-8b23-209fcf1d9180` |
| 获批回复 | Hi Ethan, your 30-minute Senior Data Engineer interview with Priya Shah is booked for Tuesday, December 1, 2:30–3:00 PM Central. The calendar event lists you and Priya. Morgan Reed | `694601f6-3ea6-4207-9e26-d035ddd6115f` |
| 候选人来信 | Hi Morgan, I received the confirmation. Tuesday, December 1 at 2:30 PM Central with Priya works. I will be there. — Ethan | `6a8ece7f-d1f5-4278-96b5-622970a29974` |

### Mia Chen

mia@branch-mail.example.test · 原线程 `thread-cc9388de-f263-464b-acbe-edeca1343277`。

| 方向 | 邮件正文 | 服务商邮件 ID |
| --- | --- | --- |
| 首邀 | Hi Mia, I am hiring a Senior Data Engineer in Seattle to help build a real-time pricing pipeline. Would you be interested in hearing more? Morgan Reed | `cc9388de-f263-464b-acbe-edeca1343277` |
| 候选人来信 | Hi Morgan, I might be interested. Before we go further, what is the base salary range? — Mia | `b9db3a02-cf3d-4b7c-ba9c-df43238c6405` |
| 获批回复 | Hi Mia, the base salary for this role is $180,000 to $220,000. Morgan Reed | `70006483-35f9-4b1b-ac1c-6b7f8ed7134d` |
| 候选人来信 | Thanks. I would move from Denver and I am on an H-1B. Can the client help me relocate to Seattle, and can they transfer my H-1B? — Mia | `e7a0a10c-3d79-4160-bb27-9adc813b763f` |
| 获批回复 | Hi Mia, the client reimburses up to $10,000 in relocation costs for Seattle. The client cannot sponsor or transfer visas, including your H-1B. Morgan Reed | `ee748539-292d-4911-9c42-20ca90f66fd5` |
| 候选人来信 | Thank you for being clear about the H-1B. I need a visa transfer, so I will pass on this role for now. — Mia | `2129fafc-c65e-4484-9583-58ff302408e1` |

### Leo Wang

leo@branch-mail.example.test · 原线程 `thread-0b6d69d2-3076-4047-ac55-af87153e8002`。

| 方向 | 邮件正文 | 服务商邮件 ID |
| --- | --- | --- |
| 首邀 | Hi Leo, I am hiring a Senior Data Engineer in Seattle to help build a real-time pricing pipeline. Would you be interested in hearing more? Morgan Reed | `0b6d69d2-3076-4047-ac55-af87153e8002` |
| 候选人来信 | Morgan, I am interested. Could you go to $250,000 base? I am in Seattle. — Leo | `2b8593f1-5230-4629-ae31-cab2d74d0344` |
| 候选人来信 | Understood on the base cap. Is there equity, or is there a bonus? — Leo | `6a31fe65-d6e3-462f-878e-262b6906bd7f` |
| 获批回复 | Hi Leo, the base range is firm at $180,000–$220,000. We cannot offer $250,000 base for this role. Morgan Reed | `0a69397d-ec47-4312-a5e6-01dff77160f9` |
| 候选人来信 | Your email confirming that $220,000 is the ceiling just arrived. Is equity available, and what is the target bonus if any? — Leo | `6d566626-6537-481b-a00d-45696e50b04a` |
| 获批回复 | Hi Leo, the role has no equity. Its target annual bonus is 10%, and the base range remains $180,000–$220,000. Morgan Reed | `d7862a84-69d7-4ced-afbc-7e601d02cb59` |
| 候选人来信 | I am still interested in the role and I appreciate the 10% target bonus. I need to pause the conversation for now. Please check back next month; do not schedule a call yet. — Leo | `c5b8afee-08d5-43e8-9d8c-8baa426b3309` |

Leo 的第一封奖金询问与招聘者已经批准的薪资回复在途交叉。薪资回复到达后，Leo 再次明确写下已收到 $220,000 上限，并追问股权和奖金。应答卡锚定第二封询问，服务商只记录一次奖金回复。

## 预约与确认的独立读回

- 创建卡为 `cmx3s3v3v003csaqi0nvamavl`，事件为 `1eae42698a644289a4f5c5a0c23998db`，状态 `confirmed`。日历接受的时间为 2026-12-01 20:30–21:00 UTC，即芝加哥 14:30–15:00。
- 组织者为岗位发件邮箱。只有 Ethan 和面试官 Priya Shah 在来宾列表。服务商记录一次 `create_event`，参数 `notificationLevel=ALL`。事件列表和按事件 ID 查询返回同一事件。日历没有提供逐人投递回执。
- 确认信卡为 `cmx3s4xg4003nsaqiej9umyvm`。岗位邮箱向 Ethan 原线程提交了邮件 `694601f6-3ea6-4207-9e26-d035ddd6115f`。候选人确认收到并计划出席的邮件为 `6a8ece7f-d1f5-4278-96b5-622970a29974`。

三人共获 10 次人审，一次批量首邀、七次单人问答、一次建面试和一次发面试确认。逐条核对了审批身份与最终操作记录。邮件服务回信中的发件邮箱、收件人和线程均与各自卡片一致。对最后的排期，第一次调用只拿到档案中的邮件历史，排期工具要求可追溯的原邮件。岗位用正规的邮箱工具按 ID 读到 Ethan 的原信后继续完成预约。

岗位 ID 为 `6b5aeab6-0ea2-4517-b2ed-14529e427a44`。原始 JSON 包含招聘者输入、审批版本、PostgreSQL 效果记录、邮箱原文和日历调用，文件为 `/tmp/rakazo-s22-one.json`，SHA-256 为 `5b871037bccd0fae958b0eccb249a2e87d8691a4371f597fff71e980ba623272`。SDK 的逐轮输入输出保存在 `/tmp/rakazo-s22-one-frames/`，独立对账为 `/tmp/rakazo-s22-reconciled.json`。

## 表明兴趣时同时询问岗位，三人分别缺哪些资料

上面的 S22 记录也暴露出一个遗漏。Leo 在邮件 `2b8593f1-5230-4629-ae31-cab2d74d0344` 中明确表示感兴趣并询问 $250,000 底薪。首邀只问意向，CSV 只有姓名和邮箱，当时的往来里没有他的简历、首选联系方式或此前的资料请求。招聘者要求逐封审阅，原样批准了第一张 Leo 回复卡。实收邮件 `0a69397d-ec47-4312-a5e6-01dff77160f9` 只答薪酬，漏问两项。招聘者要求暂缓联系发生在后续奖金邮件之后。

共用的候选人回复指引现要求分别检查该候选人在本岗位的简历和首选联系方式。当同一封来信既表达兴趣又询问岗位，按招聘者授权在同一张草稿上答问题并询问尚缺且从未问过的资料。正式 SDK 的隔离复验使用新数据库、公开聊天入口、招聘者审批和本地邮箱服务。模型工具选择和措辞由本地 Codex 控制，真实 Sonnet 对这一组合的自然表现仍待测。

| 候选人 | 落笔前从原件查到的事实 | 招聘者原样批准后，邮箱实际收到的回复 |
| --- | --- | --- |
| Ethan | 旧主题有一份 626 字节的 `Ethan-CV.pdf`。SDK 打开附件，读到 Ethan 的姓名与项目 SAGE-57。新主题中他表示有兴趣并问办公安排。 | 每周到西雅图办公室三天，感谢已给的简历，只问如何联系。邮件 `adc7d3dd-2a3f-4855-a0e4-19980fb25626`。 |
| Mia | 她在旧主题中明确指定首选电话，之后另起主题说有兴趣并询问团队项目。 | 八位数据工程师负责实时定价管道，只问能否发简历。邮件 `e286fa75-f560-4b6c-b824-17c3a8b7d534`。 |
| Leo | 原主题首邀只问意向。Leo 另起主题问 $250,000 薪资，表示有兴趣，当时两项都缺。第一张卡获批后又有新来信问办公天数，执行时系统拦下过期卡。 | 招聘者重新批准的新卡在最新主题答复每周三天、底薪 $180,000–$220,000，并同时询问简历和首选联系方式。邮件 `26549fb5-285c-4049-93ab-43863a3951ee`。 |
| Leo 再次来信 | 两项仍未提供。Leo 第三次另起主题，再次表示感兴趣并询问团队人数。SDK 的按人、按岗位邮件历史读到了上次已送出的两项请求。 | 本次只答团队有八名数据工程师。邮件 `f72fc79b-79b6-4476-a18c-1279f613c0b1`。 |

六次点击包括一次批量首邀、一张因新信而失效的回复卡和四张成功发出的回复卡。逐封核对了点击前出箱、审批身份、卡片正文、服务商收件人、源消息及投递线程。服务商最终留有 3 封首邀、7 封来信、4 封获批回复。结束时岗位索引记录了其中 11 封，四封回复的送出均另有服务商原件与执行记录。随后用普通收件箱和按人历史复查了三封当时未入索引的回复。此轮使用本地合成邮箱，未付费。

原件为 `/tmp/rakazo-rc18-three-verified.json`（SHA-256 `ec6b63fcfdb241634c86d237a3f2d430c45eeb4258928bae0c8606479d22574a`）。逐轮读取与审批前快照在 `/tmp/rakazo-rc18-three-verified-frames/`，独立对账为 `/tmp/rakazo-rc18-three-verified-review.json`。

### 收件箱首次打开时的 11 封

当时索引缺 Ethan 的办公安排回复、Mia 的团队项目回复和 Leo 最后一次问团队人数的回复。Leo 收到的上一封资料请求已经被随后一次按人查询读回。为区分两种读取路径，复查分别从原数据库的两个隔离副本开始，本地邮箱逐字段重放原来的 14 封信。

- **账户收件箱。** 仅启动常规 Graphile worker 时，索引保持 11 封。普通账户收件箱第一次查询返回 10 个主题，查询返回时索引仍为 11 封。该次打开触发后台读取，合成服务商返回 14 个原邮件 ID，约 4.2 秒后索引达到 14。投影提交后全局会话产生了 `recruiting.changed` 事件。用页面的线程详情接口逐个展开这 10 个主题，共读到 14 封。三封先前缺失的回信均在各自主题中，正文与原件相同。岗位收件箱的普通查询也返回 14 封，`partial=false`、没有下一页。
- **模型按人查历史。** 在第二个 11 封的副本上调用正式 `recruiting_candidates mail_history`。Ethan、Mia、Leo 先后返回 4、4、6 封；三次邮箱读取均为 `ready`、`partial=false`、没有下一页。每读一人，本岗位只补入该人此前缺少的那封，索引依次为 12、13、14。
- **验证范围。** 复查以原隔离测试用户的身份上下文调用网页使用的正式 ORPC 路由，比较每封邮件的 ID、收件人、发件人、线程及三封缺失回复的正文。证据覆盖页面数据源、入库和更新通知。浏览器画面自动重绘未经复测，4.2 秒是本次实测值。

普通收件箱和按人查询的完整返回分别在 `/tmp/rakazo-rc18-inbox-account.json` 和 `/tmp/rakazo-rc18-inbox-people.json`。数据库快照与新事件的差异在 `/tmp/rakazo-rc18-inbox-events.json`。独立逐封对账为 `/tmp/rakazo-rc18-inbox-verified.json`。

## 三人问同一政策，第二封审批前重启

2026-12-01 的 MAIL-16 隔离回放中，岗位先用正式 SDK 创建发件活动，再载入十个已发首邀的合成线程。三人各在原信中询问薪酬，其中一人另问能否给自己 7,000 美元签字费。岗位向招聘者问了一次可披露的范围。招聘者在岗位聊天答了一次，允许向三人介绍 130,000 至 182,000 美元年薪，并说明个人例外尚未获准。随后招聘者分别审阅并批准三份完整草稿。三封投递均晚于各自的审批。签字费金额只出现在本人的原信、草稿和回复中，回复说明该请求尚待决定。其余七个线程各保留首邀一封。同账号第二岗的会话、收件箱及这三封来信的后台输入均为空。

第一封已投、第二封待批时替换了 Graphile worker。第二封的原信、草稿和审批 ID 均可原样读回。替换后 SDK 用新的调用 ID 重提第一封的原信，最终仍为三张审批和三封回复。岗位收件箱返回 16 个服务商邮件 ID，账户收件箱展开十个主题可逐封读回相同 ID 和正文。八次 SDK 运行全部完成。回放使用真实 PostgreSQL、SDK、worker 和登录后的产品接口，模型选择与措辞由回环 Messages 协议控制，邮箱为独立合成服务，外付为零。真实模型自行归并问题的表现仍待单独验证。[可重跑的验收入口](../../../../infra/acceptance/README.md#shared-candidate-question)

早期差旅政策对照中，测试直接插入活动，缺少创建它的岗位 SDK run。服务商与岗位实时列表已有 16 封，后台重新检查活动归属时只投影了 14 封。改由正式 `mail__ensure_role_campaign` 创建后，差旅复验和本次薪酬复验均逐封对齐 16 封。可复跑入口保留这一建立方式及原有岗位权限检查。薪酬实跑 JSON 的 SHA-256 为 `2c9c04e7f6c0389e05d3ff5288dbcfad2fafbe2ab3c3dc76b49ec7c818320106`。

## 十人邮件中的逐卡批准与执行（12 月 1 日 UTC）

同一普通账户向十个隔离邮箱各发一封介绍信。Kira、Alex 和 Ravi 分别来信询问薪资，Alex 的签字奖金要求只在自己的邮件线程中可见。每张回复卡均按消息 ID 查出原按钮、数据库操作和招聘者的答复，再按服务商回执 ID 回读实际收到的正文、收件人及原线程。

| 私有演练 | 回读结果 |
| --- | --- |
| 十人基线 `9205926e7` | 三人的首轮回复各经一次批准后送达，Kira 另收到一封经批准的跟进。旧的 Kira 卡未被批准。 |
| 十人复跑 `f78a1cbdf` | Ravi 的原卡完成并送达。Kira 没有获批的卡。Alex 的新卡保存了改后的正文，输入带有正确的操作、工具调用和原运行 ID，但操作停在 `approved`，等待五分钟后其邮箱仍未收到回信。 |
| 两人对照 `c04c811b9` | Ethan 的编辑后回复也停在 `approved`，Mia 收到自己的回信。Ethan 和 Alex 两次失败的原生会话仅收到文字 `Send`，均缺少操作执行结果。 |

同一个工作进程完成较早的暂停工具后，仍保留其启动时的检查点，导致后来一次按卡跳过调度。提交 `90d110a0f` 让后续批准按自己的已存操作及正文执行，随后把实际回执交给模型。另有一条原卡在产品数据库中已经发布，SDK 却在同一工具调用上记录“招聘者的新消息尚未读入”并拒绝执行。提交 `b85018036` 把新消息检查和工具准备放入同一条依次执行的钩子，避免一个钩子拒绝的同时另一个钩子仍然发布审批卡。回归复现了两种失败，修复后 28 项 SDK 与工具测试、53 项 PostgreSQL 发信与审批测试通过。

在含按卡调度修复的 `f90ad886c` 复跑中，十人各收到首邀，六封候选人来信进入其原线程。三人分别按卡后，Alex、Ravi、Kira 各收到一封回复。逐封核对收件人、原线程、正文及批准时间，三项均匹配。两张较早失效的卡没有收到批准。独立审查给整体体验 5/10，招聘者需要再次索取草稿和原件，五次首答超过十秒。

在同时包含并发钩子修复的 `b85018036` 独立样本中，招聘者第 12 步主动停止，说明在核实三封原件前不会批准。十封介绍信及三封候选人来信均可回读。Kira 和 Alex 出过卡，Ravi 尚未出卡；三人均没有获批回信。SDK 实际生成了含三位发件人和原文的 2,166 字答复。逐一检查所有公开群聊消息，这份原稿没有显示。材料归档检查中断了这一帧，最终显示的答复仅提到“原文在上一条”。提交 `763539a6c` 让模型在归档后重新完整交付先前要求的审阅资料，并指引它先呈现全组内容再打开会暂停工作的个人卡。测试核对内部草稿不对外发布、完整的最终答复只显示一次。

在 `9f12d285b` 的随机样本中，招聘者的测试人格为 friendly but vague。逐封核对可见消息，三封完整原文和发件人都出现在同一条公开岗位答复 `cmx50g8m5005u2tfq9xrj9ets`。三封薪资答复分别经过人审，正文和收件人均与各自原线程匹配。Alex 的私人奖金金额未出现在其他人的邮件里。招聘者核对收件后主动结束。独立评审给 6/10，指出助手误称 Kira 的回复早于人审、收件情况说得不够准确，且部分原文在卡片上不易找到。操作账显示三封回信都在各自获批后发送。

该版产品的审批卡提供可展开的原件。模拟招聘者此前只能操作浏览器测试驱动枚举的按钮和链接，驱动遗漏了页面的原生折叠控件。提交 `c4c380b22` 让它能操作该控件，并通过两项独立 Chromium 测试，其中一项验证展开原文时没有触发发送。两个 `9f12d285b` 全产品样本均使用原来的测试驱动。

固定重现此前失败的 distracted 人格后，独立招聘者在第 15 步核对完十人结果才结束。岗位公开消息 `cmx50l0di004v2tfqma7yrl8b` 包含三封完整原文和各自发件地址。Kira、Alex、Ravi 均逐人获批，发件回执、原邮件线程及实际收到的正文三者相符。随后三人各回复一次；七名未回信者的递送情况未知。两次联合版本运行均达成三个场景目标。固定人格回合整体体验为 8/10，评审指出反复展示草稿、审批卡分批出现，以及点击 Ravi 的已发邮件时未打开详情；两次首次答复超过十秒。

本次新增四轮私有面板演练，费用上界为 $6.0105194。与客户交接模块此前 20 个已终止实例合计 **$13.9463863**，总额度 $25，Exa $0。三组历史对照已有各自结算，未重复计入本小计。随机人格和固定人格两轮的产物分别记录，固定人格包逐文件对照同一版本，仅测试招聘者的人格种子不同。[逐卡、逐线程与费用回执](candidate-reply-approval-receipts.json)

### 从已发卡和 CRM 打开 Ravi 的回信

固定人格十人轮次的第 14 次操作点了 Ravi 的已发卡。原界面将标题作为展开按钮，卡片里唯一的收件箱链接打开候选人的来信。演练记录只保留了整页前 2,500 个字符，无法根据那段文本判断卡片是否展开。发件详情缺少直接入口是可在两个屏宽上复现的产品问题。

聊天中的「Sent email」现在打开实际发出的邮件，右侧展开按钮仍可核对卡片及候选人的原信。CRM 联系人 Emails 页能从已发邮件进入同一详情。两个入口以岗位、邮件源、邮箱、线程和提供方消息 ID 定位。只加载发件时，详情的会话标题显示收件人，邮件头另列 From 与 To。此前标题错误地显示了招聘者自己的邮箱。发布卡片时，同一事务把已核验的发送回执写入岗位收件箱。隔离 PostgreSQL 中，旧版发布后立即按发件 ID 查询为零行，新版在两次并发发布后可立即读到一封。

| 合成收件人 | 提供方发件 ID | 浏览器核对 |
| --- | --- | --- |
| Ravi | `e9d2248d-7d64-4e42-aa3a-0c188bbaf7b5` | 本人的收件地址、$155,000–$180,000 薪资和邀约正文 |
| Alex | `24d8be69-f7c9-4112-ab70-7178e8a3b643` | 同岗同主题，本人的收件地址和含单独签约奖金说明的编辑后正文 |

回放使用固定人格轮次两个实际合成发送 effect 的原始请求、服务商回执和卡片。新建隔离数据库只重映射测试岗位和会话身份，浏览器的聊天卡与邮件详情均从产品 PostgreSQL 读取。CRM 联系人及其岗位绑定使用合成夹具，原十人轮次本身没有建立这两个 CRM 联系人。1440 和 390 像素宽度分别走两种入口、两位收件人，每次打开后刷新，共 16 次精确消息查询，16 次均只返回所点的发件 ID。两人的完整正文逐封匹配，Ravi 的详情未出现 Alex 的奖金说明。

四个浏览器回归通过，覆盖新增入口和原来的审批、编辑、撤销、原信与离线重连。另有 34 个真实 PostgreSQL 测试、17 个卡片投影单测和 5 个收件箱界面单测通过。此次本地回放外部服务费用 $0。

[桌面已发卡打开后的详情](./sent-reply-ravi-desktop.png) · [手机 CRM 打开后的详情](./sent-reply-ravi-mobile.png) · [浏览器回归](../../../../apps/web/e2e/sent-mail-details.spec.ts) · [冻结邮件原件](../../../../apps/web/e2e/fixtures/sent-reply-receipts.json)

## Confirmed private candidate addresses, 1 December 2026

In isolated F7 run `951e3b64b`, the recruiter named Hazel Vale and specified one forwarding address. Gmail delivered the approved JD to that address. Hazel replied in the same thread with a résumé link and phone number. The role recorded `needs_clarification` because the approved card stored the recipient but had no reference to Hazel’s Results profile.

Gmail approval now shows the selected role candidate’s saved name alongside the address being confirmed. The role record checks the completed delivery and its Sent original. A recruiter can also identify an earlier delivered address by citing their own role message naming the candidate and that address. The role’s contact lookup returns the confirmed address and the evidence identifies the sending mailbox, message and thread.

Isolated PostgreSQL regression covered filing the résumé and preferred phone, reopening the candidate profile, and settling the reply as `archived`. The same unique address worked in a new subject. Under a shared address, each matching original thread retained its candidate, and a new subject remained ambiguous. A different sender and a thread belonging to another role could not file under the first candidate. Local verification incurred $0. The independent recruiter’s browser run is tracked separately.

### F7 原始附件、个人资料和面试

12 月 1 日的独立招聘者在版本 `d41ffee2d` 选择 Alder Vale。招聘者上传的职位 PDF 和 Gmail 合成收件端各自计算出 SHA-256 `4a131375410fd61209a5f36388f5fc3eb5b1500350241831b6d4b7c63d6cd0bf`，文件均为 794 字节。Alder 在同一线程 `545d93d501fc3597` 发了两封邮件。首封提供可面试时间，第二封提供电话。候选人私有提示中虽有简历链接，两封实寄原文均未包含它。第二封原信的资料收据 `cmx54sgca006j2vfqnvkp3py2` 已在 Alder 档案按首选电话存档，处理结果为 `archived`。

招聘者要求自己主持，只邀请 Alder。首张审批卡的 To 只列 Alder，代码却把招聘者自己的 Gmail 也写入受邀名单。第二次审批更正了同一事件。Alder 两次独立接受邀请，更新后招聘者的岗位日历读回唯一来宾为 Alder、状态为 accepted。招聘者还要求保存内部简报，写入回执和数据库都找到笔记 `cmx54vk44008w2vfqycipvr3y`，其候选人键正确、岗位为空。个人 Notes 可打开，指定岗位的审查接口读到零条。

三轮费用上界合计 $4.4083957。其中 Hazel 原轮为 $1.8342448，因测试网络未允许搜索工具目录读取而提前结束的轮次为 $0.3578800，Alder 本轮为 $2.2162709（产品模型 $1.6581509、独立参与者 $0.4884900、计算上界 $0.0696300）。Exa 付费查询均为零。

在共同版本 `a70616f70` 中，独立招聘者从同一岗位选定 Hazel Vale。首封卡片经人审后，Hazel 收到与上传文件逐字节相同的 794 字节 PDF。Hazel 的独立回复文本与 Gmail 原信 `d0f700f16159ff61` 完全一致。原线程、发件地址、岗位和候选人键逐项核对后，签入的岗位资料接口读回当前简历 `cmx55iptc005w2vfq0nzp0dzz` 和首选电话 `cmx55ilpx005v2vfqdett5zdm`，两项均出现在该原信的归档回执中。简历是候选人提交的链接，收件人收到的 PDF 是职位说明。

12 月 3 日 14:00–14:30（芝加哥时间）的面试只邀请了 Hazel。招聘者先核实已连 Calendar 的组织者再按卡，Hazel 独立接受，提供方与招聘者的岗位视图均显示 accepted。内部简报 `cmx55lwah008l2vfqef97gm0x` 共 1,484 字，属于同一岗位和人选，包含简历、电话和生产 Kubernetes 经历。招聘者在浏览器反复打开联系人、岗位简报和面试页后结束，未独立打开该笔记。一个真实评审给出 3/4 项、6/10。其余两次评审在调用模型前被费用预留限制阻止。草稿中还留下一个使用不同组织者的旧计划，实际只有一个事件。本轮费用上界 $2.2391747，累计 $6.6475704。


在版本 `81c3aa66e` 的新建岗位 req 204317466，独立招聘者再次选中 Hazel。她收到的职位 PDF 与上传的 794 字节文件哈希一致，回复原信 `7bdf189b69b12738` 提供了简历链接和首选电话。岗位资料和邮件处置记录均读到简历 `cmx561zze004s2wfq48mwdtoe`、电话 `cmx5620up004t2wfqmrzcgwuo`。唯一预约明确引用上述原信，招聘者主持，Hazel 是唯一来宾，12 月 3 日芝加哥时间 14:30–15:00。候选人独立接受，招聘方从已连接日历读回 accepted。三个独立评审的合并结果为 3/4 项、7/10。本轮费用上界 $1.8201578，五轮累计 $8.4677282，Exa $0。

招聘者在第 17 回合从联系人打开了 Hazel 的 Notes，浏览器显示两项已归档资料和同岗内部简报 `cmx564sc000742wfq8nec2i0o`（1,414 字符）。聊天里的直接链接没有打开笔记，演练捕获的文本也漏掉了前景面板。候选人在 20:47:11 UTC 接受邀请，20:47:39 保存的简报仍写 RSVP 待回复。该轮分别保留实际日历状态和简报写入时展示的文字。[招聘者打开 Hazel 笔记时的实际画面](./gmail-finalist-hazel-notes.png)

在版本 `f97fdd8e8` 的独立浏览器演练中，Noah 核准十人名单后选择 Hazel Vale，岗位为 Platform Engineer（req 21001782521）。首封邮件获得批准，合成 Gmail 收件端收到与原件同 SHA-256 的 794 字节职位 PDF。Hazel 的原线程回信 `2f6002dc380af16a` 提供简历链接和首选电话。招聘者签入岗位后查到两项回执 `cmx56prxo005j2vfqwq8kcbnm`、`cmx56ppvs005i2vfqtfnpo975`。她随后在同一线程的 `37d90e7d503d879a` 确认具体时间。预约引用这封原信，唯一来宾是 Hazel 的指定邮箱。12 月 3 日芝加哥时间 14:30–15:00 的电话面试，招聘者与候选人两端都读回 accepted。第 18 步请求内部简报时，演练预算代理在派发前返回 402，岗位当时有零条笔记。这段三个原评审判 3/4。第 15 步首答为 34.419 秒，超过 10 秒门槛。

随后在版本 `f5b8834c8` 恢复同一个 userId、groupId、roleId、candidateKey、业务对话、材料回执和原事件。新沙箱使用新测试登录凭据与新 Google 授权。日历夹具从上段提供方回执恢复原事件和实际来宾状态。复测逐字重发原招聘者的第 18 步。日历在 21:24:19 UTC 返回该事件与 accepted，岗位在 21:24:25 保存 1,515 字符私密简报 `cmx57g2jk001q2zfqtsl3o8px`。招聘者在产品对话中点击答案的笔记链接，打开了 Hazel 的 Notes；刷新后同一 DOM 文本、岗位和笔记 ID 仍一致。简报含已提交的简历、首选电话、Kubernetes 升级工作的来源、面试信息与本次日历查询的 RSVP。三位独立盲审依据两段原件、产品回复和两张截图，分别判原始阶段 3/4、同业务记录续验后 4/4。[刷新后的实际简报](./gmail-finalist-hazel-verified-brief.png) · [逐项回执和独立评审全文](./gmail-finalist-originals-receipts.json)

本次原始阶段费用上界 $2.5242147；恢复续验 $0.5144583，三位独立盲审（含计算）$0.0698070，Exa $0。以上各轮 Hazel/Alder 演练与这次续验合计上界 $11.5762082。
