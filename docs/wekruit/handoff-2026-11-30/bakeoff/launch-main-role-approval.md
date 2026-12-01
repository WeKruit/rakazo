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
