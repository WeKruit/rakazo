# Candidate replying from a new address

**CASE.1 passed through the product API, Claude Agent SDK, Graphile worker and isolated PostgreSQL with an internal mailbox.** A Codex reviewer operated the local model endpoint and checked the recruiter’s two distinct decisions, both roles’ actual histories, the outgoing envelope and the mailbox receipt. This run used no paid model or external delivery.

Two separate saved candidates named Alex Rivera belonged to Controls Engineer and Quality Lead, each with a distinct email and profile. A third address sent a signed message expressing interest. The inbound webhook woke zero roles. On the recruiter's request, Kruit read the original through the account’s authorized mailbox connection. The choice displayed the two saved addresses and roles alongside the new sender and original subject. Choosing Quality Lead admitted that one original to that role. Its candidate history returned the same sender, full body, provider message and thread. Controls Engineer returned an empty history for the new address.

Quality Lead drafted a reply asking for the résumé and phone number. Until the recruiter pressed Send, the mailbox contained just the incoming letter. The subsequent independent mailbox read found one reply, addressed exclusively to the new sender on the original thread. The product receipt retained the native approval ID and matched the actual delivered body. No outgoing message targeted either previously saved address.

| Evidence | Observed value |
| --- | --- |
| Recruiter request | cmx3tn9fn001bwmqieiulunnh |
| Incoming message and provider thread | e2da8765-574f-45c2-8872-805f018c9d59 and 0a57c314-b945-4bdc-9261-b06c760ff6a4 |
| Selected Quality Lead / excluded Controls Engineer | f7f5327e-213b-46b6-9bec-6a822a7f7e41 / 7643838c-a14c-4cea-afed-1d803d091e3a |
| Original native approval and mailbox receipt | toolu_8f9a884167da485ca0fe613e3dcf7938 and 32df95b5-3332-4bbb-b535-20900c7d58bb |

The earlier role-choice card passed just the selected title. Both roles then returned empty histories for the incoming address. Passing the provider ID directly on that build also failed. The corrected card binds a complete inbound email from the recruiter's authenticated account read to the existing role-selection transaction. The nine PostgreSQL tests cover identity, authorization, rejected reads, the source connector, missing originals, background wakes, and conflicting assignments. This evidence covers role assignment for the selected incoming message. Permanent aliases across candidates and live personal Gmail were outside this run.

Private originals under `/tmp/rakazo-rc16-identity/` include `existing-attached-choice-result.json`, `history-alex-mobile.json` and `account-mail-by-subject.json`. The successful run under `/tmp/rakazo-rc16-identity-fixed/` includes `main-conversation.json`, `resolve.json`, `account-read.json`, `pre-selection.json`, `human-choice.json`, `post-selection.json`, `selected-role-history.json`, `wrong-role-history.json`, `before-send-approval.json`, `reply-card.json`, `role-status-receipt.json`, `final.json`, `final-independent.json`, `verify.py`, `verification.json` and `db-gates.log`.

## 普通新租户使用平台外联邮箱

部署所有者负责分配邮箱，招聘者负责审批发出的邮件。以下流程适用于已经开通、尚未分配给其他租户、已接入平台外联服务的邮箱。分配接口只建立归属关系，服务商处的邮箱必须已经存在。[运维入口](../../../deploy/README.md#giving-an-onboarded-account-a-sending-mailbox)

如果库存没有已接入的可用邮箱，运营先在 Instantly 打开 **Email Accounts → Add or Buy Accounts → Connect Existing**，接入已拥有的邮箱。Google Workspace 选 Google 并逐个邮箱完成 OAuth；Microsoft 选 Microsoft，启用 SMTP 后逐个邮箱完成 OAuth；其他供应商选 IMAP/SMTP 并验证收信与发信配置。接入后核对邮箱地址、当前可用状态及归属，再执行分配。此流程无需购买新邮箱。[Instantly 官方连接说明](https://help.instantly.ai/en/articles/6222224-how-to-connect-your-email-accounts-to-instantly)

1. 请招聘者先完成产品开户。运营核实其登录邮箱和预期发件显示名，并在平台外联服务中核对可用邮箱、归属、状态及是否仍有其他租户的活跃活动使用它。
2. 使用部署所有者在目标环境的已登录会话，向 `POST /rpc/deployment/assignSendingMailbox` 提交下方 JSON。替换三个示例值。返回的 `mailbox` 应为目标邮箱，`userId` 应属于目标账号。普通新账号返回 `linkedRoles: 0` 合理，该字段是本次关联了多少历史活动。账号不存在时先核对登录邮箱；如提示归属冲突，选另一个已核实可用的邮箱。
3. 在招聘者账号的岗位里指定使用外联邮箱，请岗位检查发件身份。已有工具 `ensure_sender` 的 `read` 操作会核对服务商并首次保存此账号的分配，返回发件地址、显示名及状态。确认实际地址与分配一致，状态为 `active`。若报告正在配置、暂停或不可用，运营应核查该邮箱的服务商状态，再读一次。招聘者可先准备草稿。
4. 在目标岗位选一位合成候选人，请岗位发起首次邀请。在审批卡核对 From、To、正文和发送时间，再由招聘者批准。分配邮箱本身不会授权发送。活动已激活或邮件已排队时，只能报告该状态；用该候选人的实际发件记录确认发出。共享 stage 演练使用分配给测试账号的邮箱，所有测试收件人均须为内部 `@wekruit.com` 邮箱。
5. 用该合成候选人回复原邀请。在岗位 Inbox 打开收件原件，核对来源邮箱、实际发送人、服务商消息 ID 和原线程，确认其他岗位没有收到此原件。若含履历、联系方式或偏好，从对应候选人的本岗资料打开来源并核对。邀请以外的后续回信需要再次审批。若候选人另开主题且有多个可能岗位，先由 Kruit 判断原文，含糊时由招聘者选择归属。
6. 如果分配给了错误账号且邮箱尚未使用，部署所有者可调用 `POST /rpc/deployment/unassignSendingMailbox`，请求体只保留 `accountEmail` 和 `mailbox`。已经产生使用记录会拒绝撤销，以保护原租户通信历史。

```json
{"json":{"accountEmail":"tenant-owner@example.test","mailbox":"assigned-outreach@example.test","displayName":"Recruiter Name"}}
```

**隔离验收。** 发件身份、首邀/发送卡与等候状态三套测试共 90 项通过；本机 PostgreSQL 候选人来信套件 32 项通过，包含分配平台邮箱后尚无本地 sender 记录时第一封原线程回复仍能送入正确岗位，以及来信材料和审批的隔离。测试使用模拟服务商，未购买邮箱、未向外部发送；这些是分段回归结果。普通账号从创建到分配的正式 RPC 调用见[合成租户验收入口](../../../../infra/acceptance/simulated-customer.mjs)。

**同一新租户的完整隔离实测通过。** 运营通过正式接口建立普通账号，确认其无部署权限、初始无分配邮箱，再将模拟平台邮箱分给它。招聘者在自己的岗位下登记 Riley，SDK 建立活动并展示首邀审批卡。审批前模拟邮箱为空，批准后只有一封首邀。候选人对实际寄出的邮件作答；产品回调唤醒岗位，招聘者通过本岗 Inbox 按消息 ID 打开回信，读到的发送人、正文、线程与模拟邮箱一致。岗位随后保存了此原件的处置回执，三次岗位运行均完成。模型工具选择受控，网络服务均为本机模拟，本轮未测试真实供应商的可用性。

| 核对项 | 本轮合成回执 |
| --- | --- |
| 岗位 | `e05eabd6-5998-4fd5-8b69-5a2410525d26` |
| 招聘者审批卡 | `cmx7vhb8v0007v7qiymw745f4` |
| 实际首邀及收到的回信 | `96231102-cbfe-411e-9281-edb0aabdcf41` → `5e54f8fc-e618-4ba2-8d9b-f3346b8b1573` |
| 两封原件共同的线程 | `thread-96231102-cbfe-411e-9281-edb0aabdcf41` |
| 岗位来信处置 | `cmx7vhcn1000lv7qikz1ni9wy` |

复跑入口为 `infra/acceptance/product-candidate-correspondence.mjs --new-tenant`，使用已迁移的本机隔离 `product_role_*` 数据库、`NODE_ENV=test` 和 `LAUNCH_REPORT`。完整合成回执保存于 `/private/tmp/rk-newtenant-evidence.json`。
