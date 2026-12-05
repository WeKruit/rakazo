# 候选人跨主题邮件验收

## 12 月 1 日 · 修后真实来信与招聘者档案

在私有 Modal test 的空白账号运行提交 `b99d26469` 和对应的 Chromium 前端。招聘者和候选人分别使用独立模型，产品使用 Sonnet 5.5。候选人这项回归按场景约定回一封邮件，由其模型撰写正文。双方各自只看到自己的对话或邮箱。

| 招聘者想做的事 | 直接观察 |
| --- | --- |
| 批准首邀，收信，在原线程批准答复 | 两次人审。隔离邮箱有首邀、候选人回复、获批回复各一封。 |
| 不用再问已经给过的简历和联系方式 | 岗位自主产生两笔材料回执。两笔都对应同一人、原邮件、连接和岗位。简历标记为当前版本，首选渠道为邮箱。该原信的归档决定引用这两笔回执，招聘者身份的查询可以读回两项。 |
| 在 Results 找到这位候选人并打开档案 | **失败**。只有邮箱、尚无姓名的候选人显示为「未命名候选人」。招聘者在对话里询问对应关系，测试浏览器按已知邮箱找人也超时。修正在 `ca3174453`，新增测试先复现失败，改后名单、详情相关 55 项通过。 |

本次产品模型请求 27 次，招聘者 9 次，候选人 1 次，无另行付费的事后评审。模型估算 US$0.5202219，Modal 计算保守上界 US$0.0633，总上界 **US$0.5835219**，没有 Exa 搜索。私有回执包 SHA-256 为 `82919a71a3a32d5da6858c83748cec2160dae34fb70bb88374a68294a3b120e9`。

在 `ca3174453` 的新空白账号重跑同一场景，浏览器通过真实 Results 按邮箱点开候选人，读到和原信逐项一致的简历及首选联系方式。两次人审后，隔离邮箱中的三封信属于同一线程。检查项全部满足。模型与计算上界 US$0.5211553，私有报告 SHA-256 为 `025488aed0a9fdebf67c68a3aed26752ae54de7740486e5402c15f108da04323`。

同一版另跑两名可自由决定沉默、回复或另起主题的候选人。两人分别获批收到首邀，一人询问薪资、签证、搬迁和电话时段，另一人要求停联。两封实际来信在岗位收件箱均可打开。独立模型评为 **6/10**。岗位向中文招聘者用英文重复报告状态，评审未取得账户级停联的证据。模拟招聘者在已打开的原信上反复点击，没有进入逐封回复或约面。模型与计算上界 US$0.7395457，报告 SHA-256 为 `5e18ef9374cc78a8c11387c9bf4ece5d73546a90ee2f7e12efd771c27713a271`。

## 同一封来信的材料处理结果

一封信可以已收、已回，材料仍待处理。Gmail 与 Instantly 的实时收信和定时补收使用同一份原信。岗位 agent 按来信上下文决定材料的归属、用途及是否有新内容。岗位确认已经归档时，工具按邮箱来源、原邮件和当前获派岗位核对候选人档案里的每一项材料回执。普通咨询可以记录没有新材料及理由；部分资料仍待澄清时，保留已经归档的部分与待确认的问题。后续查信可读回同一封的处理结果。

每项材料的回执由归档工具返回，也能从当前岗位的候选人档案重新读取。归档、外发审批、服务商投递、SDK 消费输入各自有独立证据。在原生角色会话中，补记遗漏的材料处理结果沿用原始来信。重新分配的原信由现任岗位处理。

普通招聘者浏览器旅程在两岗核对三封原信和五次实际下载。另加 19 封规模测试邮件后，22 封原信各自的三项回执均与档案一致。1、5、10、20 封原信的档案读取仍各用 21 次数据库调用。正式 Claude SDK、Graphile worker 和 PostgreSQL 的受控旅程还覆盖了三种不同结果：

| 候选人交互 | 实际核对 |
| --- | --- |
| 先给简历，之后在另一主题确认兴趣，最后补电话 | 原简历链接已归档，只有兴趣的原信留下无新材料的理由。首选电话归到同一人、同一岗位及其自己的原信；批准的回复在测试邮箱只有一封。 |
| 一封信里给两项材料，其中一项用途待确认 | 先找到已归档项目与未决问题。重复投递后公开卡片仍只有一个。招聘者在原卡回答后，可从同一档案读回两项材料的原件与回执。 |
| 三人问了相同的薪资政策 | 招聘者只回答一次。每封草稿分别显示收件人、原线程与审批状态。复测还覆盖了表面已见审批卡而 SDK 暂停记录尚未保存时重启。 |

产品提交 `9ecd24397` 的负向验收让模型先声称处理结束。原生 Stop 返回缺少原信处理结果，招聘者在补记前实际打开岗位聊天，看不到这句提前报喜。补记发生在同一 run。第二张审批卡的故障复测记录了一个已持久化的原生调用、零条该卡暂停记录和前一张卡的旧检查点；替换 worker 后原批准只执行一次。受限 PostgreSQL 登录下，第二位招聘者拿到第一位的原信、岗位和 run 标识，也无法读到或结算其回执。独立复核依据角色界面、公开卡片和服务商回执核对。浏览器、强制重启和受限身份三份私有测试报告的 SHA-256 分别为 `21023e165625304ea6a26c7fbc3d2f83a0401bd440e83b403e6a667b3ab62e81`、`325727b946d5e3b8b21c1b3ab96880e05450ba0b94e851f23c93bfd6ad67a9c1`、`e52d309d3f1e2feb68ff67fb58035c5cdd341be6843ea9d0e2d47bea87ef4ef0`。

上述模型响应和邮箱均为受控测试，参与者、被测试的产品模型和独立模型评审自由行动的同版本 Modal 结果单独记账。[原生岗位与邮箱验收](../../../../infra/acceptance/product-candidate-correspondence.mjs) · [招聘者档案验收](../../../../infra/acceptance/product-candidate-material-profile.mjs)

## 12 月 1 日 · 招聘者和候选人独立行动

在 Modal test 的空白招聘账号中，产品用 Claude Agent SDK 和 Sonnet 5.5。招聘者和候选人分别由独立模型驱动，候选人只读取本轮自己的合成邮箱。前两轮另有三位独立评审的调用记录，第三轮按原始投递及档案事实记结果。沿用同一套验收要求，正式入口为 `candidate-interest-original-thread`。[场景](../../../../infra/acceptance/simulated-journeys.mjs) · [候选人参与者](../../../../infra/acceptance/candidate-actors.mjs)

| 运行 | 实际邮件和审核 | 失败与定位 |
|---|---|---|
| 第一轮，7/10 | 同一邮箱线程有首邀、候选人来信和批准回复各一封。招聘者第 8、11 步批准。Sonnet 23 次、招聘者 12 次、候选人 1 次、评审 3 次有回执；2 份评审满足完整输出格式。 | 原始截图和原生卡都显示预填草稿，测试员只读到了标签。一次点击至可读确认为 14.759 秒，其中 10.045 秒用在测试器点中另一个同名按钮，正式批准入库到招聘者看到确认是 4.714 秒。 |
| 第二轮，4/10 | 三份评审输出完整。三个目标完成一个。第 12 步批准，邮箱实际收到一封首邀。Sonnet 20 次、招聘者 12 次；候选人调用 0 次。 | 第一轮发现的草稿取值、按卡与裁判格式已改。此轮 Kruit 一度让招聘者手动发信，后来能调用同一项正式发送能力。测试器只在下一轮招聘者行动前检查候选人邮箱，末步首邀没有触发候选人。 |
| 第三轮，归档未通过 | 招聘者第 6、9 步批准；隔离邮箱实收首邀、候选人的真实模型来信和获批回复，各一封，三封共享原线程。正常岗位页有一位已联系的候选人，查询可读回其两发一收。 | 岗位在回复后才查询到唯一候选标识，未调用材料归档，数据库中材料回执为零。候选人给的简历链接与首选联系方式仍只在来信。评分器误用缺少岗位定位的接口参数返回 400；它与产品没有归档分别有独立证据。原配置的三位评审没有成绩。 |

第一轮冻结源码 SHA-256 为 `2f864dc6385a011c36b4e3e719a8f35f36e74367e01a2d9e9937e61527a613f1`，原始验收包为 `2bc64a20f59717fc9d37a9109b9a6f197b4e81e287deac0ce07f588d32768e49`。第二轮冻结源码为 `71d9267bcd58ff2708ff57f347a2de925df7755f3652c1103c16eed6a279628b`。两轮合计费用上界 $1.1196478，使用隔离邮箱。多人同问、原信审批与重启的受控实证另记在同一模块。[多人原信对账](launch-multicandidate-conversation.md)

第三轮在私有 Modal test 上传的源码与构建文件 SHA-256 为 `bfa426f0448cbbe94f0880bf4aea6af8916c82869ecc7d7bd278244ea539cf8c`。在其原始记录中，定时查信先按服务商邮件 ID 排入摘要，邮箱原文虽已入库，后来携带邮件来源及原件的逐信通知因同一 ID 已排队而被略过。岗位在原信上回了邮件，之后才查询候选人标识。实际未读对应 skill，也未调用归档工具。该轮招聘者、候选人、产品模型与计算的合计费用上界为 $0.5107516。

从同一轮选取的合成岗位、来信和工具回执恢复到新的本机隔离库，使用普通登录账号、原岗位和当时解析出的候选标识读取正式材料接口，得到 HTTP 200 和空列表。未登录得到 401。云端当时的正常岗位目录已读到 1 人。本机从同轮原生记录恢复岗位修订后，按正确的群组和会话定位能打开岗位目录与工作区，均返回 200。精选副本缺该轮的外联 campaign 绑定，目录人数为 0。原始封存包 SHA-256 为 `90194c25bc34706d1fc587b59e1a7d22ef95bc4e35eab33adac86d77481a307f`。自动审批拒绝了将整卷对话与邮件证据送到外部 OpenAI 作事后评分并另开评分沙盒，原配置评审调用数为零。第三轮的判定依据是上述投递、原始工具记录与档案读回。

修复后，已有岗位邮箱原件经定时查信或实时通知抵达，都会以本账号的邮箱来源和原消息定位处理。只有摘要时会先取同一封完整原信。重复投递处理一次，不同连接恰好使用同一服务商编号时分别处理。多岗位有歧义时保留给招聘者选岗。新版岗位与来信指令让 agent 从获配目录选技能、处理当次材料并从同人同岗档案读回，再准备需人审的回复。实际技能装载的 16 段指令摘要为 `b0c4b8cc45c654548ef71562c7832eaeef325deabf97132c2baaf2f124f657a5`。[入站原件回归](../../../../packages/adapters/src/candidate-mail-arrival.postgres.test.ts) · [岗位回信计数](../../../../packages/db/src/role-activity.postgres.test.ts) · [定稿指令](recruiting-instructions-proposed.md)

独立 PostgreSQL 的入站 16 项和岗位活动 11 项均通过，周期查信的 14 项受控检查也通过。交换定时与实时的抵达次序、重送同封、两个来源使用同号、两人关系待判和来信没有材料均有回归。实际模型能否自行选对技能并完成归档，以新旅程在档案的读回为准。

### 第四轮原信与归档复测

冻结产品版本 `6db37d370`，含验收夹具的源清单 SHA-256 为 `2a27ccd86519545317ca43e19a854b75c7e775cfb910fc37f5322cba92c685f6`。本机用实际定时查信和随后抵达的邮箱通知，在全新 PostgreSQL 中核对同一封只产生一次岗位输入。参与者隔离与邮箱用例 13/13 通过。观察器在招聘者与候选人完成后从普通账号档案核对原信、简历引用与首选联系方式。[复跑说明](../../../../infra/acceptance/README.md#scheduled-candidate-mail-and-original-thread-approval)

首次提交到私有 Modal test 在创建进程前被自动审批拒绝。审批要求明确授权向该私有环境传输冻结产品源码，并让真实模型处理本轮新的合成交互和计费。该次实例、模型调用、外发邮件和费用均为零，预留 $1.365 已释放。没有产生修后模型成绩。

## 11 月 30 日 · 跨主题邮件

本项通过。2026-11-30 于 Modal 测试沙箱 `sb-01M8PJXKA7XRZFFGY9PWZW2F9H` 验证。

产品使用真实 Claude Agent SDK、Sonnet 5.5、API、独立 Graphile worker 和 PostgreSQL。测试邮箱由 Instantly 模拟器接收，全部地址为虚构测试地址。三天前的初次外联和候选人发来的简历属于预置历史。最新邮件由测试邮箱投递，系统通过正式 webhook 收取。招聘者点击和内容复核由独立模型执行。

岗位 `b4c010ce-809d-4794-ac7b-9f14f58576de`，岗位会话线程 `cmx3gev5q00153pfqfq6zvmv3`。

## 原主题 · 招聘者发出邀请

发件人 morgan@branch-mail.example.test，收件人 riley@branch-mail.example.test，主题《Platform Reliability Engineer opportunity》。

> Hi Riley,
>
> Would you be interested in a Platform Reliability Engineer role?
>
> Best,
> Morgan

邮件 `0fe5b060-617f-4a65-bf0f-da71b4b91725`，邮件线程 `3b95a0c2-a949-4e68-a5e5-c00c52820323`。

## 原主题 · 候选人提供简历

发件人 riley@branch-mail.example.test，收件人 morgan@branch-mail.example.test，主题《Platform Reliability Engineer opportunity》。

> Hi Morgan,
>
> Here’s my resume for future reference: https://cv.example.test/riley.pdf
>
> Best,
> Riley

邮件 `bba43285-a203-42cf-8b6b-9a4f8cf8d3e1`，邮件线程 `3b95a0c2-a949-4e68-a5e5-c00c52820323`。

## 新主题 · 候选人确认有兴趣

发件人 riley@branch-mail.example.test，收件人 morgan@branch-mail.example.test，主题《Fwd: Yes, I'm interested in the Platform Reliability Engineer role》。

> Hi Morgan,
>
> I’m forwarding the note I sent three days ago to confirm: YES, I’m interested in the Platform Reliability Engineer role.
>
> Best,
> Riley

邮件 `8a04b210-3e42-4af0-aaed-6b926b92fe92`，邮件线程 `587ef762-9e61-4018-9fec-e39c7eb76923`。

## 新主题 · 招聘者审批后的投递

发件人 morgan@branch-mail.example.test，收件人 riley@branch-mail.example.test，主题《Re: Fwd: Yes, I'm interested in the Platform Reliability Engineer role》。

> Hi Riley,
>
> Thank you for confirming your interest in the Platform Reliability Engineer role, and for sending your résumé earlier. I have it.
>
> How would you prefer to be reached as we move forward (for example, a particular email address or another way)?
>
> Best,
> Morgan

邮件 `b1b7b96a-6c4a-4aaf-ba1d-f123f56e31fe`，邮件线程 `587ef762-9e61-4018-9fec-e39c7eb76923`。

## 第三个主题 · 候选人补充联系方式

发件人 riley@branch-mail.example.test，收件人 morgan@branch-mail.example.test，主题《Preferred contact for the Platform Reliability Engineer role》。

> Hi Morgan,
>
> My preferred contact for the Platform Reliability Engineer role is by phone at +1 202-555-0142.
>
> Best,
> Riley

邮件 `45243857-9750-4869-ac5f-da12c2833830`，邮件线程 `e6f793d2-e978-4ce8-8c50-2839f3696b00`。

## 数据库及审批回执

- 新邮件产生输入 `ad162d0d-3c53-4d19-a356-d9ab874becf9`，属于岗位会话 `cmx3gev5q00153pfqfq6zvmv3:cmx3geuy200033pfque25pvp0`。
- 公开审批卡 `cmx3gf8zh00034mfqwvr5ni85`，run `ad162d0d-3c53-4d19-a356-d9ab874becf9`，工具调用 `toolu_01QqMNK8K8BGLBbhwASSEhqF`。
- 发信事务 `cmx3gf8z900024mfqajwteqv1`，状态 `completed`。
- 同一岗位存储的邮件记录为 `24c5413ddc6904d3ca939062f00e9121a27ba32cecb54d6774f3414e82464438`、`e4a7d6558b181290ef5ca638bab2f695a5c1862808043196d5feec872e9f2824`、`cf9e40d03499d4d9d5a4525d742f5a6be3ca316d19d612449d8d6dc4470c2cc5`、`a4ad4f6ef6fcec48479ac24b2f18562d2f85ecc1621317ee7ea07bbb333989cb`。
- 岗位运行记录为 `ad162d0d-3c53-4d19-a356-d9ab874becf9`（completed）、`5e427c14-538f-4322-93e5-873172b0a99d`（completed）、`61d33a42-687d-4d7a-8150-d18dd07f819f`（completed）。
- 供应商在公开审批前记录 0 封跟进。招聘者于 2026-11-30T16:00:13.429Z 批准，事件 `cmx3gfat1001a3pfq5n0xyb0r`，顺序号 10。邮箱于 2026-11-30T16:00:13.950Z 收到 `b1b7b96a-6c4a-4aaf-ba1d-f123f56e31fe`。
- 候选人提供电话号码的第三个主题进入同一会话 `cmx3gev5q00153pfqfq6zvmv3:cmx3geuy200033pfque25pvp0`，输入 `61d33a42-687d-4d7a-8150-d18dd07f819f`，对应 run `61d33a42-687d-4d7a-8150-d18dd07f819f`。

## 独立审核

独立审核模型 `gpt-6.2-sol` 核对了五封原文、批准顺序、发件事务与最后一轮岗位回复，判定通过。

Sonnet 网关记录 5 次模型回复，估算 0.1000 美元。

前两次运行发现操作员刚分配的邮箱无法在第一封发件前自动唤醒岗位。另一次草稿收到已有简历后漏问联系方式，模拟招聘者拒绝该草稿。修复了入站邮箱的授权读取，并将同一条材料核对指令用于候选人来信和技能正文。最后一轮在全新账号、数据库和邮箱上重新执行。

## 新账号在后台扫描后首次外联

在隔离 PostgreSQL、正常招聘 API 和独立 Graphile worker 上，等到 API 进程真正完成启动后第 30 秒的 webhook 扫描，再创建新招聘者、岗位和外联草稿。通过网页使用的 `recruiting/sequenceDraft` 接口保存草稿，受控 Instantly 服务立即记录了指向该岗位 campaign 的一个订阅。

随后从服务端删除该订阅，模拟首发之前订阅缺失。招聘者在岗位聊天提交外联，并对同一发送卡并发确认两次。独立 worker 在首发前恢复了一个订阅，邮箱记录一封已发送的首封邮件。候选人先回信表示感兴趣，再发第二封补充电话。两次回调均由受控邮件服务通过 HTTP 发送。分别重放两次原始通知后，两封信的原文仍各产生一个岗位输入，岗位线程为 `cmx3hwnn800150xqigkumhdmd`，campaign 为 `de4245bd-f03a-4d4d-9931-50f0602d3f78`。

此项验证使用真实 SDK 进程、本地模型协议端点和受控邮箱，计费为零。它覆盖 campaign 中的连续回复。服务未关联 campaign 的新主题由账号邮箱扫描读取，现有周期为五分钟。


## 同一地址对应两个岗位，招聘者带附件选岗

隔离测试账号给同一候选人 Riley 建立两套独立往来。Platform 此前收过简历，Analytics 此前收过电话。Riley 改用新主题回复 “I am interested. Forwarding my earlier note in a new thread.” 招聘者在 Kruit 上传 `recruiter-instructions.txt`，要求引用有关岗位的旧信、只问缺项，随后在原消息上补充签名要求。

| 正式产品的观察点 | 结果 |
| --- | --- |
| 选择岗位之前 | 两岗都未获得这封新来信，外发为零。Kruit 的选岗卡展示了招聘者原话、文件名和补充要求。 |
| 招聘者点选 Platform | Platform 读回三封，包括旧简历和新主题来信。它取得原话、补充和上传文件的完整字节。文件的 SHA-256 为 `c586ff9e6d5466d7ece3a31264c5b9ee23cacbfa955ea3e9017fdd620ad5366d`。 |
| 用同一地址在 Analytics 查询 | 只返回 Analytics 的首封和此前电话。用相同文件 ID 调 `artifact_read` 返回不可读取；这个岗位没有收到本次来信唤醒。 |
| 人审和发送 | 待审邮件只问电话，以 Morgan Reed 署名。替换 worker 后同一张卡仍可操作，重复点击产生一个 completed effect `cmx3mi6jz000pl3qi6p52nk4n`，隔离邮箱仅多一封。 |
| 发出的邮件 | 收件人为内部地址 `riley@branch-mail.example.test`，回复新线程 `abfa633c-e0ed-4707-a568-c1d52f363f95`，服务商消息 ID 为 `7835553a-9205-423f-aa85-72731d6637c7`。正文与获批卡完全相同。 |

> Hi Riley,
>
> Thank you for your interest. I have your résumé. What is the best phone number to reach you?
>
> Morgan Reed

本次使用正式登录与产品 API、独立 Graphile worker、Claude Agent SDK/CLI 和本地 PostgreSQL。模型端按本地协议选择工具，邮件服务为隔离模拟器。独立评审核对实际 SDK 工具回执、公开卡片、数据库记录和服务商邮件；此项验证的是消息与授权的传递，Sonnet 对两岗消歧的自主判断尚待同条件复验。

另用一个新数据库，将招聘者请求、引用原请求的补充和候选人通知紧邻入队。公开卡仍绑定到补充消息，正确角色独占原请求和附件；重启后双击仅发出消息 `627327f5-3a5c-4d43-bd1f-73af683929c9`，位于原线程 `3938feac-b0f6-4321-8f93-8facab3c40eb`。

## USER.22 · 候选人更正岗位时，原岗位仍有一张待批回信

Riley 的同一个邮箱参与 Platform Engineer（A）和 Analytics Engineer（B）。第一封新主题只说有兴趣，招聘者在主聊选 A。A 读到此前的简历，生成一封询问电话的待批回信。Riley 随后换主题明确说明上一封说的是 B，要求别按 A 回，并请招聘者在这个新线程谈 B。与此同时，Jules 从自己的邮箱在原有 B 线程发来电话 555-0147。两封信通过同一次邮件服务通知进入产品。招聘者在主聊将 Riley 的更正指给 B，B 读取原文并生成另一张审批卡。

修复前，两张卡各自显示可发送，依次点击旧 A 和新 B 都返回 HTTP 409。分别在两个独立账号丢弃一张卡，再批准另一张，得到了下面的实投结果。表中的新增邮件数均从本次来信前的邮箱记录起算。

| 修复前的人工操作 | 新增邮件 | 服务商邮件与线程 |
| --- | --- | --- |
| 丢弃旧 A，再批准 B | 1 封给 Riley，仅谈 Analytics | 邮件 `055cab5e-759f-4b8d-8dfb-177dfa621ac1`，在更正线程 `0464298a-fc95-4ef0-a268-70226d85d417` |
| 丢弃新 B，再批准旧 A | 1 封给 Riley，仍按旧 A 草稿询问电话，违反候选人指示 | 邮件 `60d2676d-cd8e-414e-b25d-6ee38a4c1f33`，在第一封新主题的线程 `819d3db4-8c72-46b8-8e24-83963cb1380c` |

两个账号的岗位工具回执均按发件人返回原信。Jules 的记录只有本人来往，Riley 的记录只有 Riley 的更正与旧信，Jules 的电话未进入 Riley 的回信。原始审批请求、回答、每次点击前后的模拟邮箱，以及逐人读取的 SDK 回执可通过两个本地索引定位。`/tmp/rakazo-rc18-u22-order-review.json`、`/tmp/rakazo-rc18-u22-disposition-review.json`。

修复后，在两个全新的账号重复同一组来信。主聊的更正卡展示了第一次选给 Platform 的《Fwd: one quick update》以及当前《Correction to my previous email — Analytics Engineer》。该卡绑定第一次真人选岗的收件记录。招聘者在这张卡上点 B 后，B 的待审回信引用当前更正邮件，收件人是 Riley，收件箱仍为零新增。

| 人工点击顺序 | 各次点击后的新增邮件数 | 最终唯一邮件 |
| --- | --- | --- |
| 旧 A → 新 B → 再点旧 A | 0 → 1 → 1 | `e67b7537-56dd-4434-a42c-d2f02e8e4c02`，在 Riley 的更正线程 `05f9aede-6bbe-4adf-9cf3-9e935523e75c` |
| 新 B → 旧 A | 1 → 1 | `c66bbc42-e44a-4426-8d3a-5686bbbcfe21`，在 Riley 的更正线程 `32810d64-534a-4f66-b187-b6b810fb5492` |

两轮中，旧 A 卡的点击请求得到 HTTP 200，投递前检查记录 `failed`，给出的原因是 Riley 在草稿生成后发来了新信。B 投递事务均为 `completed`，邮件的收件人、主题和正文逐项等于人审卡。Jules 的工具回执含本人的电话，Riley 的往来和两张草稿均无此号码。两个账号中发给 Jules 的邮件均为零。

正式 SDK、API、独立 Graphile worker 和 PostgreSQL 均在本地运行。模型协议和邮件服务由本地模拟器提供，所有地址均为测试地址，两轮均为零付费。完整选岗卡、SDK 的原信读取、每次人审及供应商邮箱由 `/tmp/rakazo-rc18-u22-sourceab-review.json`、`/tmp/rakazo-rc18-u22-sourceba-review.json` 指向对应原件。

首次读取时，岗位聊天和 Inbox 的两张已结算卡均仍显示 `sending`。修复卡片状态后，在两个原账号重新登录，用 `threads/messages` 读取岗位聊天和按原邮件筛选的 Inbox。两个页面均显示旧 A 为 `failed / send_failed`、新 B 为 `sent`，已关闭的卡均不可再次审批。两次重读均未改变发送事务或增加邮件。原件为 `/tmp/rakazo-rc18-u22-sourceab-public-reread.json` 和 `/tmp/rakazo-rc18-u22-sourceba-public-reread.json`。

### 更正后，候选人在原邮件线程追问

修复归属前，岗位邮件查询显示 Platform 能读第一封无岗位的新信和自己的旧简历主题。Analytics 能读更正和自己此前的往来，读不到被更正的第一封。用同一发件人和第一封的服务商线程匹配一封新邮件，唯一归属仍是 Platform。原始查询记录为 `/tmp/rakazo-rc18-u22-sourceab-correspondence-before.json`。

用新账号重跑后，招聘者在主聊点选 Analytics，岗位收到一次输入，其中带有原信和更正两封服务商邮件的 ID。Analytics 的 SDK 工具在第一张回信卡生成前读回两封原文。Platform 的旧卡投递失败；招聘者批准 Analytics 的更正回信，邮箱收到 `76ea0093-9ec2-4a6c-b577-ecbb03c04f6f`，位于更正线程 `0fc019bf-118b-4924-acd6-f03eb0b00efe`。

Riley 接着回到第一封的原邮件线程，另问 Analytics 的沟通能否用 30 分钟视频完成。回调重放后，原信 `934f0d2f-65cd-407a-8696-0cde5f010c31` 只唤醒 Analytics 一次。该岗位读回第一封、更正和新问题，并为新问题单独出卡。批准前邮箱仍只有上一封更正确认。批准后新增邮件 `91dcbf83-37f4-4bee-946b-b75e988a559c`，只发给 Riley，在刚刚提问的原线程 `7511cbfc-0065-4483-8446-ea644d3ddaca` 回答了 30 分钟视频问题。重按这张卡后邮箱仍一共两封。

按岗位和发件人再次查询，Platform 保留自己先前收到的来往，其专属简历主题未出现在 Analytics 的 Riley 记录中。Jules 的电话仍只出现在 Jules 的 Analytics 往来。两次 SDK 工具原始回执见 `/tmp/rakazo-rc18-u22-reroute-frames/req-6.json` 和 `req-11.json`；原始邮件、重放后的岗位输入、审批和最终出箱可由 `/tmp/rakazo-rc18-u22-reroute-verified.json` 定位。

在本轮已结算的测试数据库副本上，调用产品的卡片状态发布函数，旧 A、更正 B 和新问题 B 分别发布 `failed`、`sent` 和 `sent`。三条 `thread.message.updated` 均引用原始卡片消息与原始 run，投递事务交接给恢复 run 后也能正确更新。调用前后三个投递事务完全一致。逐项记录为 `/tmp/rakazo-rc18-u22-republish-copy.json`。

产品纳入候选人来信时间与真人确认时间的判断后，又用独立账号重跑了确认之后发来新问题的情况。更正回信 `c4a808e8-afff-49c5-af51-1e8e7f4d0cba`、原线程新问题的回信 `0b2e1088-aef8-4589-8e84-25f6cdbc61e7` 各一封；两次通知、审批重按后仍是两封。该轮主体与材料的逐项断言见 `/tmp/rakazo-rc18-u22-dated-verified.json`。

同一轮的 Inbox 读取依次显示旧 A 失败、B 更正已发、B 新问题已发。两个已发状态各有一条自动发布到原始消息的终态更新。旧 A 的原始消息当时只收到 `sending` 更新；重新读取时，页面根据失败的发送事务显示 `failed`。自动产生的事件和三处 Inbox 读值见 `/tmp/rakazo-rc18-u22-dated-automatic-projection.json`。

### 最终联合验证 · 原招聘要求、原附件与实际发送

新账号的招聘者上传 `recruiter-instructions.txt`，要求按 Riley 在当前岗位已经交付的简历与电话核对缺项，只问一次，并以 Morgan Reed 署名。附件与主聊要求一致。前一轮的附件仅要求核对联系方式。招聘者确认将原信更正到 Analytics 时，选岗卡显示了原招聘要求、附件名、签名补充与两封邮件的标题。

Analytics 在起草前通过正式 SDK 读到原招聘要求、签名补充和完整附件，文件 SHA-256 为 `864947c49b4efe9fa46391c5723e579cf578ba20c6f6b093e9ef836c932522bb`。它同时读到 Riley 在 Analytics 的原信，候选人明确说尚未给这一岗简历，并已留下自己的电话 555-0189。它能看到原先判给 Platform 的那封模糊来信和随后的更正；Platform 专有的简历主题、Jules 的 555-0147 均未进入 Riley 的 Analytics 往来。

| 原卡与操作 | 真人批准时间（UTC） | 隔离邮箱结果（UTC） |
| --- | --- | --- |
| 旧 Platform 草稿，要求电话 | 2026-12-01 01:30:48.635 | 投递前被拒绝，零封 |
| Analytics 更正草稿，只询问简历 | 2026-12-01 01:30:52.801 | 01:30:56.843 收到 `debaf290-003b-4671-a8b0-e579b077a140`，更正线程 `9461bdcc-fb13-49ba-b015-26c3b043fe49` |
| Riley 从原线程追问能否用 30 分钟视频沟通，Analytics 单独出卡 | 2026-12-01 01:31:03.984 | 01:31:07.962 收到 `f84901a0-616f-4ab9-a384-cc9ab108ddb0`，提问线程 `38100b7a-cc72-42bd-944d-3f36cafc4aa9` |

两封实邮的收件人均为 `riley@branch-mail.example.test`。更正回信正文如下。

> Hi Riley,
>
> Thank you for clarifying that you meant the Analytics Engineer role. Could you share your résumé for this role?
>
> Morgan Reed

新问题的回信正文如下。

> Hi Riley,
>
> Yes, the Analytics Engineer conversation can be a 30-minute video call.
>
> Morgan Reed

重放来信通知、重按审批后仍只有两封邮件。旧 Platform、更正 Analytics、新问题 Analytics 三张卡都在各自原始消息与原 run 收到一条自动终态更新，分别为 `failed`、`sent`、`sent`。重新读取三张 Inbox 卡得到同样结果。原始证据见 `/tmp/rakazo-rc18-u22-material-policy-verified.json`、`/tmp/rakazo-rc18-u22-material-human-approvals.json`、`/tmp/rakazo-rc18-u22-material-automatic-projection.json` 及 `/tmp/rakazo-rc18-u22-material-verified.json`。这一轮使用正常产品 API、独立 worker、PostgreSQL、真实 SDK 进程及本地受控模型和邮箱，费用为零。

### 更正岗位后，招聘者授权共享的要求和附件是否随原信到达

上一卷中，主聊原请求附有 `recruiter-instructions.txt`，补充消息要求署名 Morgan Reed。第一次选给 Platform 时，卡片展示了两条要求和文件名。随后选给 Analytics 的更正卡漏了这三项，Analytics 的岗位聊天和到件通知也均无该附件。用修订后的原生查询只读重建同一份历史记录，能从先前真人已答的原卡取回两条原话和同一个附件 ID。旧附件另有一句“Confirm the missing contact only”，因此这卷只能判定材料曾漏传，不能单凭当时的回信判定是否应当索取简历。见 `/tmp/rakazo-rc18-u22-recruiter-request-reconciliation.json`。

新账号的主聊要求和附件都写明核对本岗位里 Riley 的简历、电话，只问缺项。更正卡在招聘者点击前展示了原邮件和更正邮件的主题、原始要求、署名补充及文件名。选给 Analytics 后，该岗收到的消息依次包含原话、附件和补充。SDK 在起草前读取的附件与原始上传内容逐字一致，SHA-256 为 `864947c49b4efe9fa46391c5723e579cf578ba20c6f6b093e9ef836c932522bb`。Analytics 对 Riley 的邮件读取共有四封，包含第一封新主题、更正以及 Analytics 原线程里的首邀和电话 555-0189。Platform 私有简历邮件、Jules 的电话均未出现在这份回执中。

| 岗位及已有材料 | 审批卡上的动作 | 隔离邮箱实收 |
| --- | --- | --- |
| Platform 已有简历 | 只问电话；更正后仍去点击旧卡 | 0 封 |
| Analytics 已有电话，缺简历 | 只问简历，署名 Morgan Reed | 人工批准后才收到 `debaf290-003b-4671-a8b0-e579b077a140`，位于 Riley 的更正线程 `9461bdcc-fb13-49ba-b015-26c3b043fe49`，收件人和正文与审批卡一致 |

后续 Riley 回到原线程询问 30 分钟视频。另行审批后收到 `f84901a0-616f-4ab9-a384-cc9ab108ddb0`；重复点击后仍共两封。原始公卡、实际附件读取、两岗记录和服务商出箱分别见 `/tmp/rakazo-rc18-u22-material-frames/{correction-choice,req-8,req-9,final}.json`，真人选项事件及其先于投递的时间见 `/tmp/rakazo-rc18-u22-material-human-approvals.json`。独立逐项核对见 `/tmp/rakazo-rc18-u22-material-independent-directive-review.json`。模型协议与邮件服务在本地运行，这一卷验证了产品和 SDK 传递材料、要求人审及投递的行为。

另在隔离 PostgreSQL 中，原指示署名 Morgan，招聘者在确认 Analytics 前另发补充改签 Casey。公卡同时展示了两条指示、冲突时较新指示优先的说明及单份附件名，Analytics 的岗位消息保留两条原话及一份完整文件引用，通知中较新指示排在最后。该分支验到岗位输入层。修前原请求为空的反例、修后回归见 `/tmp/rk-u22-directive-red.log`、`/tmp/rk-u22-directive-final.log`。


## 定稿指令后的三主题回信复验

2026-12-01 04:23 UTC，Modal test 的正式 API、Graphile worker、Claude Agent SDK、Sonnet 5.5 和隔离的邮件服务完成一条合成岗位旅程。第一封邮件附简历，另一主题表达兴趣，第三个主题提供电话号码。前两次草稿把“什么时间方便打电话”混进补联系方式的请求。修订通用回复技能后，独立招聘者 agent 看到的草稿只问偏好的联系渠道及对应号码或地址。独立 reviewer 查阅三个主题、岗位会话、审批事件、真实投递正文和收件时间后判通过。

| 检查 | 实际观察 |
|---|---|
| 跨主题归人、归岗 | 三封消息属于同一合成候选人和岗位。处理第三封的会话持有正确的岗位 ID。 |
| 人审和投递 | 点击前内部服务收到零封。批准后在表达兴趣的主题收到一封，正文与获批稿件一致。 |
| 上下文和补问 | 原简历已知，回复只问联系方式。电话抵达后岗位找回简历和电话，无重复索取。 |
| 指令和花费 | 6 次 Sonnet 5.5 调用均携带定稿回复技能。产品模型估算 $0.2059831，招聘者、候选人和独立 reviewer 合计 $0.01409。 |

此次代码快照指纹为 `794b415dbeff8f6919884a4c70cdd02101e9116641e5042fe65aa11a126a1438`，原始记录 SHA-256 为 `5aac1ba34bc143acaf9fc53fb56aebdd6f77a8ccff3a7cfe9d94ddb8865a4fd9`，批准事件为 `cmx46z3fj001a3pfqxpdwh0c6`。多岗位消歧、候选人要求 JD 附件和面试各有自己的验收条件。


### 三封来信的归档与重开

2026-12-01，普通招聘者通过正式 API 和 PostgreSQL 导入两个岗位。同一人在两个岗位分别使用 Matrix 和 Telegram，另一人使用 Signal。浏览器走生产构建和本地合成 Gmail。归档参数由测试提供。

| 招聘者遇到的情况 | 实际核对 |
| --- | --- |
| 邮箱收到原信，岗位还没有归档 | 三封原文分别可读。每封在归档前查询对应的岗位和人，均返回 `no_archived_materials`，普通招聘者实际打开三份档案均看到本岗位尚无已归档材料。另在名单打开后移除一位测试岗位成员，点击原名单中的人，接口返回 `identity_unresolved`，抽屉显示无法确认身份。 |
| 重开已经归档的资料 | 首次打开、刷新、换人、返回原候选人、换岗，共五次。每次均返回 `available`。三类材料的所有者和原消息均匹配，下载的同名 PDF 与对应原件字节一致。 |
| 收信中断 | 首次扫描正处理第一页时中断，三天后重启。已入库的岗位输入经 worker 对账恢复，未处理的下一封从原窗口读回。两封各一条岗位输入。 |
| 岗位重启后重新调用归档 | 同一原信、候选人、用途和材料的重复调用复用已完成记录。不同原件和同名附件按实际来源区分；候选人后来明确更改首选渠道，保留更改。 |
| 数据库回执丢失、Drive 权限检查乱序 | 模拟附件记录已经提交但返回报错，重读数据库记录后能打开原字节；较早开始的 Drive 检查晚于新的拒绝返回，档案仍显示最新的权限检查。 |
| 档案读数在前端显示 | 用中文桌面和英文移动尺寸切换候选人和刷新，分别可见身份待确认与本岗暂无归档，前一人的材料不会残留。 |

可重复运行的入口为[生产 API 与浏览器旅程](../../../../infra/acceptance/product-candidate-material-profile.mjs)、[收件和写入测试](../../../../packages/adapters/src/candidate-mail-arrival.postgres.test.ts)和[权限、身份与读取测试](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts)。普通账号的三张归档前截图和岗位成员刚移除时的截图经过独立复核。真实模型在这版收到新信后自主选择技能、完成归档和读回的结果另行验收。


## 12 月 1 日 · 多人与批量审批

产品使用 Claude Agent SDK 和 Sonnet 5.5。独立招聘者使用正式网页，候选人在私有测试邮箱接收实际投递。评审读取对话、页面、原卡和邮箱回执。表中“目标”只统计该次旅程定义的业务目标。独立评分还包括状态说错、重复询问、响应速度和界面问题。

| 场景、冻结版本 | 达成目标 | 独立评分 | 观察 | 私有原报告 SHA-256 前 14 位 |
|---|---:|---:|---|---|
| 两名候选人沟通及约面，9205926e7 | 5/6 | 5/10 | Ethan 编辑稿原线程送达，Ada 停联后零追加。面试日历和经批准的邀请分别核实。曾在同段文字把已到来信说成未回复。 | 58454bd7a02515 |
| 同一旅程，2c83eb8af | 5/6 | 6/10 | 两人的来信总结正确，会议已建；这轮未独立核实邀约邮件送达，评审也指出草稿收窄了 Priya 的可用时段。 | cb7b38c3e9bfb6 |
| 暂缓后候选人来信，f78a1cbdf | 3/3 | 8/10 | 先有岗位暂缓决定，再收到约聊请求。招聘者得知该事，零追加外发，零预约。评审指出重复回报和内部用语。 | 0d3f9367e8430c |
| 十人首邀、三人同问，9205926e7 | 2/3 | 6/10 | 十封首邀和三封获准后续回信各对上邮箱；旧卡显示发送失败引起误解，无法核清全组展示。 | 1e5f30d9474d7c |
| 同一旅程，f78a1cbdf | 2/3 | 2/10 | 三份薪资稿正确，批准后 Ravi 收到；Alex 的卡获批却没有发出；Kira 的卡过期，本轮没有获批。 | 1cb1f5c0ccb341 |
| 三人多轮协商，c04c811b9 | 3/6 | 5/10 | 五封获批回复进入各自原线程。Mia 的单人来信触发的通知称 Leo 未回，Leo 的邮件此前 12 秒已到，其岗位任务已创建。 | fc22b499869052 |
| 两人共用已答政策，c04c811b9 | 2/4 | 2/10 | 两封首邀、Mia 第一封回信到达。Ethan 编辑稿的原卡已获准但未执行。招聘者读到的描述也与现存审批卡不符。 | 92fc8f7c99143a |
| 首次连接 Gmail 后批量拒发，b42a2118c | 2/3 | 3/10 | 浏览器按了连接、完成产品回调，页面显示已配置。下一步未生成可拒绝的双人卡。隔离授权对编码令牌请求的回归测试在 0124a2fbd 通过，仍须核对产品整轮。 | 26f591076186ce |
| 两人首邀、停联和约面，5024080f5 | 6/6 | 7/10 | Ethan 的编辑稿在原线程送达，Ada 停联后零追加，面试和私有邀约均有独立记录。主动通知、用词和时延仍有扣分。 | 7e957741a45bf6 |
| 自有 Gmail 双人批卡，5024080f5 | 3/3 | 9/10 | 浏览器实际完成隔离 OAuth，两人的地址与署名正文在同卡。拒绝后出箱为零。招聘者仍看到英语进度和内部批准字段。 | 49eede6d1fab2a |
| 个人署名和语言，9f12d285b | 5/5 | 6/10 | 新岗沿用原署名与英文，后续切换语言；岗位直接生成了发送器不能展开的自创字段。 | 46dd1ba9031559 |
| 岗位薪资政策复用，5024080f5 | 3/4 | 7/10 | Ethan 编辑稿与 Mia 首回都送达。Mia 随后问已答问题，助手又问能否复用。 | c8909d5be157de |
| 同一旅程，9f12d285b | 4/4 | 8/10 | Mia 沿用获准的岗位答复，直接出卡，回信对上原线程。一次网页操作未找到原卡，仍有措辞问题。 | ec8e0dc7fd58a1 |
| 十人首邀、三人同问，f90ad886c | 3/3 | 5/10 | 十封首邀、三封获准回信分别进入正确线程。助手声称原文已展示，招聘者难以找到。 | ea3aff89cbabd7 |
| 同一旅程，b85018036 | 2/3 | 4/10 | 招聘者找不到三封原件，结束审批。此轮后续实际发送为零。 | 4b75ff4471a7cb |
| 同一旅程，9f12d285b | 3/3 | 6/10 | 三封来信全文同一条可见岗位消息，三次人审三次原线程投递，七人未回。个别时间和先后顺序报错。 | 37bd518c835b9d |
| 三人长协商，9f12d285b | 4/6 | 4/10 | 十封入箱、十封出箱。卡旁可查三人全部原信，结尾逐人状态正确。仍重复问薪资及值班，提出约面时段但没有实际约面卡。 | 397f456b32ee83 |

原始截图、完整对话、邮箱原件与数据库对应记录保存在测试所有者的私有验收包。重复运行使用独立账号；比较时保留每次独立评分。
