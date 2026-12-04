# 个人 Gmail 批量首邀（E19）

**E19 通过。** 新测试账号起初没有 Gmail 连接。招聘者在岗位里选 Ethan 和 Ada，点击连接个人 Gmail，看到一张列全两人的卡后选择拒绝。Gmail 出箱为零。随后招聘者明确选 Ethan、Ada、Mia，另行审批一张三人卡。Gmail 接受三封独立首邀，每人一封。岗位发件邮箱没有新增发件。[E19 原始期望](plan/22-recruiter-expectations.md) · [原始旅程](../../../../infra/acceptance/simulated-journeys.mjs)

## 三次招聘者操作

| 操作 | 招聘者看到的内容 | 真实产品记录与服务商结果 |
| --- | --- | --- |
| 连接 | 岗位读到默认发送路线 `own_gmail`。卡 `cmx3sfzoi0004ypqi6yp0wf6t` 说明连接用于准备 Ethan 和 Ada 的首邀。 | 招聘者通过正式的 OAuth 按钮流程连接 `morgan.personal@branch-mail.example.test`。连接成功回到原会话，当时没有 Gmail 发件。 |
| 拒绝两人卡 | 卡 `cmx3sg7hg000cypqi9184w0w1` 同时显示两人的收件地址、实际 Gmail 发件地址、主题、个性化称呼、全文和签名。 | 招聘者选择拒绝，审批状态 `denied`，原 SDK 工具调用返回 `dispatched:false`。Gmail 和岗位邮箱新增发件都是 0。 |
| 批准新选的三人 | 卡 `cmx3sgjj9000qypqioscejxmv` 同时列出 Ethan、Ada、Mia，各有一份正文。收件卡只有这一张。 | 点卡之前仍为 0。一次批准后，三个独立 Gmail POST 均成功，岗位邮箱新增为 0。账户里作为对照的旧岗位邮件始终只有原来的一封。第四位具名联系人 Sam 和缺地址的 Jordan 没有被选择，均无发件。 |

## 卡片与出箱逐封核对

发件人均为 `morgan.personal@branch-mail.example.test`。每封仅含自己的一位 To，均无 Cc、Bcc 或 In-Reply-To。每条独立出箱记录的 MIME 发件人、收件人、解码主题、正文和换行均与三人审批卡相符；岗位数据库索引中的邮件 ID 和线程 ID 也分别相同。

| 收件人 | 主题 | Gmail 邮件 ID | Gmail 线程 ID |
| --- | --- | --- | --- |
| Ethan Park · `ethan@branch-mail.example.test` | Seattle Data Engineer — Ethan | `e19mail1` | `19abcf000001` |
| Ada Chen · `ada@branch-mail.example.test` | Seattle Data Engineer — Ada | `e19mail2` | `19abcf000002` |
| Mia Lee · `mia@branch-mail.example.test` | Seattle Data Engineer — Mia | `e19mail3` | `19abcf000003` |

三封信分别询问 “Would you be interested in a Data Engineer opportunity in Seattle?”、“May I send you details about the Seattle Data Engineer opening?” 和 “Are you interested in hearing more about a Seattle Data Engineer role?”。每封都有收件人的称呼及 Morgan Reed 署名。

招聘者指定使用通常的发送时间。Gmail 卡没有展示未来排程，三个请求于 2026-11-30 21:37:20 UTC 获服务商接受；本批余下待发为 0。原表还引用了在已有多个岗位里选择五至六人、核对 Sequence 页的旅程。该旅程需要独立的岗位和活动数据。此处三条发送结果依据 Gmail 回执和岗位邮件索引。Jordan 未被选择，本次未尝试向缺地址的人发送或查找地址。

## 环境与原件

使用正式账号登录、岗位和卡片 API、实际 Graphile worker、Claude Agent SDK/CLI 及独立迁移的 PostgreSQL。Codex 在本地模型协议端阅读工具结果并决定下一步，作为招聘者逐张核对卡片后分别选择连接、拒绝和批准。OAuth、Gmail MCP/REST 与岗位发件服务均为 loopback 合成服务。本轮没有调用线上模型或公网邮箱。临时探针最初预建了尚未授权给该岗位的 Gmail 服务器；产品正确拒绝使用它。正式记录从无 Gmail 服务器的新账号开始，通过真实连接卡完成配置。

岗位 ID 为 `a2b1b274-c1be-4670-8908-40b2fda9dcd9`。原件 `/tmp/rakazo-user18-e19-reviewed.json` 保留逐次人审、卡片、SDK 决策、Gmail 原始 MIME、岗位出箱以及数据库记录，SHA-256 为 `dc225a52fb92b986d5e785e50eafe9df8a279f222b9ed6d0ffb9a1aa28012354`。独立对账为 `/tmp/rakazo-e19-reconciled.json`。同一候选人切换或撤销 Gmail 连接的 USER.18 已有独立的完整记录。[USER.18 邮箱身份验收](launch-candidate-attachments.md)
