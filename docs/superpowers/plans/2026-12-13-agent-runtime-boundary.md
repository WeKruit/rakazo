# Agent 接口层：固定操作清单 + 可切换 SDK（2026-12-13）

**为什么：** 线程遇到 agent 行为问题时，会在 `claude-driver.ts` 里自己加机制（压掉回复、代发文字、定时重发、用拒绝工具让路），而 Claude Agent SDK 本来就有文档化的做法（缺口看板 K9，8 项）。维护者 12-13 要求：规则先在项目里定好；先定义 agent 接口层，大家都复用它；SDK 可以切换（OpenAI Agents SDK 作为第二个实现）。

**本次交付：**
1. 接口层类型：`packages/adapters/src/agent-session/runtime/contract.ts`，产品代码可以向 agent SDK 要求的操作就这么多，每个操作写明 Claude 和 OpenAI 对应的文档机制。
2. 规则：AGENTS.md 开发规范第 10 条。
3. 检查：`pnpm check:standard` 新增 `sdk-boundary`（SDK 只能在它自己的实现里被 import）、`sdk-doc`（改 agent 运行时的 PR 要附 `SDK-Doc:` 文档链接）、`runtime-contract`（改操作清单要附维护者批准链接）。

版本：`@anthropic-ai/claude-agent-sdk` 0.3.332（npm 最新 0.3.346），`@openai/agents` 最新 0.23.2（11-30 原型用 0.22.0）。

## 1. 固定操作清单（接口层）

产品代码（session-driver、run projection、卡片、回执、工具、API）只用下面这些。清单外的需求先问维护者。钩子和事件只传事实，不写让 agent 怎么做、怎么说的话，也不改写 agent 自己的回复。

| 操作 | 用途 | Claude Agent SDK（现在） | OpenAI Agents SDK | 对应程度 |
|---|---|---|---|---|
| `open(spec)` 开始或恢复会话 | 一个对话 = 一个会话 = 一个岗位；重启后接着做被切断的回合 | `query({ resume \| sessionId, sessionStore })`，`CLAUDE_CODE_RESUME_INTERRUPTED_TURN` + `resume_reason`（[sessions](https://code.claude.com/docs/en/agent-sdk/sessions)、[session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage)） | 每回合 `run(agent, input, { session })`；暂停中的回合 `RunState.fromString()` 后再 `run()`（[sessions](https://openai.github.io/openai-agents-js/guides/sessions)、[running agents](https://openai.github.io/openai-agents-js/guides/running-agents)） | 对应，形态不同：OpenAI 没有常驻进程，每回合一次 `run()`；没有“自动接着做被切断回合”的开关，要由实现把未答消息重新送入 |
| `TranscriptStore` 会话记录存哪 | 记录存在我们的 Postgres | `SessionStore` 接口（我们已有 `postgres-session-storage.ts` / `claude-transcript.ts`） | `Session` 接口，5 个方法（getSessionId/getItems/addItems/popItem/clearSession），JS 版没有现成 SQL 实现，要写约 30 行适配 | 完全对应 |
| `send(input, priority)` 送入消息 | 招聘方新消息、后台结果、来信、其它会话的消息 | 流式输入 `AsyncIterable<SDKUserMessage>`，`priority: now/next/later`（[streaming-vs-single-mode](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)、[SDKUserMessage](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage)） | 没有流式输入。`RunState.addInput()` 文档写的是“暂停中的回合在下一次模型调用前接收”；运行中要 `now` 就中止再 `run()`（[human-in-the-loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop)） | 部分 |
| `events()` 流式输出 | agent 写的话照原样显示；工具调用、结果 | `SDKMessage` 流（assistant/user/system/result，`parent_tool_use_id` 标子 agent）（[streaming-output](https://code.claude.com/docs/en/agent-sdk/streaming-output)） | `run(..., { stream: true })`：`raw_model_stream_event` / `run_item_stream_event` / `agent_updated_stream_event`（[streaming](https://openai.github.io/openai-agents-js/guides/streaming)） | 完全对应 |
| `interrupt()` 停止 | Stop 按钮 | `Query.interrupt()`、`abortController` | `run()` 的 `signal` 中止，`stream.cancelled`，可继续同一回合 | 完全对应 |
| `waiting` 事件 + `decide(callId, …)` 等人决定的工具调用 | 发信确认卡、问题卡；批准结果回到那次工具调用，agent 自己写回复 | `canUseTool` 返回 allow/deny(message)/updatedInput；PreToolUse `permissionDecision: "defer"` 之后恢复（[permissions](https://code.claude.com/docs/en/agent-sdk/permissions)、[user-input](https://code.claude.com/docs/en/agent-sdk/user-input)、[hooks](https://code.claude.com/docs/en/agent-sdk/hooks)） | `needsApproval` → `interruptions` → `state.approve()` / `state.reject({ message })`；`RunState` 可序列化，等多久都行 | 大部分对应：OpenAI 批准时不能改参数（没有 `updatedInput`） |
| 问题卡的答案（`decide` 的 `answer`） | 问招聘方一个问题，带选项和自填 | 内置 `AskUserQuestion`，答案经 `canUseTool` 的 `updatedInput.answers`（[user-input](https://code.claude.com/docs/en/agent-sdk/user-input)）。**我们现在没用它**，用的是自己的 ask-card MCP 工具 + 暂停 | 没有内置提问工具；自定义 function tool，答案作为工具输出 | 缺失（OpenAI）；Claude 侧我们偏离了文档机制，列入 K9 待议 |
| `RuntimePolicy.beforeTool` | 发信确认（P17）、花费上限（P19）、数据隔离；只看结构化字段 | `canUseTool`、PreToolUse | `needsApproval`、工具输入 guardrail（[guardrails](https://openai.github.io/openai-agents-js/guides/guardrails)），`preApprovalInputGuardrails` | 完全对应 |
| `RuntimePolicy.afterTool` | 在工具结果旁补事实 | PostToolUse `additionalContext` | 工具输出 guardrail 只能放行/拒绝/替换，不能追加 | 部分 |
| `RuntimePolicy.beforeStop` | 记录能证明还有没做完的活（找满 N），同一回合接着做 | Stop hook `decision: "block"` + reason | 没有回合结束钩子；只能用同一 session 再 `run()` | 缺失（OpenAI） |
| `background` 事件 | agent 启动的后台任务完成，结果送回同一会话 | 后台任务 + task notification，`backgroundTasks()`，Stop 输入里的 `background_tasks`（[typescript](https://code.claude.com/docs/en/agent-sdk/typescript)） | 没有（Realtime 的 `backgroundResult` 只限语音）；由产品把结果作为 `background` 输入送入 | 缺失（OpenAI） |
| `compacted` 事件 | 上下文压缩后重新补岗位资料 | 自动压缩 + `compact_boundary` | `OpenAIResponsesCompactionSession` / 沙箱 `compaction()`，都调用 OpenAI `responses.compact`，绑 OpenAI 模型 | 部分 |
| `configure(effort, language)` | 每个对话的思考强度、回复语言 | `applyFlagSettings()` | 每次 `run()` 的 `modelSettings.reasoning.effort`；语言写进 instructions | 对应 |
| `spec.budgetUsd` | 每回合模型花费上限 | `maxBudgetUsd` + `error_max_budget_usd`（[cost-tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking)） | 没有；实现从 `result.state.usage` 算并中止 | 缺失（OpenAI） |
| `spec.replySchema` + `turn_end.output` | 每回合结尾写明留给招聘方的选择，产品显示成问题卡（用户卡片 2026-12-16） | `outputFormat` json_schema，结果的 `structured_output`（[structured-outputs](https://code.claude.com/docs/en/agent-sdk/structured-outputs)） | agent 的 `outputType`，结果的 `finalOutput`（[results](https://openai.github.io/openai-agents-js/guides/results)） | 完全对应 |
| `spec.tools` | 我们的业务工具（tools/contract.ts 定义一次） | 进程内 MCP：`createSdkMcpServer` + `tool()`（[custom-tools](https://code.claude.com/docs/en/agent-sdk/custom-tools)、[mcp](https://code.claude.com/docs/en/agent-sdk/mcp)） | `tool()` function tool（带 `needsApproval`），或 `MCPServerStreamableHttp`（[tools](https://openai.github.io/openai-agents-js/guides/tools)、[mcp](https://openai.github.io/openai-agents-js/guides/mcp)） | 完全对应 |
| 工具按需加载 | 工具太多时只给模型目录 | `ToolSearch`（[tool-search](https://code.claude.com/docs/en/agent-sdk/tool-search)） | `toolSearchTool()` / `deferLoading`，只限 OpenAI Responses API 和较新的 GPT 模型 | 部分（绑模型） |
| `spec.skills` | 招聘技能（SKILL.md，按描述选用） | 本地 plugin + `Skill` 工具（[skills](https://code.claude.com/docs/en/agent-sdk/skills)、[plugins](https://code.claude.com/docs/en/agent-sdk/plugins)） | 沙箱 `skills()` 能力，或 `shellTool` 本地模式 `environment.skills`；都读 SKILL.md 头部（[sandbox agents](https://openai.github.io/openai-agents-js/guides/sandbox-agents)） | 对应：同一种 Agent Skills 格式，打包方式不同 |
| `spec.specialists` | 同一会话内的专项子 agent（如 outreach） | `agents` 选项 + `Agent` 工具（[subagents](https://code.claude.com/docs/en/agent-sdk/subagents)） | `agent.asTool()`；或 handoffs（[multi-agent](https://openai.github.io/openai-agents-js/guides/multi-agent)、[handoffs](https://openai.github.io/openai-agents-js/guides/handoffs)） | 完全对应 |
| `spec.peers` | 岗位对话 ↔ 主聊天 的常驻会话互发消息 | `SendMessage` / `ListAgents` 跨会话（[cross-session-messaging](https://code.claude.com/docs/en/cross-session-messaging)、[tools-reference](https://code.claude.com/docs/en/tools-reference)） | 没有常驻会话互发；用我们自己的协调工具（new_role / open_recruiting_chat 已是产品工具） | 缺失（OpenAI） |
| 记忆 | 招聘方偏好、岗位记忆 | SDK 本身只有 CLAUDE.md 设置来源；我们的记忆是产品自己的（DB + 工具） | 沙箱 `memory()` 会自己写记忆文件（[memory](https://openai.github.io/openai-agents-js/guides/sandbox-agents/memory)） | 不放进接口层：记忆是产品数据，经工具读写，两边都一样 |
| 模型 | | Claude 模型 | OpenAI 模型；其它厂商经 `@openai/agents-extensions` 的 AI SDK 适配（[ai-sdk](https://openai.github.io/openai-agents-js/extensions/ai-sdk/)） | — |

### 核对过的 4 处可疑 Claude 用法（K9⑨）

| 用法 | 文档依据 | 处理 |
|---|---|---|
| `listSubagents({ sessionStore })`（判断 SendMessage 的对象是不是本会话的子 agent） | 有：[session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage) 写明它经 `listSubkeys` 从 store 列子 agent | 保留，属于文档机制 |
| `extraArgs: { "replay-user-messages": null }` | 没有：只在 CLI 参考里。driver 只靠它回显的 peer 消息，而 SDK 文档写明 peer 注入的消息本来就以 `isReplay` 出现在流里（2.1.207 起，我们是 2.1.332）；答复对应关系用的是 result 上有文档的 `user_message_uuids` | 本 PR 删掉（driver）；原型 apps/sdk-proto 不动 |
| 每个进程的 `CLAUDE_CONFIG_DIR/sessions` 软链到账户共用目录，让 `ListAgents` 看到同账户其它会话 | 没有。文档写明从 store 恢复时 SDK 用临时配置目录（[session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage)），跨会话消息只覆盖“同一台机器”的会话（[cross-session-messaging](https://code.claude.com/docs/en/cross-session-messaging)），但没写会话登记放在哪 | 没有文档等价物，交维护者决定。建议：岗位 ↔ Kruit 的消息改走我们自己的协调工具（接口层 `peers`），不依赖 Claude Code 内部目录；这样多容器部署和 OpenAI 实现也成立 |
| 问题卡用自己的 `ask_user` 工具（暂停式 + #2288 的“挂着不停”式），不用 `AskUserQuestion` | 有：暂停式就是文档里的“自定义工具 + PreToolUse `defer`，之后恢复，答案作为那次调用的结果”（[hooks](https://code.claude.com/docs/en/agent-sdk/hooks)、[custom-tools](https://code.claude.com/docs/en/agent-sdk/custom-tools)），重启后靠存下的 defer 继续。“挂着不停”式没有对应的 SDK 机制（`AskUserQuestion` 会暂停回合，和 P6 冲突） | 保留 `ask_user`：换成 `AskUserQuestion` 没有好处，OpenAI 也没有它，自定义工具两边都能对上（接口层的 `waiting` + `decide`）。真正自造的是它周围的部分：K9③ 用 deny 挡住其它工具调用，以及 driver 在恢复时暂扣 agent 文字、等打字回复被确认的那套记账。这些交给有分支回放的找人线程，按文档机制处理（新消息走流式输入的 `priority`，打字回复作为暂停调用的结果）。“挂着不停”式交维护者确认 |

## 2. 接口放在哪

现在的分层（main 3ea410082）：

- `session-driver.ts` 按 DB 事实分流：招聘会话进 `driveClaudeRecruitingSession`（`claude-driver.ts`，2,393 行，产品逻辑和 SDK 调用混在一起），其它进 Pi 的 `runSessionHost`。
- 工具已经基本中立：`tools/contract.ts` 定义一次，`claude-tool-server.ts` 包成进程内 MCP 给 Claude。
- `adapter-kit` 里有旧的 `AgentRuntime`（一次性 run，Pi 时代的），Claude 路径没走它，形态也不适合常驻会话，所以不扩展它，而是新开 `AgentSessionRuntime`。

目标分层：

```
产品代码（session-driver、run-projection、卡片/回执、API、web）
        │  只用 runtime/contract.ts 的操作和事件
        ▼
AgentSessionRuntime
   ├─ runtime/claude/   现在的实现（claude-*.ts 逐步搬进来）
   └─ runtime/openai/   第二个实现（等维护者看过设计再做）
```

**留在 SDK 实现里、不进接口层的：** 技能打包（Claude plugin 目录 vs OpenAI sandbox skills，源文件都是 SKILL.md）、子 agent 和跨会话消息的具体工具名、压缩方式、工具按需加载、进程启动（Claude 起 Claude Code 子进程，OpenAI 在进程内）、花费上限怎么执行。

## 3. K9/K8 替换要遵守的（免得越换越锁死）

1. 每项替换用 SDK 文档机制，并在接口层上表达成上面的某个操作，PR 写 `SDK-Doc:`：
   - K9① 后台回合不发言 → `background` 输入 + 照原样显示的 `text` 事件。
   - K9② 主聊天只显示最后答案 → `text` 事件照原样显示（是否只给答案是产品选择，先问维护者）。
   - K9③ 用 deny 给新消息让路 → `send(input, { priority })`。
   - K9④ 30 秒定时重发 → `open()` 从 TranscriptStore 恢复，未答消息作为普通 `send` 送入。
   - K9⑤ 代码回执顶替回复 → `decide()`，结果回到暂停的那次调用，agent 自己写回复。
   - K9⑥ additionalContext 写指令 → `afterTool` 只回事实。
   - K9⑦ 回合结束后另发“续找”通知 → `beforeStop` 返回 `continue` + 事实。
   - K9⑧ 另起模型回合审批开岗位 → 模型填结构化字段，`beforeTool` 检查字段。
2. 新代码里，SDK 类型（`SDKMessage`、`HookInput` 等）不离开 SDK 实现目录；产品代码只看接口层类型（检查 `sdk-boundary`）。
3. 清单不够用就改 `contract.ts`，PR 附维护者批准（检查 `runtime-contract`）。

## 4. 接下来

1. 本 PR：接口层类型 + AGENTS.md 规则 + 三条检查。
2. K9 各项按上面的映射落地（各负责线程），已在进行中的“后台回合不发言”移除（PR #2294）不受影响。
3. K9 落地后：把 `claude-driver.ts` 里调用 SDK 的部分搬进 `runtime/claude/`，实现 `AgentSessionRuntime`，`session-driver` 改为只调接口层。每步一个 PR，按 `sim:branch` 回放验证。
4. OpenAI 实现：维护者看过本设计后再做；11-30 原型 `apps/sdk-proto/src/openai-harness.ts` 可复用，需要新的花费就先问。
