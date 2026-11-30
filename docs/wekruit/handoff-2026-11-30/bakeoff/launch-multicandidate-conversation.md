# 三名候选人的多轮招聘对话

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
