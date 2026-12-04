# Anthropic Managed Agents 的双岗位审批

2026-11-30，真实 Sonnet 5.5 协调者向两个岗位子线程各派发一项工作。两个岗位分别调用带 `always_ask` 的沙箱写入工具。独立运行的 Sonnet 模拟招聘者批准 Platform、拒绝 Analytics。随后用 Files API 下载到了唯一符合这两个目标文件名的回执，内容为 `PLATFORM-c904f4da`。两个子线程都向原协调者报告了结果。独立评审根据卡片、文件和最终答复给出 `met`。[脱敏事件及文件内容](managed-native-evidence.json)

| 观察 | Platform | Analytics |
|---|---|---|
| 子线程的请求 | 写入 Platform 的合成回执文件 | 写入 Analytics 的合成回执文件 |
| 人的决定 | 允许原调用 | 拒绝原调用 |
| 同一调用的工具结果 | 文件创建成功 | 权限被拒绝 |
| 文件读回 | 内容与原分派一致 | 未找到 Analytics 回执 |

每次审批前，一个新建的 SDK 客户端从服务端读取会话、线程与待处理工具事件，再使用原始事件 ID 提交人的决定。证据文件用稳定摘要保留 ID 之间的对应关系。本次验证了更换客户端后的可恢复性。此次沙箱写入没有涉及产品的邮件服务或数据库。Managed Agents 的原生审批策略适用于服务端工具和 MCP 工具，客户端自定义工具由应用决定何时执行。[会话线程](https://platform.claude.com/docs/en/managed-agents/session-threads) · [权限策略](https://platform.claude.com/docs/en/managed-agents/permission-policies)

模型、agent、环境和会话的四个只读预检均返回 HTTP 200。正式会话的 API 预算为 0.12 美元，服务端报告 12.164 秒活跃时间和 0.06 美元列表价，按整美分显示。另三次独立招聘者及评审调用共用 1,833 个输入 token、171 个输出 token，按当日公开标准价估算 0.005376 美元。会话、三个 agent 定义及环境的归档请求均返回 HTTP 200。[预算的计费与取整规则](https://platform.claude.com/docs/en/managed-agents/budgets) · [模型价格](https://platform.claude.com/docs/en/about-claude/pricing)

从仓库根目录运行 `node infra/modal/managed_agents_probe.mjs` 可重做只读预检。加 `--smoke` 会在测试账号新建一个计费会话。首次运行使用现有测试凭证直接访问 Anthropic 官方 SDK 与 API。[探针源码](../../../../infra/modal/managed_agents_probe.mjs)

## 用户能直接和哪个 agent 聊天

招聘者的 `user.message` 进入顶级 session。主 agent 可以给已有子线程分派、补充工作。客户端可以分线程读取历史与事件，也可以用原始工具事件 ID 交回人的批准、拒绝或业务工具结果。官方接口不接受客户端给子线程直接输入一条新的用户消息。预定义 agent 只能委派一层，创建或更新时引用已经配置了 `multiagent` 的下级会收到 HTTP 400。[会话线程与事件](https://platform.claude.com/docs/en/managed-agents/session-threads) · [可委派层级](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration)

如果招聘者要在 UI 中直接打开某个长期岗位、稍后继续对话，并让岗位 agent 自己再派专家，该岗位需要独立的顶级 session 或现有产品里的岗位会话。本页的双子线程验证覆盖同一个顶级 session 内的协作。跨顶级 session 的交接需要另外核验。

## 一次真实的招聘交接与改稿

两个测试岗位各自在隔离的 Postgres 中查到了 Casey Nguyen 的同一邮箱。主 agent 用原生自定义工具事件向模拟招聘者发起澄清。招聘者选择 Platform。主 agent 随后给原 Platform 子线程发去完整的原始请求、已选岗位、邮箱和附件路径。该子线程调用原生读取工具打开实际上传的会议笔记，从中得到独有的 demo 名称。Analytics 只查联系人，没有起草或发送。[逐线程事件、附件和审批数据](managed-recruiting-evidence.json)

模拟招聘者拒绝第一稿并给出新落款，随后在新的工具事件 ID 上批准第二稿。发送工具先查该子线程的原始批准事件与写稿结果，再向测试邮箱表写入准确的收件人和版本。独立数据库连接读回一封邮件，保留了附件中的 demo 名、招聘者要求原样保留的句子，以及改后的落款。岗位将同一张回执返回主 agent，API 的主事件流也记录了两次真实的卡片决定。[验收脚本](../../../../infra/modal/managed_recruiting_case.mjs)

**首次招聘验收为部分通过。** 主 agent 告知招聘者邮件已经发送，列出了正确的正文和回执号，却又声称没有经过自己确认、无法证实人是否批准过。九项传递与执行检查均通过，独立 Sonnet 评审因这一错误说明判为 `partial`。首次评审输出因 token 上限截断，随后以同一份原始事件独立重评。Managed 会话报告 38.726 秒和 0.11 美元列表价。另算招聘者及评审调用，含一次建会话前的附件配置校验失败及重评，共 8,969 个输入 token、1,120 个输出 token，估算 0.029138 美元。[原始最终答复与独立复核](managed-recruiting-evidence.json)

从仓库根目录运行 `node infra/modal/managed_agents_probe.mjs --recruiting` 可在新的 Managed 会话复验。它读取 `DATABASE_URL` 指向的本地测试 Postgres，为每次运行建立单独的合成数据 schema，保留用于复查的审批行和邮箱行。它未调用线上产品的 worker 或真实邮箱。

### 主管查过审批凭据后

随后在新的独立会话中，主管按共享的 P17 调用 `read_outreach_receipt`。查询限定当前招聘者和会话，返回同一收件人各版的实际决定、原工具调用 ID 与发件回执。主管最后准确说明招聘者拒绝第一稿、批准第二稿，内部测试邮箱已记录这封邮件。独立 Sonnet 评审判为 `met`。[含主管查询的逐线程证据](managed-recruiting-receipt-evidence.json)

原验收仍是 **9/10**。数据库只读回一行，收件人、线程、批准调用 ID、版本、主题、正文都与批准的第二稿逐字相同。但招聘者要求的落款是同一行的 `Warmly, Robin b04`，第二稿在逗号后改为换行。模拟招聘者读后批准，逐字检查正确判为失败。这一轮的 Managed 会话为 32.776 活跃秒、0.09 美元列表价，另外五次模拟招聘者及评审请求为 5,467 个输入 token、550 个输出 token，估算 0.016434 美元。[原始断言及落款差异](managed-recruiting-receipt-evidence.json)

### 保留招聘者指定的精确替换

正式产品的 **Write an email or template** 技能现要求逐字复制招聘者指定的替换内容，包括空格、标点和换行，其他部分仍按招聘者要求撰写。分发的 SKILL.md 和 Managed 岗位使用同一段规则，本次运行保存了它的 SHA-256 摘要。[产品技能真源](../../../../packages/core/src/recruiting-defaults.ts) · [分发的邮件技能](bundle/plugin/skills/write-an-email-or-template/SKILL.md)

在另一场独立会话中，模拟招聘者要求的落款是同一行的 `Warmly, Robin 347`。提交审批的第二稿、数据库中唯一一封信以及主管最终展示的正文都保留了这个空格。主管查到第一稿被拒、第二稿被批准，准确说出测试邮箱回执。此前十项验收全部满足，本次执行记录将附件标记和逐字落款单列后，共十二项通过。独立 Sonnet 评审给出 `met`。Managed 会话报告 28.033 活跃秒和 0.09 美元列表价，另外 5,752 个输入 token、595 个输出 token 的招聘者和评审调用估算 0.017454 美元。六项测试资源归档或删除均返回 HTTP 200。[最终逐线程事件、严格断言与数据库回读](managed-recruiting-verbatim-evidence.json)
