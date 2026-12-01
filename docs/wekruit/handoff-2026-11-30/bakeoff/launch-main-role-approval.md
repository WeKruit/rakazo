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
