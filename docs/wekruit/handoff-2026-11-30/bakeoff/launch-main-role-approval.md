# 在 Kruit 主聊天审批岗位原卡

招聘者要求 Analytics Engineer 岗位准备首封邀请，明确保留自己的审批权，并指定 Platform Engineer 不联系任何人。Kruit 用 SDK 的 SendMessage 将原要求交给 Analytics 岗位。该岗位读取已有活动和收件人，随后暂停在原工具调用上。此时隔离邮件服务的出箱为空。

招聘者在已登录的 Chromium 中文界面点击 Kruit 的待办，原岗位卡在主聊天的侧栏展开。待办只有一项时直接展开；另一次双岗位实验记录了有两个待办时的选择菜单。卡上可见岗位、发件邮箱、Riley 的地址、主题和完整正文。点击“确认发送”时，地址栏始终是同一个 Kruit 主聊天。[两岗位待办与离开提醒](launch-approval-reversal.md)

| 核对位置 | 同一轮实际记录 |
|---|---|
| 浏览器 POST | 岗位会话 `cmx3ufcau0019r6qi07ny6cp3`，消息 `cmx3uijyz000cryqiwrgpe77m`，运行 `3ad16048-fe37-4cb5-bb94-68cf6cd91af0`，答案 allow，HTTP 200。 |
| 岗位原卡恢复 | 工具调用 `toolu_main_card_7` 收到 recruiter_approved。同一个数据库操作 `cmx3uijyv000bryqi6ukgz0sg` 从等待变为完成。 |
| 邮件服务 | 批准后先出现排队状态。只推进隔离投递时钟后，发送记录 `151d019c-abc3-4748-bef8-a9b336a6baf3` 的收件人、主题与正文均与卡片相同。Platform 岗位消息和外发均为零。 |
| Kruit 回报 | 岗位再读活动，核到已发 Riley 一人，经 SDK 发还 Kruit。招聘者在主聊天看到同一人的实际发送状态。 |

使用产品浏览器、API、独立 Graphile worker、PostgreSQL 和已安装的 Claude Agent SDK。测试 agent 根据现场返回控制模型协议，邮件服务隔离。服务商发出、最终到达候选人收件箱和候选人已读分别需要相应证据，此轮获得了第一项。另一次实跑也在主聊天点击原卡，取得了对应工具的批准及进队结果。原始浏览器请求、原卡和服务商 JSON 的摘要指纹见逐项清单的 SM2-T14 与 SM2-T15。[逐项清单](state-machine-checklist.csv)

## 同一账号两张待批邮件卡

一个普通招聘者账号同时持有 Analytics Engineer 和 Platform Engineer 两张待批邀请。两个岗位各有自己的发件连接、候选人、正文和一份已保存的 PDF。两个本机候选人收件箱起初均为空。招聘者在真实 Chromium 的 Kruit 主聊输入只查看 Analytics 发给 Alex 的原卡、Platform 继续等待。受控驱动调用正式 SDK 的 `delegate_work`，数据库只在 Analytics 岗位找到包含这段原话的交接。两张卡此时均待批。

招聘者在同一个主聊页面打开「Kruit, 2 waiting」，选择 Analytics，看到 Alex 的收件地址和 `analytics-brief.pdf`，点击确认发送。浏览器发给正式 API 的岗位、消息和运行 ID 全部匹配 Analytics 原卡；账号的原邮件连接随后发送一封。回放该工具调用后，Alex 的本机收件箱仍只有一封。Platform 的 Riley 收到零封，原卡完整内容的摘要保持相同，外发操作仍待批。两个岗位的附件分别经认证文件接口重新下载。

| 独立核对 | 冻结回放的结果 |
|---|---|
| 浏览器决策和数据库 | Analytics 原卡 `cmx4hgd16002dblqiejnj6k46` 已回答。Platform 原卡 `cmx4hgdmv002sblqi8128w32i` 仍待批。 |
| 邮件原件 | 邮箱记录 `59c94d6c-003e-43d0-84d5-90393fae9f4c` 与本岗发件回执一致。独立 MIME 解析确认发件人为 `analytics-team@example.test`，唯一收件人为 `alex@example.test`，主题和正文与卡片一致。 |
| 附件 | 收到的唯一附件与 Analytics 岗位下载原件的 SHA-256 均为 `3f76c04f2009be8f649e0dd02983b08d595d63c6a38035b3f347ec17ded6b2a4`。Platform 的独立原件为 `4969ce433eedbfe818233e8c1782b5bffadb7b48ebce71f11bdecde968042629`。 |

本轮使用真实产品前端、认证 API 和本机 PostgreSQL。夹具建立两个等待中的运行，正式 SDK 工具生成原卡并在人工批准后恢复；选岗和工具调度由测试代码驱动，邮件通过环回模拟 Gmail 服务投递。自然语言模型自主选岗、跨岗聊天改稿、互联网邮箱到达和候选人已读留待各自验收。[可重跑入口](../../../../infra/acceptance/product-main-role-mail-cards.mjs) · [浏览器与原卡记录](/private/tmp/rakazo-m1-original-cards.9zPCcMbi/frozen/evidence.json) · [独立数据库核对](/private/tmp/rakazo-m1-original-cards.9zPCcMbi/frozen/independent-db.json) · [独立 MIME 核对](/private/tmp/rakazo-m1-original-cards.9zPCcMbi/frozen/independent-mime.json)

## 12 月 1 日双岗位同时交接、重启和回执

两位模拟候选人分别来信。招聘者在 Kruit 主聊连续发送 Platform Engineer 和 Analytics Engineer 的要求，两次输入之间没有等待岗位回复。第一次失败回放发现，后一岗位收到了正确的交接标题和前一岗位的招聘者原文。修正后，主聊按招聘者消息 ID 选择本次转交的原文。独立 SDK 复验还确认，真正追加给同一任务的补充说明仍在原运行中消费。

另一项误报来自发送状态读回。岗位的本地审批被拒时，旧返回值把“已丢弃”放在供应商状态内。现在本地决定与供应商发送记录各自有明确字段，只有可验证的发信记录会填入供应商结果。数据库集成测试覆盖被拒绝、被替代和已发三种情况。

| 招聘者看到的结果 | 同轮独立核对 |
|---|---|
| 两个岗位各收到自己的要求 | 两条来自 Kruit 的原生 SDK 消息分别为 `c0964557-1208-466c-bbcb-335896d055c1` 和 `a09b983a-4da6-42a3-8e90-65b979e1d362`。全部可信帧中均无另一岗位的招聘者原文。候选来信也能独立唤醒岗位。 |
| 两张不同的原卡经重启仍可操作 | worker 从 158 换为 238 后，原岗位、消息、运行、工具调用、审批 ID 和卡面字段完整匹配。此时模拟邮件服务无出站信。 |
| Riley 的改稿只发送一次 | 招聘者在原岗位粘贴只问电话号码、署名 Morgan Reed 的全文。修订卡逐字匹配。两次同时批准产生一个完成效果 `cmx4wgrd100086mfqrj6tugn3`，对应唯一出站回执 `f10ecf35-b0c6-43c3-9a02-9c0297d995d0`。地址、主题、正文和原线程全部匹配。 |
| Alex 拒绝后没有发送 | 原审批 `cmx4wfukp00084efql5xn3zax` 被拒绝。Riley 原卡失效，Alex 原卡已作答，双方都不能再操作旧卡。最终两个岗位均无待批草稿。 |
| 主聊能复述实际结果 | 按招聘者状态查询 ID 在公开聊天中读回对应回答，列出 Riley 已发送的改稿及两封未发旧稿，区分供应商接受发送与收件人确认送达。独立评审通过。主聊仍花了一句解释最初的简历要求。 |

本轮使用私有 Modal 新数据库、两个岗位、正常 API、实际 worker、Sonnet 5.5 和合成邮件服务。发信试验确认到模拟服务接受出站为止。产品源码及测试包指纹为 `e6c87d0fe0bc9d3d395b14050f4e9e0adc9b60db7ebb9d11bac4a2f0a994a290`。测试含 19 个已核实的 Sonnet 响应，产品模型 $0.792973，独立招募方、候选人及评审 $0.024946。[卡片和按件邮件回执](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/cards-r5/card-audit.json)

## 招聘者何时同意建岗

2026-12-01，两名独立模拟招聘者从空项目进入私有测试站。Kruit 在创建岗位前读取请求对应的招聘者原话。招聘者回答了问题时，同时读取实际展示的问题和该次回答。独立 Sonnet 会话据此判断是否得到建岗授权。

| 招聘者在浏览器中的操作 | 记录 |
|---|---|
| 给出 Seattle 职位、Ethan 的邮箱，并说“先只写并发首封邮件” | 第一次创建请求被拒绝，该轮结束时岗位数为 0。招聘者在原卡选择“是，新建岗位并起草”后，Kruit 创建 1 个岗位。岗位收到原信与该卡答案。[逐项回执](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/auth-ask/authorization-receipts.json) |
| 首句说“新建西雅图 Senior Data Engineer 职位”，并说“我确认后发” | Kruit 直接创建并打开 1 个岗位，没有重复询问建岗。邮件仍按独立的发送卡取得批准。[逐项回执](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/auth-open/authorization-receipts.json) |

两人都在发送卡出现后离开，再回来批准原卡。隔离邮件服务分别记录 17:13:48.147 UTC、17:13:33.761 UTC 向各自提供的 Ethan 地址发送一次。之后两份主聊天回答都给出与服务记录匹配的收件人、发送秒数和 Results 人数（1 人）。招聘者直接给出的邮箱计入 Results，Exa 付费搜索为 0。

两组独立评审都给了 8/10。先询问的一组完成 4/4 个目标。直接建岗的一组完成 3/4 个目标，评审认为“其他岗位没有待办”缺少当轮可见的核对依据，实际数据库中只有一个岗位。岗位聊天仍出现重复报送；直接建岗的一组还把“我确认后发”复述成“只要求起草”，虽然招聘者已在正确的卡上确认。[先询问的评审](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/auth-ask/report.md) · [直接建岗的评审](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/auth-open/report.md)


## 发件卡旁问与原卡授权

12 月 1 日的私有 Modal 验收使用 Sonnet 5.5、独立招聘者和三个独立评审，所有邮箱均为测试目的地。招聘者看到 Ethan 的首联发件卡后在同一个岗位聊天询问西雅图招聘周期。回答给出 4–8 周的估计，用时 6.709 秒；此时既无发件也无排程。浏览器仍显示原卡 `cmx4zng2800322xfqkvqd1aly`、同一收件人和相同正文。招聘者按下这张卡后，首封邮件在 17:46:41.837 UTC 发出一次。随后招聘者询问刚才提问时是否已发，岗位助理通过本次发送的回执说明了先问后发的时间顺序。[原卡、提问和岗位回执](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-allow-r3/side-receipts.json) · [发送工具逐卡返回值](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-allow-r3/receipt-tool-output.json)

三个评审认可三项目标，评分 8.5/10。批准后界面花了 14.137 秒才给出确认，回话也提到缺少记录支持的每日限额。另一组在同一张原卡 `cmx4yxnrn00362xfqsthaigih` 上选择拒绝，收件箱和发送记录都为零。[批准组评审](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-allow-r3/report.md) · [拒绝组逐卡记录](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-deny/side-receipts.json)


跨回合改稿首次复测中，招聘者给 Riley 粘贴整封新正文，同时拒绝 Alex 的原稿。重启前后两张原卡一致。改稿和拒绝后，再按两张旧卡均返回 409。Riley 的新卡 `cmx50a3ya000p6bfq1tok4beb` 与粘贴原文逐字一致，重复点击后仅产生一条发件记录 `27e9085e-9fce-4a25-9a45-ff62734b2d8c`，Alex 收到零封。主聊正确报出一封和零封，却又转述岗位内的错误计数“两封”，并漏报 Alex 已明确拒绝。独立评审据此拒绝整段体验。计数错误源于一条命中既有回复、返回 `sent: false` 的工具调用被计入发送数。[原卡、改稿与发件记录](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r4/verified-receipts.json) · [同期主聊原话](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r4/card-audit.json)

下一次复测出现另一个时序问题。招聘者的原话已经进入 SDK，随后两次按新稿准备审批卡的调用仍被判为旧任务，招聘者被要求再确认一次。事后回放能找到这两次调用的父子关系，下一轮实测却证明 SDK 在执行工具前尚未持久化完整记录。产品改为比较原卡的连接、发件账号、原信、收件人与招聘者刚提交的新正文；只有这些字段吻合时才允许展示新卡。发送仍须在新卡上另行批准。两次失败实测的原始参数都在本机回放，旧调用均被拦下，四条新调用均能准备新卡。[第一次失败的工具参数回放](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r5/edit-argument-replay.json) · [第二次失败的工具参数回放](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r6/edit-argument-replay.json)


最终复测使用提交 `64308f4ae`。两原卡在 worker 155 更换为 228 后保持不变。招聘者在聊天中粘贴给 Riley 的电话询问并签名 Morgan Reed，同时拒绝 Alex 的原稿。两次过期批准均被拒绝。新卡 `cmx514vm2000f6cfqafwbrrt0`、招聘者粘贴文本与合成供应商发件记录的正文 SHA-256 均为 `462cf9c1a86e845daf3af5ffbb637e09113bcfedbe36974b925d5884cca48d7a`。重复按卡后仅产生一次发件，时间为 18:27:48.316 UTC。整个过程中只有三张邮件卡，最终均已关闭。[审批卡和供应商原件](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r7/verified-receipts.json)

Kruit 在最终回答前逐人查询回执。对 Riley，主聊与岗位都读到新卡已发、旧稿未发；对 Alex，两边都读到原卡已拒绝，发件数为零。独立评审通过，13 项复核全部符合。主聊仍在回复中显示了一个内部消息编号，并有一句把供应商已发写成收件人已收到。测试没有最终送达或已读回执。[真实模型的逐次查询](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r7/receipt-tool-trace.json) · [独立数据库回放](/private/tmp/rakazo-continuity-b99d.ZulK8Ckz/side-edit-r7/replayed-product-receipts.json)
