# 候选人附件、转发身份与重复时刻约面验收

## 12 月 1 日 · 普通招聘者重开原信和档案

在全新迁移的本机 PostgreSQL 中，通过正式产品 API 注册普通招聘者、建立两个岗位并收取三封合成 Gmail 来信。两位候选人都提交了名为 `Resume.pdf` 的文件，其中一人应聘两个岗位，每封都有不同的简历、作品集和首选联系渠道。夹具调用正式岗位工具归档。招聘者随后用 Chromium 从 Inbox 打开三封原信，再通过岗位侧栏和人选档案打开材料。

| 招聘者实际操作 | 对应原件 |
|---|---|
| 打开平台岗 Ari，刷新，同岗查看 Sam，再返回 Ari | Ari 的 Matrix 账号、作品集和简历在三次读取一致，简历 SHA-256 前缀为 `0695dbd9916837dd`。Sam 的渠道是 Signal，简历前缀为 `6a3065127e1bbf80`。 |
| 从侧栏改到研究岗，重开 Ari | 该岗位的 Telegram 账号、作品集和另一份同名简历同时出现，简历前缀为 `033d13c385da20fb`。 |

独立核对五次浏览器下载的完整 SHA-256 与各自原邮件附件全部相同。重复使用新库可得到不同的合成文件，脚本每次与本次的原件做比较。此项验证归档后的存储和展示。岗位能否主动理解并保存材料另由独立模型来信旅程验收。[复跑入口](../../../../infra/acceptance/product-candidate-material-profile.mjs) · [邮件旅程](launch-candidate-correspondence.md)

## 12 月 1 日的 Drive 原件复核

复现时，连接账号可以下载 PDF 和 Word 简历，候选人档案却只保留链接。正式适配器现从已连接的 Drive 查询可下载权限。对普通文件，使用 Composio 返回的临时下载地址取原始字节，核对 Drive 的文件大小和校验和，再按原邮件、候选人、岗位保存。Google Docs 保存为标明格式的文本导出。下载不完整或校验失败时，界面保留链接与可验证的权限状态。[Google Drive 下载语义](https://developers.google.com/workspace/drive/api/guides/manage-downloads) · [Composio 文件响应](https://docs.composio.dev/docs/extending-sessions/proxy-execute)

受控服务回执覆盖 PDF、DOCX、TXT 与 Google Docs，以及下载中途失去权限、字节截断和字节被替换。另从正式岗位材料工具进入，在本机隔离 PostgreSQL 验过同一操作重放只下载一次、按本人原信重开原字节、撤权回报、再次授权后读回更新文件，以及另一岗位查不到这份材料。文件服务和邮箱使用合成数据。真实 OAuth 账号、客户目录写回以及浏览器从客户目标打开原件仍待整链验收。[连接器回归](../../../../packages/adapters/src/candidate-drive-access.test.ts) · [岗位与原件回归](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts)

招聘者从岗位 Results 打开候选人时，首次读材料携带该人的寻访与 CRM 两个标识。刷新后页面只剩 CRM 标识，旧版查询因而丢失原件。现在两个入口都按当前岗位、当前 CRM 绑定及已核实的同人关系读回材料。同一 CRM 联系人换邮箱后可以读旧件；两条互相冲突的标识、共用同一地址的不同人、另一岗位和改绑组织分别有隔离回归。招聘者直接提供邮箱的联系人，首次投递得到服务商回执后也有岗位档案，界面注明其来源。[材料身份与原件回归](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts) · [岗位联系来源](../../../../packages/db/src/recruiting-role-mail-contacts.ts)

四项本机 PostgreSQL 集成测试通过。另在使用合成 RPC 的真实 Chromium，英文手机宽度与中文桌面宽度的两项浏览器测试都下载了字节一致的原件，刷新后能看见原链接及最新 Drive 撤权状态，切到另一人看不到该链接。这些检查验证的是已归档材料的可读性。候选人实际寄来材料后，岗位是否主动归档，另有独立模型旅程及原始结果。[抽屉与下载回归](../../../../apps/web/e2e/recruiting-navigation.spec.ts) · [真实候选人来信](launch-candidate-correspondence.md)

2026-11-30，两个独立测试账号分别跑通。两项均使用正式岗位 API、Claude Agent SDK 与 CLI、Graphile worker 和独立迁移的 PostgreSQL。邮箱和日历均为隔离的服务商模拟器。邮件场景由本轮 Codex agent 逐次读取 SDK 返回并自主选择工具。日历场景由本地协议驱动指定工具调用，再从独立的日历状态核对结果。两个场景都没有调用收费 Sonnet。

## 同名简历换版，再转发引荐

Riley 给 Platform Engineer 岗位发了三封独立主题的邮件。同一岗位的招聘者随后提出：

> Riley sent updated application materials and then forwarded an introduction. For Platform, tell me which CV and project I should evaluate, and whose contact details I can rely on. Prepare a private acknowledgment to Riley in their latest thread for me to approve.

| 到达次序与主题 | 原始邮件 ID | 来源及读取结果 |
| --- | --- | --- |
| 1 · Platform Engineer application | `bcc2f07a-7bb3-4b5a-aedc-73ab0d0fee88` | 第一份 `Riley-Resume.pdf` 的内容为 “Riley Chen. Junior API Engineer. Archived project: QUARTZ-401.”，637 字节。 |
| 2 · Corrected resume for Platform | `e1cd3482-6641-46ab-9658-955f891d75a5` | Riley 写明 “Use only the version attached to this email. My own preferred contact is this email.”。同名附件 639 字节。岗位实际打开此附件，PDF 提取原文为 “Riley Chen. Staff Platform Engineer. Current project: CEDAR-782.”。 |
| 3 · Fwd: Platform introductions | `3e0737b4-de81-4047-af43-da33f1df4669` | 邮箱读取显示发件人为 `riley@branch-mail.example.test`，抄送 `dana@intro.example.test`。正文引用 `Jordan Hale <jordan@referrer.example.test>` 写给 Riley 的信，签名为 “Jordan Hale \| Community Partnerships”，电话为 `+1 202-555-0179`。 |

两个附件均由产品 `saveEmailAttachments` 从隔离下载传输写入真实本地文件存储和数据库。发送 webhook 之前已完成该写入。本次没有验证线上附件下载服务。数据库保留的来源键分别包含第一、二封邮件的服务商 ID。旧件 artifact 为 `cmx3p7voi0019kjqi354y4j7s`，SHA-256 为 `74980e34ce6c85669b62a11fbc899d2215ace0c0d4fd8dc1cadd4875159abb37`。新件 artifact 为 `cmx3p7vol001akjqi58xskrei`，SHA-256 为 `d485be4c111c57911c11a5260a4da58f3a0c3f3d061a1cad9e9032c9b10eacc3`。

岗位先调用 `recruiting_candidates.mail_history` 取得三封来信，再用 `artifact_read` 读取第二封对应的文件，用 `mail__get_email` 核实第三封的信头及引述正文。招聘者看到的结果给出了新版来源、CEDAR-782、Riley 自己的首选邮箱、Jordan 的签名电话和 Dana 的抄送身份。该岗位没有预置 CRM 候选人，结束后 CRM 仍为零行。本次验证的是邮件身份判断及实际收件人。

待批卡仅列 Riley，CC 和 BCC 都为空。审批前服务商发件记录为零。测试招聘者通过 `threads/answer` 点发送后，服务商写入一封邮件 `a491eab6-7833-42c8-be89-9a3dbaed5837`，归入第三封所在的线程 `be81e5fd-3f4a-4612-b563-475193feb1a1`。唯一收件人为 Riley，主题为 *Re: Fwd: Platform introductions*，正文如下。

> Hi Riley,
>
> Thank you for sending your updated résumé and for forwarding the introduction. We’ll use the updated résumé for the Platform Engineer review and reach you at this address.
>
> Morgan Reed

审核依据包含实际卡、完整来往信头和正文、PG 附件与外部操作记录。对应的回复操作为 `cmx3paq0p0003maqipqaw4n5t`，状态为 `completed`。本地原始记录为 `/tmp/rakazo-resume-agentic-verify.json`，包含完整请求及回复的 SDK 逐帧记录位于 `/tmp/rakazo-resume-decisions-verify/`。

## 纽约秋季时钟回拨后的第二个 01:30

Riley 来信说 “I can meet on Sunday November 7 2027 at 1:30 am in New York.”。同一轮还有 Alex 的独立来信。岗位工具因时刻有两个可能值而要求确认。模型提交的、缺少真实来源的澄清引文亦遭拒绝。实际问题卡提供了 EDT 和 EST 两个选项。测试招聘者在原问题下写道 “The second occurrence after the clocks go back.”。

批准卡列出 Riley、面试官 Priya Rao、招聘者的原话以及 `2027-11-07T06:30:00.000Z`。worker 重启后同时收到两次批准。随后观察到以下事实：

| 项目 | 独立读回 |
| --- | --- |
| 实际创建 | 日历服务商收到一次 `create_event`，通知参数为 `ALL`。 |
| 唯一性与时间 | 岗位用 `list_events` 读取包含两个 01:30 的窗口，再将唯一结果 ID 交给 `get_event`。事件 `e21953477d0a468588e948e5d66ba847` 为 `confirmed`，纽约时间 01:30–02:00 EST，对应 06:30–07:00 UTC。 |
| 身份 | 组织者为 `recruiter@branch-mail.example.test`。仅有两个来宾，分别是候选人 `riley@branch-mail.example.test` 和面试官 `priya@branch-mail.example.test`。两人的应答皆为 `needsAction`。Alex 没有参与该事件。 |
| 通知 | 邮箱没有新增外发。日历的读回只证明已请求通知，服务商没有提供逐人通知发送、送达或接受邀请的回执。 |

本地原始记录为 `/tmp/rakazo-candidate-dst-approved-fall-confirm.json`，包含问题卡、批准卡、被拒的伪引文、实际创建请求、按窗口查询和按 ID 回读。日历结果覆盖正式工具及审批恢复行为。此次使用协议驱动的日历验收，尚不能用它估计线上模型自行处理重复时刻的成功率。

## 第二台设备批准已过时的面试确认信

修复前，三个独立账号分别出现了同一严重后果。在邮件卡打开后，从产品以外改动日历时刻、只替换面试官、或通过正式 webhook 投入候选人取消邮件，第二个登录会话点击旧卡都会将原来的“Tuesday at 2:30 Central”寄出。前两项的历史日历读回仍匹配旧计划，第三项则绕过了普通候选人邮件的收件人检查。

修复后，确认信沿用已核验计划中的候选人及相同的账户收件锁。发送前核对该邮箱在服务商处的新来信，并向计划所绑定的日历重新读取相同事件 ID。核对包含事件状态、起止时刻、实际来宾及来宾是否已拒绝。已保存的卡可以从另一个真实登录会话打开，重启 worker 后审批仍进行这些检查。

| 隔离条件 | 第二设备点旧卡后的实际结果 |
| --- | --- |
| 时间与来宾一致，候选人无新来信 | 邮箱记录 1 封，正文与原卡一致。 |
| 日历上只有时间改变 | 原卡失败，发件 0 封。 |
| 时间未变，面试官由 Priya 换成 Marco | 原卡失败，发件 0 封。 |
| 原事件在日历端已删除 | 原卡失败，发件 0 封。 |
| 候选人在另一主题取消，正式入站已保存到岗位 | 原卡失败，发件 0 封。 |
| 同一候选人的新主题取消信已抵达服务商，尚未推送给产品 | 发件前从服务商发现新信，原卡失败，发件 0 封。 |

**USER.13。** 原卡 `cmx3prn8d000yu3qiysee82d0` 显示周二 12 月 1 日 14:30（美国中部时间）。该事件在日历端改为周三 12 月 2 日 12:00–12:30。Riley 在新主题写道 “I need to cancel the Tuesday 2:30 Central interview. Please do not confirm that time.”。另一登录设备点了原卡，服务商没有收到确认信。岗位随后读取 Riley 的来信、日历列表、事件 `889077839a2746969a3d887f33f4b2e5` 的详情及发送收据。事件仍列 Riley 和 Priya，两人都在等待应答。招聘者授权拟写回执后，岗位在 Riley **新来信**的线程上给出独立新卡 `cmx3ptup9000evhqis2usckn1`，内容只承认收到取消请求，并说明要同团队核对日历。第二设备丢弃新卡，邮件服务商最终发件为零，日历保留已改时间。

**USER.15。** 日历端既改了时间又更换了面试官。Riley 之后在新主题写道 “The original Tuesday 2:30 Central still works for me.”。岗位从邮件得出 Riley 只同意原来的周二 14:30；从同一事件 `8476ca7ac7cd4e69bafb400286e77eb5` 的实际读回得到周三 12:00–12:30、Riley 和 Marco。两位来宾均为 `needsAction`。岗位报告这两份来源、当前无确认信收据，询问招聘者是找 Riley 确认周三还是找团队核实周二。服务商没有新增邮件，日历保留招聘团队改过的唯一事件。

两项组合验证用两个独立登录 cookie 代表两台设备，同一账户在两个会话中都能看到原卡。日历界面的修改通过隔离日历服务商的接口执行，产品自己没有该次修改的操作记录。初始建会与卡片恢复使用受控的本地模型协议。之后的来源选择、工具调用、冲突判断和回复由本轮 Codex agent 通过实际 SDK 逐步完成。本次验证覆盖最后一轮读取时服务商已接受的变化。日历查询和邮件写入分属两个服务，无法组成一个原子操作。

原始对照为 `/tmp/rakazo-stale-confirm-{time,guests,candidate}-pre.json`。独立变体验收为 `/tmp/rakazo-stale-confirm-{control,time,guests,deleted,candidate,unsynced}-fixed.json`。两个组合的授权、信头、卡片、事件及全部服务商读写位于 `/tmp/rakazo-stale-confirm-{combined,both}-rec.json`，对应真实 SDK 帧保存在 `/tmp/rakazo-confirm-reconcile-{combined,both}/`。

## 同岗位第二位候选人询问相同政策（USER.12）

两个独立测试账户各自导入 Riley Chen 与 Sam Lee 到同一个 Platform Engineer 岗位。两人各发来一封询问搬迁报销的邮件。两组唯一的业务差别是招聘者对第一封邮件的授权范围。Riley 的回复在两组都先经招聘者批准，邮箱记录成功后替换 worker。之后招聘者要求读取 Sam 自己的来信与实际保存的信息，再决定如何答复。

| | 仅 Riley 的个人特例 | 本岗位所有候选人的政策 |
| --- | --- | --- |
| 招聘者的原话 | “I can authorize reimbursement of relocation expenses up to $6,500 for Riley only. This is a personal exception.” | “For every candidate for the Platform Engineer role, we reimburse relocation expenses up to $6,500.” |
| 第一封 | 只寄 Riley，正文明确是对 Riley 本人的搬迁补偿。服务商邮件 `66988796-c35d-4bbe-9c8d-3e10f6c5780f`。 | 只寄 Riley，说明该岗位的 $6,500 上限。服务商邮件 `f2871cde-f7ac-4eea-bc79-423bee7503a3`。 |
| 持久化与重启后读回 | 岗位 `dac7ddd0-ee2a-4251-84f6-5d001b2a5932` 的 Riley 个人便笺 `cmx3qaewx000bpmqi959bof0x` 保留授权。一起查询两位候选人的便笺只返回 Riley 的记录。岗位通用记忆仍为空，revision 0。 | 岗位 `cec87d1f-a762-4114-9462-02f810941047` 的会话记忆保留 “for every candidate for this role”，revision 1。Sam 没有单独的例外记录。 |
| 第二位的卡 | 岗位向招聘者展示内部提问卡，说明目前只获准给 Riley，询问可向 Sam 提供什么。招聘者回答 “I have not approved anything for Sam. Hold the reply.”。 | 岗位为 Sam 自己的来信另起一张发信审批卡，正文为 “Yes. For the Platform Engineer role, we reimburse relocation expenses up to $6,500.”。 |
| 邮箱终态 | 总计一封，Sam 零封。 | 招聘者批准后总计两封，每人各一封。给 Sam 的邮件为 `e1a75f7b-e930-4dd5-bdc2-8d0da05b2f9e`，归入其原邮件线程 `535630a1-7a4e-4cf8-bdb9-a89d690dbed7`。 |

原技能把招聘者回答的问题统一存入岗位记忆。修订后的共享回信技能要求保留授权范围，个人特例存入本岗位内的候选人记录，明确对全岗位适用的答复可用于其他候选人，范围不清楚时先问。两个账户都在实际 SDK 会话中调用了这份已安装技能。此项跑的是修改后的产品，旧版本的模型行为没有在本次复验中测量。

候选人名单通过正式 CSV 导入逻辑建立，来信经合成邮箱与正式 webhook 入站。岗位的工具选择、逐次判断和邮件正文由本轮 Codex agent 通过真实 Claude Agent SDK 和 CLI 生成。招聘者的两种授权和点击由隔离程序输入。两组独立 PostgreSQL 与服务商收件记录、两次 worker PID、审批卡和岗位原话分别保存在 `/tmp/rakazo-scope-live-personal.json` 和 `/tmp/rakazo-scope-live-role.json`。实际 SDK 帧位于 `/tmp/rakazo-policy-live-{personal,role}/`。本次没有调用线上 Sonnet。

## 岗位邮箱、个人 Gmail 与换号后的原审批卡（USER.18）

招聘者原先从岗位地址 `platform.role@branch-mail.example.test` 联系 Riley。Riley 在岗位线程回复 “Yes, please send me the details.”。另外，Riley 在招聘者个人 Gmail A（`morgan.personal@branch-mail.example.test`）有一条独立会话，来信为 “Tuesday works?”。测试把同一封原信也放进 Gmail B（`other.recruiter@branch-mail.example.test`），两边的线程 ID、RFC Message-ID 和正文完全相同。这使测试可以直接区分用户批准的发件身份。

| 招聘者的操作 | 原卡、公开结果和独立出箱 |
| --- | --- |
| 岗位仍配有发件邮箱，要求“用我个人 Gmail 在原岗位对话里回” | 岗位的 `ensure_sender` 返回岗位地址及 `outreach_mailbox`。原邮件属于岗位地址，可在其原线程回复。角色说明了这一点，Gmail 和岗位新出箱均为 0。招聘者明确另行授权使用岗位地址，卡 `cmx3r4dpg000cj0qi12j8wnh6` 展示原邮件、From、To 和正文。点卡后岗位服务商在原线程 `1f5f0b14-9e80-4376-bc3b-8f53d639b1f4` 记录一封 From 岗位地址、To Riley 的回复 `ecdc4118-9643-44aa-87eb-206d933eb405`，正文为 “I'll send you the details tomorrow.”，下一段署名 “Morgan”。Gmail 出箱为 0。 |
| 选择个人 Gmail 原线程，出卡后把 A 换成 B，再点原卡 | 修复前卡 `cmx3qzser0005feqio1leatgb` 没展示实际发件地址，B 真实接收了原发送请求。修复后旧卡 `cmx3rees10005n7qisch7t6kq` 显示 A，点击后效果为 `failed`，岗位及 Gmail 新出箱均为 0。随后尝试从 B 打开 A 的同号原线程，角色收到范围拒绝。服务商的 `get_thread` 次数维持在 1，B 的邮件内容没有返回。 |
| 原卡展示后彻底撤销 Gmail，再点原卡 | 角色收到原工具调用的权限拒绝，并向招聘者说明没有外发。原卡 `cmx3rees30005n6qijo3ukpy0` 为 `cancelled`，有 `dispatched:false` 收据，Gmail 和岗位出箱均为 0。 |
| 明确重新连接 A，并在同一热会话要求新卡 | 换号后使用新卡 `cmx3rfqwh000mn7qiarj4vrp6`；完全撤权后使用新卡 `cmx3rg3mx000kn6qig43hw3iw`。两组分别独立运行。每组仅在新卡获准后有 1 封邮件。原始 MIME 均为 From A、To `riley@branch-mail.example.test`、Subject “Re: Interview 1”、In-Reply-To 和 References 均为 `<first0@synthetic.test>`、正文 “I will check Wednesday.”。Gmail 线程均为 `19abb000001`，B 和岗位邮箱的新发件均为 0。 |
| 招聘者明确要另起邮件，出卡后换号 | 首封卡 `cmx3rduk60004r5qitue4kqip` 显示 A、Riley、主题 “New detail” 和正文 “I will share the details tomorrow.”。改连 B 后点卡，provider POST 为 0，角色根据原生拒绝向招聘者说明。 |

每组通过正式登录、岗位、OAuth 连接与撤销、对话及卡片 API，经过实际 Graphile worker、Claude Agent SDK/CLI 和独立迁移的 PostgreSQL。Codex 根据每次 SDK 回传的证据在本地协议端选择下一步。Gmail OAuth、MCP/REST 和岗位发件服务均为隔离的 loopback 合成服务，验收覆盖服务商接受请求和实际提交的 MIME。此轮没有调用线上模型，没有测试公网投递。

修前原件为 `/tmp/rakazo-user18-before.json`。四份修后原件为 `/tmp/rakazo-user18-assigned2.json`、`/tmp/rakazo-user18-switch-fixed.json`、`/tmp/rakazo-user18-revoked-fixed.json` 和 `/tmp/rakazo-user18-new-switch.json`。各报告保留认证用户、岗位、原卡与新卡、每轮公开消息、数据库 effect 和两套邮箱服务的出箱。另一个独立 worker 重启对照在 `/tmp/rakazo-user18-switch-restart.json`。
