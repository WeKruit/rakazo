# 换开源 harness 重做：评估（2026-11-30）

只读评估，没改代码。代码数字来自 rakazo `origin/stage` 75f900a（#2096 交接之后）和 headhunter-agent `main` 8855f55。

## 结论先说

- **难点不在 harness，在我们自己的产品面太大。** rakazo 后端加前端约 33 万行（不含测试），103 张表，前端调用约 70 个招聘接口、20 个会话接口、37 种事件。真正属于"薄层"的（岗位、候选人、搜索、外发、回信、约面）只占一部分。换哪个 harness，只要"接上现在的前端"，就要先把这份接口做一遍。
- **最贴合"Grokbot 已经跑通"的选择是 Claude Agent SDK**：它就是 Claude Code 的引擎，skills（SKILL.md）、AskUserQuestion、session 续跑都是原生的，Grokbot 里那套 skills 可以几乎原样搬。代价：每个 session 一个 CLI 子进程，要按容器/工作目录做租户隔离；只能用 Claude 模型；许可是 Anthropic 商业条款，不是开源许可。
- **推荐：不从零开始，做"换引擎、留数据和页面"的重做**，先用 1 周做一个只覆盖单岗位流程的原型（开岗位 → 前十个 → 外发卡 → 候选人回信 → 约面），接现有前端和数据库副本。原型过了再定是否全面切换；没过，就回到收尾 stage。全面切换约 6–8 周到能上线；收尾 stage 约 1–2 周到 gate 全绿，但代码量不会变小。

## 1 候选 harness

| harness | 成熟度 | 许可 | 原生能力（session / 工具 / skills / 卡片 / 后台） | 适合我们这层的程度 |
|---|---|---|---|---|
| **Claude Agent SDK**（TS/Python） | 高；Claude Code 同一引擎，官方有托管文档（Docker、Modal、K8s 示例） | Anthropic 商业条款（非开源许可，需确认是否接受） | session 按 id resume；`SessionStore` 适配器可存 Postgres（官方示例，一条记录一行 jsonb）；MCP 工具；**SKILL.md skills 原生**；AskUserQuestion / 批准走 `canUseTool` 挂起到回调返回；后台任务要自己用队列 | **最高**。Grokbot = Claude Code + skills，这里是同一套。要点：每个 session 一个 `claude` 子进程，有自己的目录和 shell，多租户要每账户独立目录/容器；冷启动和内存成本要实测；只能用 Claude（可走 Bedrock/Vertex） |
| **OpenAI Agents SDK**（JS/Python） | 中高；更新快，API 偶有变动 | MIT | session 接口自己实现存 Postgres；工具和 MCP；**卡片 = interruptions**，`RunState` 可序列化存库，之后 `RunState.fromString` 续跑，很适合 web 后端；handoff 多 agent；**没有原生 SKILL.md 加载**（要自己把 skill 文件读进指令，量很小）；后台任务自己做 | **高**。进程内跑，没有子进程，多租户最简单；模型不锁定。缺 skills 的原生选择逻辑 |
| **Pi**（现在用的） | Pi 1.0 已 GA；`pi-durable` 仍是实验包，API 随时变 | MIT | 我们锁在 0.87.1，只用了内存里的 Agent；session/持久化、卡片、队列都是我们自己写在上面的 | 就是现状。问题不是 Pi，是我们在 Pi 上面又写了一层（`agent-session/` 1.6 万行、run 投影、事件表） |
| **Mastra** | 中；功能全、版本迭代很快 | 核心 Apache-2.0，`ee/` 部分是企业许可 | agent、memory（含 Postgres）、workflow suspend/resume、MCP、自带 server | 中。东西全，但观点重、有自己的一套 memory/workflow，容易又变成"框架里再造一层" |
| **LangGraph JS** | 高；生产用户多 | MIT | Postgres checkpointer、`interrupt()` 人工介入 | 低。图/节点建模会把招聘变成固定流程，违反"skills 不是流水线"；有人报告改名节点后挂起的 interrupt 丢失 |
| Vercel AI SDK | 高 | Apache-2.0 | 只给模型循环和流式 UI，session、卡片、后台都要自己做 | 低；等于又自己写 harness |
| Hermes（Nous） | — | MIT | 单用户 Python 应用，数据存本地文件 | 不适合（11-11 已评过） |

## 2 现在的前端到底接什么

前端（`apps/web`）通过 oRPC 合约 `packages/contracts/src/rpc.ts` 调后端，三条流：

- **会话**：`threads.get / messages / subscribe / send / answer / stop / markRead …`（约 20 个）。`threads.subscribe` 是按 `seq` 游标续传的事件流，事件类型 37 种（`contracts/src/events.ts`），前端用 `core/thread-reducer.ts` 折叠。发送带 `clientNonce` 防重。
- **卡片**：消息里的 `ask` / `card` / `role_link` 块。按卡走 `threads.answer`，服务端把答案交给挂起的那次工具调用（等同 AskUserQuestion 回到那次调用）。卡能不能按，现在部分还是前端按 `runs.status` 推算。
- **侧栏 / 账户**：`spaces.bootstrap`、`spaces.subscribe`（bot 状态流），`recruiting.overview`（流）。
- **招聘数据**：`recruiting.*` 约 70 个（`getWorkspace`、`roleCandidates`、`calibrationRound`、`correspondence`、`schedulingPlans`、`globalInbox`、`contacts`、`crmData`、`createRole`、`setCandidateShortlist` …）。页面直接调业务服务，不经模型。
- **模型**：一个会话 = 一个 thread，属于一个 bot（Main/Sourcer/Outreach/Scheduling 四个 bot 还在，但按规则对外只有一个助手）；招聘会话通过 `recruiting.roleId` 绑岗位。

**换任何 harness 都要写的适配层**（和选哪个无关）：
1. 新的会话路由，实现上面 `threads.*` 的子集，把 harness 的流（Agent SDK 的消息流 / OpenAI 的 run 事件）翻译成我们的 6–8 种核心事件（`thread.message.created/updated`、`thread.ask`、`run.started/completed/failed`、`thread.progress`、`recruiting.changed`），写进一张事件表供游标续传。约 2–4 千行。
2. 卡片：harness 挂起（`canUseTool` / interruption）→ 写一个 `ask` 块，状态由服务端写（open/answered/closed）；`threads.answer` → 回调返回 / `RunState` 批准后续跑。
3. `recruiting.*` 读写接口基本不动，直接复用现有业务服务（它们不依赖 harness）。
4. 每个 Agent SDK 方案额外要做：子进程池、每账户工作目录、`SessionStore` 存 Postgres。

## 3 能留什么，扔什么

| 部分 | 现状 | 处理 |
|---|---|---|
| 招聘数据表（约 35 张 `Recruiting*`）+ 账户/组织/成员/RLS | 已在 Postgres，RLS 刚做完 | **留** |
| 外部服务（Exa 搜索、FullEnrich 等查邮箱、Instantly、Gmail、Google Calendar） | 都是 MCP 服务地址（`db/src/recruiting-bootstrap.ts`） | **留**；所有候选 harness 都原生支持 MCP |
| 招聘业务代码（`db/recruiting.ts` 7.9k 行、`adapters/recruiting-*.ts`、`judge.ts`（Jev）、回信/发送/约面） | 约 4.3 万行；大部分和 harness 无关，但工具定义层和 Pi 工具形状绑在一起 | **大部分留**，包成一个 MCP 服务或 SDK 工具；顺手砍掉只为旧 harness 存在的部分 |
| skills（`core/recruiting-defaults.ts` 9 个招聘 skill + 4 个 bot 指令） | 写在代码字符串里 | **留**，改成 SKILL.md 文件；Grokbot 原版 skills 也可以直接拿来对照 |
| 前端招聘页（29k 行）+ 会话页（17k 行） | 能用 | **留**，靠第 2 节的适配层；前端推算卡状态那几处顺便删 |
| 模拟招聘方 + 107 条期望 + 旅程 | `infra/acceptance/`、`expectations-journeys.md` | **留**，是验收标准，换引擎后照跑 |
| Agent 运行层（`adapters/agent-session/` 1.6 万行、run 投影、`ConversationSession/SessionEntry/Run/Event/ChildJob` 等表、59 个内置工具、多 agent 委派） | 问题主要出在这里 | **扔**，由 harness 原生替代 |
| 电脑沙盒、浏览器、Composio、语音、计费、看板等（约 9k 行，已批准删） | 没删完 | **扔** |
| 手机 App（33k 行）、桌面端 | 跟同一合约 | 先**暂停**，Web 稳定后再接 |
| headhunter-agent 仓库（Next.js CRM + Supabase） | 早期 CRM 后端；生产用的是 rakazo | 不作为新基础，只参考 |

## 4 工作量对比（按 Claude 线程写代码、维护者只验收计）

| 选项 | 到单岗位流程跑通 | 到能上线（回信、约面、多账户、额度、隔离） | 主要风险 |
|---|---|---|---|
| **A. 收尾现在的 stage** | — | **1–2 周**：先修 staging（迁移死锁，`prisma migrate resolve` 后安静部署），按模块跑 gate，逐个修 | 代码量不变（33 万行、10k 测试）；同类漂移还会来；多 agent 的重量还在 |
| **B. Claude Agent SDK 新后端 + 现有前端 + 现有数据** | **1 周原型** | **6–8 周** | 子进程托管成本和冷启动；只能用 Claude；非开源许可；迁移期两套并行 |
| C. OpenAI Agents SDK 新后端 | 1–1.5 周原型 | 7–9 周 | skills 要自己加载；工具调用行为和 Claude Code 不同，Grokbot 的 skills 要重新调 |
| D. Mastra | 1.5 周 | 7–10 周 | 框架自带 memory/workflow，容易再造层；版本变化快 |
| E. LangGraph | 2 周 | 8–10 周以上 | 会变成固定流程，与原则相反 |
| F. 从零重写（连前端） | 2 周 | 10–14 周 | 前端 4.6 万行要重做，最慢 |

估算依据：适配层 2–4 千行；招聘业务和 MCP 连接器直接复用；最大的不确定是回信和约面的边角情况（现有 107 条期望里大部分在这两块）。这些数字是判断，不是实测。

## 5 建议

1. **先做 B 的 1 周原型**，不动 stage：新建一个精简的后端 app，用 Claude Agent SDK，接现有前端的会话接口子集和现有数据库（staging 副本），招聘工具用现有业务代码包成一个 MCP 服务，skills 用 Grokbot 那套 SKILL.md。验收就跑单岗位旅程：开岗位 → 前十个 → 外发卡（确认后才发）→ 候选人回信 → 约面。
2. **原型期间 stage 冻结**，只修 staging 部署本身，不再加功能。
3. **一周后按结果二选一**：原型旅程过了，用 6–8 周切过去，旧运行层整块删；没过，就回到 A，在 stage 上收尾。

取舍要说清楚：
- B 赢在"和 Grokbot 是同一个东西"，skills 和行为可以直接对照，自己写的东西最少；输在托管方式（每个会话一个进程）和模型锁定。
- 如果要模型可换、托管最简单，选 C，但 skills 和行为要重新调。
- 留在 stage（A）最快见到全绿，但它留下了导致反复出问题的那层自建运行层；它不是"薄层"。

## 参考

- Claude Agent SDK：[Hosting](https://code.claude.com/docs/en/agent-sdk/hosting)、[Session storage](https://code.claude.com/docs/en/agent-sdk/session-storage)、[User input / approvals](https://code.claude.com/docs/en/agent-sdk/user-input)
- OpenAI Agents SDK JS：[Human in the loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop)、[Sessions](https://openai.github.io/openai-agents-js/guides/sessions)
- Mastra：[Suspend and resume](https://mastra.ai/docs/workflows/suspend-and-resume)、[GitHub](https://github.com/mastra-ai/mastra)
- LangGraph JS：[Interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts)、[Checkpointers](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)
- Pi：[Pi Durable README](https://raw.githubusercontent.com/earendil-works/pi/main/packages/durable/README.md)、[Cloudflare PiHarness](https://developers.cloudflare.com/agents/harnesses/pi/)
- 本仓库：`packages/contracts/src/rpc.ts`、`events.ts`；`docs/wekruit/handoff-2026-11-30/README.md`；`/mnt/project-files/kruit/harness-audit-20261128/behaviour-20261129/16-frontend-connection.md`
