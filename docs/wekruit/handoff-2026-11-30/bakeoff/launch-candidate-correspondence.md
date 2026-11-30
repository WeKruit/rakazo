# 候选人跨主题邮件验收

**通过。** 2026-11-30 于 Modal 测试沙箱 `sb-01M8PJXKA7XRZFFGY9PWZW2F9H` 验证。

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
