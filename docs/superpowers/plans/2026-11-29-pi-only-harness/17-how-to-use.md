# 参考做法怎么用：每个环节改完以后的具体调用

> 更正（2026-11-29，评审第 1 轮）：§9 写的“回答作为下一次输入、删掉 `navigateTree` 和 `messageAnswersCards`”被维护者的决定取代：卡的回答就是暂停那次调用的结果，`session-host.ts` 的答案拼接（4e4d8df :209-383）作为我们自己的代码保留（照抄 Claude Code AskUserQuestion）。Pi 的 `run_suspend` / `DeferredHandle` 是模型侧的延迟回复（pi-ai `Models.fetchDeferred`），不是暂停的工具调用。以 plan.md §5 R1、§5b、§5c 为准。

读的代码：rakazo origin/stage a148478（比 853a66a 多了 #1941 日期、#1943 Instantly webhook / Gmail watch 和"只写事实"一轮清理）。wave 1 的几个本地分支（pr-modelcalls / pr-toolerrors / pr-queue / pr-mailsend）还没进 stage，下面写"W1 分支已做"的地方以对应 pr-*.md 为准。

读的参考（逐行读过的才写签名）：
- Pi 0.87.1：`packages/adapters/node_modules/@earendil-works/pi-agent-core/dist/harness/agent-harness.d.ts`（下称 `AH.d.ts`）、`harness/types.d.ts`、`harness/execution/tools.js`、`harness/runtime/drive/tools.js`、`harness/runtime/drive/checkpoint.js`、`harness/runtime/drive/boundary.js`、`harness/hooks.js`、`harness/runtime/lane.js`、`harness/skills.js`、`harness/system-prompt.js`、`dist/types.d.ts`；pi-ai `dist/types.d.ts`、`utils/retry.d.ts`、`utils/provider-retry.js`、`api/anthropic-messages.js`。
- Workloop PRD `docs/handoff/2026-10-23/workloop-prd-zh.md`（下称 PRD）§1.6、§1.7、§1.8、§1.11、§2.1、§2.5、§2.9、§3.3、§3.4、§3.6、§4.2。
- graphile-worker 0.17.3 `dist/interfaces.d.ts`。
- oRPC 1.15.0（`@orpc/server` `dist/shared/server.CMf4nKky.mjs:84`、`@orpc/client` `dist/plugins/index.mjs:262-352`、`@orpc/standard-server` `withEventMeta`）。
- 本次抓过的网页：Exa agent API guide、stop-a-run、cancel-a-run；Google Calendar `events.insert`；Instantly block-list-entry 列表页。没抓到的写"没抓到"。

阅读方法：每个 `###` 一个环节，四段：**API**（参考方的真实签名或端点）/ **在我们代码里哪里调用**（改完以后，stage 上的文件+函数；新文件写"新模块"）/ **代码草图** / **模型和页面看到什么**。

---

## 第一部分："每个环节"表的 21 行

### 1. 循环、会话

**API**
- `AgentHarness.create<TContext>(options: AgentHarnessOptions<TContext>, context: Context): Promise<{ harness; open: OpenOperation[] }>`（`AH.d.ts:706-715`）。`AgentHarnessOptions` 字段：`session, models, model, thinkingLevel?, activeToolNames?, tools?, toolContext?, systemPrompt?: string | ((toolContext, context) => string | Promise<string>), resources?, streamOptions?, retry?, compaction?, steeringMode?, followUpMode?, toolExecution?: "sequential" | "parallel", toProviderMessages?, entryProjectors?`（`AH.d.ts:617-635`）。
- `harness.lane(name, context): Promise<AgentLane>`；`lane.accept(request: OperationRequest, context): Promise<OperationAdmissionResult>`，`lane.drive({ operationId, waitForRetry?, pollDeferred? }, context): Promise<DriveResult>`（`AH.d.ts:644-645, 85-89`）。一个 lane 同一时间一个 operation，忙时 `accept` 返回 `LaneBusy`（`lane.js:395-401`）。
- Workloop：每个 agent 一个 loop、一个 inbox（PRD §2.3 `Worker.SubmitInput → Agent.Do → inbox(cap 256)`）。

**在我们代码里哪里调用**
- 已经在用：`agent-session/session-host.ts` `runSessionHost`（:486-530）调 `AgentHarness.create`，`deliverInput`（:399-450）调 `accept/steer/followUp/requestAbort`。
- 要删的是第二套准备：`executor.ts` `openRunTurn`（:1429 起，到 :2906）和 :8841-9715 每个 operation 再做一遍 run 行、历史、选模型、记忆、岗位上下文、批准搬运。改完后 `openRunTurn` 不存在；工具直接是 `AgentHarnessTool`（见第 7 行），run 行由 `agent-session/run-projection.ts` 从 Pi 事件写（它已经监听 `run_start/run_end`）。

**代码草图**
```ts
// session-host.ts runSessionHost —— 只此一处建会话
const { harness, open } = await AgentHarness.create<RakazoToolContext>({
  session, models, model, tools,            // tools: 每个都是 AgentHarnessTool（第 7 行）
  systemPrompt,                              // 第 4 行
  resources: { skills },                     // 第 6 行
  retry, streamOptions, compaction: SESSION_COMPACTION,
}, BACKGROUND_CONTEXT);
const lane = await harness.lane(SESSION_LANE, BACKGROUND_CONTEXT);
// 输入只经 deliverInput → lane.accept / steer / followUp / requestAbort
```

**模型和页面看到什么**
- 模型：每次请求 = 系统提示 + Pi 会话转录（`toProviderMessages` 默认转换）；没有任何"每个 run 重新拼"的东西。
- 页面：不变，仍是 run-projection 从 `run_start / message_end / tool_end / run_end` 写出的同一批产品事件。

### 2. 插话、排队

**API**
- `lane.steer(message: string | AgentMessage, images, context): Promise<QueueResult>`；`lane.followUp(...)`；`lane.nextRun(...)`；`lane.cancelQueued(entryId, context)`（`AH.d.ts:658-661`）。`steeringMode / followUpMode: QueueMode`（`"all"` 时一次取全部，`lane.js:29-44`）。
- Pi 只在一个工具批次结束后读 steer（`agent-loop.js:140-190`，5 号审计第 1 行）。所以"插话立刻生效"靠的不是 Pi 的另一个参数，而是让长工具立刻返回（Workloop `BackgroundImmediate`，PRD §1.6）。
- Workloop interject（打断当前回合但不打断工作）PRD §2.4：Pi 没有对应 API；最接近的是 `lane.requestAbort` + 把 steer 放进下一次（第 3 行），我们不用它做插话。

**在我们代码里哪里调用**
- `session-host.ts` `deliverInput` `case "message"`（:419-428）已经是"闲则 accept，忙则 steer"。不改。
- 改的是长工具：`mcp-connector.ts` 里 `agent_run` 调用（`AGENT_RUN_CALL_MS = 14 * 60_000`，:443、:1563）变成后台任务（第 12 行），工具秒回，steer 在下一个回合边界就进来了。

**代码草图**
```ts
// session-host.ts deliverInput（现状，保留）
const accepted = await lane.accept({ kind: "prompt", operationId, prompt }, ctx);
if (!accepted.ok && accepted.error._tag === "LaneBusy")
  await lane.steer(message, undefined, ctx);   // 下一个工具批次之后进模型
```

**模型和页面看到什么**
- 模型：搜索工具返回 `{ "id": "<run id>", "status": "running" }` 之后的下一个回合，就看到招聘方新打的话（一条 user 消息）。
- 页面：消息照常出现在对话里；Pi `queue_update` 事件（`AH.d.ts:322-325`）可显示"已排队"，现在 run-projection 没用它，可不加。

### 3. 停止

**API**
- `lane.requestAbort(operationId, context): Promise<AbortRequestResult>`，结果里有被取出的 `steer[]`、`followUp[]`（`AH.d.ts:124-129, 646`）。
- 工具拿到的停止信号：Pi 在执行前 `withAbortSignal(gate.signal, context)`（`execution/tools.js:59`），工具里读 `context.abortSignal`（`AgentHarnessTool.execute` 第 6 个参数 `context: Context`，`types.d.ts:80`）。
- 停止时 Pi 写的结果：还没开始的调用 → `"Tool execution was cancelled before completion."`；已开始的调用 → `INTERRUPTION_MARKER` "[Tool execution was interrupted. … the external outcome is unknown.]"（`runtime/drive/tools.js:7, 96-108, 376-380`），两者都 `isError: true`。
- Workloop：`cancel_run` 只停 LLM 流和前台调用，排队输入保留，下一轮有活就开新 run（PRD §2.5）。

**在我们代码里哪里调用**
- `harness-tools.ts` `toHarnessTool`（:37-41）已经把 `context.abortSignal` 传给 `execute`。断在下一层：`session-tools.ts` `toAgentTool` 调 `host.request.executeTool(tool.name, args, executionId, tool.route, observer)`（:701）不带 signal，`adapter-kit/src/types.ts:561` 的 `executeTool` 类型也没有 signal 参数，`executor.ts` `applyToolNow`（:2907）读的是整个 run 的 `context.signal`，并用 `untilStopped` 再等 10 s（`pi-runtime.ts:3296-3318`）。
- 改完：第 7 行之后工具直接是 Pi 工具，`execute(..., context)` 里把 `context.abortSignal` 一路传到 `fetch(..., { signal })`；`untilStopped`、`STOPPED_TOOL_GRACE_MS` 删。
- `deliverInput` `case "stop"`（:436-449）把取出的 steer/followUp 用 `lane.nextRun` 放回，但 host 随后 `parked = true` 不再 drain（3 号审计第 13 行）。改成：abort 结束后，若有放回的消息，`drainInbox` 照常 `accept` 下一 run（Workloop：队列不动，有活就开 run）。

**代码草图**
```ts
// 任一发信工具（改完后是 AgentHarnessTool）
async execute(_id, params, _onUpdate, _tc, invocation, context) {
  const res = await fetch(GMAIL_SEND, { method: "POST", body, signal: context.abortSignal });
  ...
}
// session-host.ts：stop 之后
const r = await lane.requestAbort(current.id, ctx);
for (const m of [...r.value.steer, ...r.value.followUp]) await lane.nextRun(m, undefined, ctx);
await lane.waitForIdle(ctx); if ((await lane.watch(ctx)).snapshot.queues.length) void drainInbox();
```

**模型和页面看到什么**
- 模型：被停的工具结果是 Pi 的两句之一（"cancelled before completion" 或带"external outcome is unknown"的中断标记），不是现在的 "Abort requested"。
- 页面：`run_end{status:"aborted"}`；停之前发的话在下一 run 里被回答，不用再打一次。

### 4. 上下文拼装

**API**
- `before_run` 钩子：事件 `{ prompt: AgentMessage[]; resources }`，返回 `{ messages?: AgentMessage[] }`（`AH.d.ts:486-494`）。注意：返回的 messages 会接在 prompt 后面**写进会话**（`runtime/drive/checkpoint.js:25-37`，`hooks.js:91-106`），所以是持久的，不是每次请求临时贴。
- `transform_context`：事件 `{ messages, systemPrompt }`，返回 `{ messages?, systemPrompt? }`，每次请求前临时改，不落库（`AH.d.ts:510-519`）。
- `systemPrompt` 可以是函数 `(toolContext, context) => string`，每次请求前求值（1 号审计引 `generation.js:18-27,57`）。
- Workloop §3.4：系统提示冻结，变化写成一条 `ContextOnly` 的差异通知。

**在我们代码里哪里调用**
- 系统提示：`agent-session/session-load.ts` `loadSessionConfig`（:89，提示在 :243 `runSystemPrompt`）。只放常驻规则 + skill 列表 + agent 自己的工具（第 9 部分"文字指挥模型"）。
- 每 run 一次的事实：新模块 `agent-session/run-facts.ts`，在 `session-config.ts` `buildSessionConfig().install` 里注册 `before_run`。内容：运行类型（user / routine / recruiting_checkin，取自 input 的 `trigger`）、记忆索引（`MEMORY.md` 头部），只在与上次写入的不同时才写（Workloop §3.4 的"只写差异"）。
- 日期：#1941 已放在 `session-host.ts` `inputMessage`（:171 `formatCurrentTimeInstruction(now)`），每条输入一段，保持不动（IMPL-BRIEF 说别的线程在改它）。
- 删：`executor.ts` :1905-1960 的 `loadAgentMemoryContext`、`createRunContextWatch`、`loadRecruitingRunContext` 等 9 条每 run 注入。

**代码草图**
```ts
// 新模块 agent-session/run-facts.ts
harness.hooks.on("before_run", async (ev) => {
  const facts = await runFacts(ev.runId);           // { trigger, memoryIndex }
  if (facts.digest === (await lastDigest(lane))) return undefined;
  return { messages: [{ role: "user", timestamp: Date.now(),
    content: [{ type: "text", text: `<run-facts>\nRun: ${facts.trigger}\n${facts.memoryIndex}\n</run-facts>` }] }] };
});
```

**模型和页面看到什么**
- 模型：系统提示（不变）→ 转录 → 本次输入（带日期）→ 若有变化，一条 `<run-facts>` 用户消息（只有事实）。
- 页面：`<run-facts>` 是会话条目，不是对话消息；run-projection 不投影它（和现在 internal 输入一样）。

### 5. 记忆

**API**
- Anthropic memory tool：一个工具，命令 `view / create / str_replace / insert / delete / rename`，路径在 `/memories` 下，客户端自己实现存储（platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool，1 号审计已抓）。
- Claude Code：CLAUDE.md 启动时进上下文，`MEMORY.md` 前 200 行 / 25KB 启动时载入，其余按需读（code.claude.com/docs/en/memory，1 号审计已抓）。

**在我们代码里哪里调用**
- 工具本身已经是这个形状：`memory-tools.ts` `MEMORY_TOOL`（:47-80），命令 :30-38（多一个 `search`）。8 号审计已核实"6 个写记忆工具"这个说法在 853a66a 不成立，计划页那一格要改。
- 要改的三处：(1) 工具说明里 "loaded into every run" 不是真的（:49），改成第 4 行的 `before_run` 真的放 `MEMORY.md` 索引；(2) 说明里的记忆规则搬进共享规则文件（10 号审计 3.2）；(3) `scratchpad`（`builtin-tools.ts:978`）从招聘 agent 的工具里去掉。
- 范围：`/memories/agent | account | conversation` 已经按 bot / 账号 / 群聊分（`parseMemoryPath`）；"按岗位"= conversation（岗位就是一个对话）。数据隔离护栏 `db/src/recruiting.ts:2574-2607 authorizeRunMemoryCommit` 留。

**代码草图**
```ts
// run-facts.ts（第 4 行）里取索引
const index = await memory.read({ scope: "agent", path: "MEMORY.md", botId });
const memoryIndex = index ? firstLines(index.text, 200) : "";   // Claude Code 同样只放头部
```

**模型和页面看到什么**
- 模型：run 开始时看到 `MEMORY.md` 头部；要细节就 `memory { command: "view", path: "/memories/account/..." }`，结果是文件内容加 revision。
- 页面：记忆页不变（它读同一张表）。

### 6. Skill

**API**
- `Skill { name; description; content; filePath; disableModelInvocation? }`（`harness/types.d.ts:31-42`）；`resources: { skills?: Skill[]; promptTemplates? }`（:53-58）。
- `formatSkillsForSystemPrompt(skills: Skill[]): string`（`system-prompt.js`）：只列 name / description / location，让模型"Read the full skill file when the task matches"。Pi **不会**自己把列表塞进系统提示，要应用在 `systemPrompt` 里调用它。
- `lane.skill(name, additionalInstructions, context)` 或 `accept({ kind: "skill", name })`：从 `resources.skills` 找到后发一条 user 消息 `formatSkillInvocation(skill)` = `<skill name=… location=…>正文</skill>`（`lane.js:355-367`、`skills.js`）。找不到返回 `UnknownSkill`。
- `loadSkills(env: ExecutionEnv, dirs, context)`：从目录读 `SKILL.md` 并按 Agent Skills 规范校验名字（`skills.d.ts:24`）。我们的 skill 在数据库里，不在文件系统；Pi 并不要求文件，`Skill` 对象可以直接给。
- Claude Code：压缩后重新附上最近用过的每个 skill（每个 5k token，共 25k，1 号审计第 8 行引 code.claude.com/docs/en/skills）。Pi 没有这一步。

**在我们代码里哪里调用**
- `agent-skills.ts` `piSkill`（:43-53）已经把数据库记录转成 Pi `Skill`；`formatAgentSkillsListing`（:56-69）已经用 Pi 的格式化函数。缺的是：`session-host.ts:497` 没传 `resources`，所以 `/Name` 走不到 `lane.skill`（1 号审计第 4 行）。
- 改完：`session-load.ts` 把 `skillsForAgent(...)` 的结果作为 `resources.skills` 交给 `AgentHarness.create`；输入是 `/Name` 时 `deliverInput` 改调 `lane.accept({ kind: "skill", name, additionalInstructions: rest })`（这是结构化的命令前缀，不是读人话）。
- 名字改成 `[a-z0-9-]+`（`recruiting-defaults.ts:382-486`、`builtin-skills.ts:113`），location 变成 `skills/start-role/SKILL.md`。
- 压缩丢正文：在 `session-config.ts` 已有的 `before_compaction` 钩子之后，用 `before_run` 检查本会话最近读过的 skill 是否还在 `keepRecentTokens` 之内，不在就重新附（照 Claude Code 的做法；Pi 没有，这是唯一要自己写的几行）。

**代码草图**
```ts
const skills = skillsForAgent(records, scope).map(piSkill);
AgentHarness.create({ ..., resources: { skills },
  systemPrompt: () => [rules, formatSkillsForSystemPrompt(skills)].join("\n\n") }, ctx);
// "/start-role 做后端" 这样的输入：
await lane.accept({ kind: "skill", operationId, name: "start-role", additionalInstructions: "做后端" }, ctx);
```

**模型和页面看到什么**
- 模型：系统提示里 `<available_skills>` 列表；读文件 `read_file skills/start-role/SKILL.md` 得到正文（`skillFileFromTool` 已实现）；或 `/name` 时直接收到 `<skill …>` 消息。
- 页面：不变。

### 7. 工具定义和执行

**API**
- `AgentHarnessTool<TContext>` = `AgentTool` 去掉 `execute` + `execute(toolCallId, params, onUpdate, toolContext, invocation: AgentHarnessToolInvocation, context: Context): Promise<AgentToolResult>`（`types.d.ts:78-81`）。`AgentTool` 还有 `name, description, parameters (TypeBox), label, prepareArguments?, replay?: "never" | "safe", executionMode?`（`dist/types.d.ts:387-405`）。
- `invocation.invocationId`：会话内唯一，安全重放时不变，可作幂等键；`invocation.getMemo/setMemo(name, JsonValue)` 存每次调用的持久小记录（`types.d.ts:67-76`）。
- 进度：`onUpdate(partial, { checkpoint: true })` 会存成恢复检查点（`types.d.ts:59-65`，`runtime/drive/tools.js:255-262`）。
- 按 agent 分配：`activeToolNames` / `lane.setActiveTools(names)`（`AH.d.ts:622, 673`）。

**在我们代码里哪里调用**
- 现在：`session-load.ts:283 toAgentTools(tools, toolHost, { perCallSignal: true })` → `session-tools.ts toAgentTool` → `host.request.executeTool` → `executor.ts applyTool`（:8888）→ 大 switch。
- 改完：每个招聘工具是一个模块，导出一个 `AgentHarnessTool`，放在它所属的包里（例如新模块 `packages/adapters/src/tools/recruiting-research.ts`），`execute` 直接调现有业务服务（`db/src/recruiting*.ts`、`instantly-native-writes.ts` 等）。按 agent 的工具表来自它的 scope（`RecruitingAgentScope`，已有），在 `session-load.ts` 组装。`session-tools.ts` 里只留 `prepareArguments` 那些修补（:478-560）跟着各自的工具走。
- 一个工具搜索：`agent-session/tool-search.ts` `createToolSearch`（已经用 `lane.setActiveTools`）保留，删掉其他目录。

**代码草图**
```ts
// 新模块 tools/recruiting-feedback.ts
export const recruitingFeedbackTool: AgentHarnessTool<RakazoToolContext> = {
  name: "recruiting_feedback", label: "recruiting_feedback",
  description: "...", parameters: FeedbackSchema, replay: "never",
  async execute(_id, params, _u, tc, invocation, context) {
    const saved = await saveFeedback(tc.actor, params, { idempotencyKey: invocation.invocationId, signal: context.abortSignal });
    return { content: [{ type: "text", text: JSON.stringify(saved) }], details: saved };
  },
};
```
（`RakazoToolContext` 现在是 `Record<string, never>`，`harness-tools.ts:5`；改完带 `{ actor, threadId, roleId }`，用 `toolContext` 选项按 turn 解析，`AH.d.ts:624`。）

**模型和页面看到什么**
- 模型：每个招聘 agent 只看到自己的工具定义（不是 59 个）；结果是工具自己的 JSON。
- 页面：`tool_start / tool_end` 事件不变（run-projection 已投影）。

### 8. 工具结果和出错

**API**
- Pi：工具失败要 throw（`AgentTool.execute` 注释 "Throw on failure instead of encoding errors in content"，`dist/types.d.ts:395`）；throw 会变成 `{ content:[{text: error.message}], isError: true }`（`execution/tools.js:68-72`）。
- `after_tool` 钩子：事件 `{ toolCallId, toolName, args, content, details?, isError, usage? }`，返回 `{ content?, details?, isError?, usage?, terminate? }`，`finalizeToolCall` 用 `patch.isError ?? executed.isError`（`AH.d.ts:564-581`，`execution/tools.js:80-95`）。
- 到 Anthropic：`is_error: msg.isError`（pi-ai `api/anthropic-messages.js:935`）。
- `before_tool` 拒绝：`{ block: { reason, terminate? } }` → 立刻得到 `isError: true` 的结果，正文就是 reason（`execution/tools.js:37-40`）。

**在我们代码里哪里调用**
- W1 分支（pr-toolerrors.md，提交 c935238）：`agent-session/guardrails.ts` 的 `after_tool` 在 details 里有 `{error}` 或 MCP `isError:true` 时返回 `{ isError: true }`，一处管全部。
- 第 7 行做完后，新工具直接 throw，这个兼容判断就只剩给 MCP 工具用。
- 只写事实：各工具里返回的文字（例如 `product-sends.ts:41-45`、`own-mailbox-sends.ts:113`，6 号审计 D13）改成只写发生了什么。#1943 已清理了一部分，剩多少要在 stage 上重新 grep 一次（命令：`rg -n "say |tell the|ask the|call .* again|never " packages/adapters/src --glob '!*.test.ts'` 后人工看）。

**代码草图**
```ts
harness.hooks.on("after_tool", (ev) =>
  toolResultError(ev.details) !== undefined ? { isError: true } : undefined);
// 新工具：
if (!campaign) throw new Error(`No campaign for role ${roleId}.`);   // 事实，不写下一步
```

**模型和页面看到什么**
- 模型：`tool_result { is_error: true, content: "No campaign for role …" }`。
- 页面：`tool_end{ isError: true }`；run 审计里记失败消息本身（pr-toolerrors 的 run-projection 改动）。

### 9. 卡片、提问

**API**
- Claude Code `AskUserQuestion`：工具调用暂停，回答就是这个调用的结果（code.claude.com/docs/en/agent-sdk 用户输入页，2 号审计引）。
- Pi 没有"暂停中的工具调用"。最接近的真实机制：工具结果 `terminate: true`，只有当本批次**每个**结果都 terminate 时 run 才结束（`dist/types.d.ts:374-377`，`agent-loop.js:463-465`）。回答只能作为下一次输入进来。
- Workloop：yield / `submit_tool_result` 回答停住的调用（PRD §2.1、§2.11）——Pi 里没有，所以不照搬。

**在我们代码里哪里调用**
- 现在：`guardrails.ts` `after_tool` 对卡片工具返回 `{ terminate: true }`（:99-101）；回答时 `session-host.ts` `cardAnswerPrompt` / `messageAnswersCards`（:224-374）用 `lane.navigateTree(tip.parentId)` 回退再把占位结果换成答案（会话树手术）。
- 改完：卡片工具（`ask_user` 等，`CARD_TOOL_NAMES` `session-tools.ts:425-429`）的结果写"问题已显示"这一事实，`terminate: true`；回答（按钮或打字）一律是下一次 `lane.accept({ kind: "prompt", prompt: [userMessage] })`，消息里带卡片 id 和选项（结构化字段，不读人话）。`navigateTree` 那一段和 `messageAnswersCards` 删掉。
- 卡片和别的工具同批：`agent/turn` 不结束的情况由 Pi 规则本身决定；我们只保证卡片结果写"已显示，等回答"。connect 卡被拦（`executor.ts:2651 connectAnswerFirst`）删（第二部分"信息被卡住"）。
- 4 次提醒：卡片提醒只由 run-projection 在 `run_end` 后发一次（具体去重键：卡片 id）。

**代码草图**
```ts
// ask_user 工具
return { content: [{ type: "text", text: `Question ${cardId} shown to the recruiter.` }],
         details: { cardId, question, options }, terminate: true };
// 回答（session-host.ts deliverInput case "cardAnswer"）
await lane.accept({ kind: "prompt", operationId, prompt: [{ role: "user", timestamp: Date.now(),
  content: [{ type: "text", text: `[answer to ${cardId}] ${payload.text}` }] }] }, ctx);
```

**模型和页面看到什么**
- 模型：`tool_result "Question c_12 shown to the recruiter."`，然后下一 run 的第一条 user 消息 `[answer to c_12] 先找上海的`。
- 页面：卡片停在原地，回答后显示已答；同一张卡只在岗位对话里一份。

### 10. 对外发送确认

**API**
- Pi `before_tool`：`{ toolCallId, toolName, args }` → `{ args?, block?: { reason, terminate? } }`（`AH.d.ts:550-563`）。只能放行、改参数或拒绝，不能"等人"。
- OpenAI Agents SDK `needsApproval` → run 以 interruption 结束，`state.approve(item)` 后 `run(agent, state)` 恢复（openai.github.io/openai-agents-js，2 号审计引）。
- 我们的规则：只有真的对外发送（邮件、面试邀请）要确认（P17）。

**在我们代码里哪里调用**
- 发送卡本身保留：发送工具在 `execute` 里不发，而是建 external effect + 发送卡，返回 `terminate: true`（第 9 行同一个机制）；招聘方按"发送"后，`db/events.ts answerRunInput` 把 effect 置 approved，服务端按卡上的**原样**收件人/内容/时间执行业务服务，回执作为下一次输入的内容。这就是现在 `cardAnswerPrompt(runApproved)` 做的事，只是改成不动会话树。
- `before_tool` 只留四条护栏（`agent-session/tool-gate.ts createToolGate` :62-101）：发送确认的前置检查（例如 own-mailbox 重复首封）、花费、数据隔离（含无人值守不写记忆，:84-91）、owner 规则。
- 删：`core/src/action-approval.ts:28-40` 内部动作默认要批准（`delete_bot`、`archive_bot` …）和 `connectorToolRequiresApproval`（:203-208，按名字里有没有 read 判断）；第二个模型的自动复查。

**代码草图**
```ts
// send_message 工具（Gmail）
async execute(_id, args, _u, tc, inv, ctx) {
  const card = await proposeSend(tc.actor, { tool: "send_message", args, key: inv.invocationId });
  return { content: [{ type: "text", text: `Send ${card.id} is waiting for the recruiter.` }],
           details: { cardId: card.id }, terminate: true };
}
// 批准后（服务端，不经模型）：const receipt = await sendGmail(card.args, { idempotencyKey: card.id });
```

**模型和页面看到什么**
- 模型：先看到"Send … is waiting"；批准后下一 run 收到 `[send s_3 approved] {"status":"sent","messageId":"…","threadId":"…"}`（或 `"outcome":"unknown"`，第二部分"发信结果"）。
- 页面：发送卡显示收件人、主题（Gmail 回信时是线程主题，W1 pr-mailsend）、正文、时间；内部动作不再出卡。

### 11. 模型重试、备用、超时

**API**
- `RetryPolicy { enabled; maxRetries; baseDelayMs; maxAgentDelayMs? }`（pi-ai `utils/retry.d.ts:9-17`），`AgentHarnessOptions.retry`。Pi 用 `isRetryableAssistantError` 判断（:59），重试时发 `retry_scheduled { attempt, maxAttempts, delayMs, notBefore, errorMessage }` / `retry_start` / `retry_end` 事件（`AH.d.ts:260-280`）。
- `AgentHarnessStreamOptions { transport?, timeoutMs?, maxRetries?, maxRetryDelayMs?, headers?, metadata?, cacheRetention?, deferred? }`（`types.d.ts:85-104`）。Anthropic 上 `timeoutMs` 变成 SDK 的 `timeout`，SDK 自己 `maxRetries: 0`，由 `retryProviderRequest` 按 `retry-after-ms` / `retry-after` 等待，超过 `maxRetryDelayMs`（默认 60 s）直接失败（`api/anthropic-messages.js:388-397`，`utils/provider-retry.js:19-40`）。
- 没有的东西：pi-ai 对 Anthropic HTTP 流**没有**首包 / 空闲超时选项（`idle` 只出现在 openai-codex 的 websocket 路径，`api/openai-codex-responses.js:994-1083`）。计划页"Pi 流选项带首包/空闲/总超时"不准确：首包/空闲要靠我们 provider 包装里的 watchdog，Pi 只给 `timeoutMs` 和 abort signal。
- `before_request` 钩子：`{ model, step, attempt, streamOptions }` → `{ streamOptions? }`（`AH.d.ts:520-530`）。`lane.setModel({ provider, modelId })`（`AH.d.ts:669`）。

**在我们代码里哪里调用**
- W1 分支（pr-modelcalls.md）：`agent-session/session-config.ts` 设 `retry`（6 次、2 s、上限 60 s）和 `streamOptions`（`timeoutMs`、`maxRetries: 2`、`maxRetryDelayMs: 60_000`）；`agent-session/harness-models.ts` 每次尝试用旧路径的 `codexStreamIdleWatchdog` 限首包/空闲/总时长；备用模型只在 Pi 允许的最后一次尝试、且不是限流时才用，只用这一 run；`session-host.ts` 输入开新 run 前 `lane.setModel`（读 `modelPin`）。
- 之后删：`pi-runtime.ts` 旧路径自己的重试表（第 15 行"自建 harness"里）。

**代码草图**
```ts
AgentHarness.create({ ...,
  retry: { enabled: true, maxRetries: 6, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 },
  streamOptions: { timeoutMs: TOTAL_MS, maxRetries: 2, maxRetryDelayMs: 60_000 } }, ctx);
harness.hooks.on("before_request", (ev) => { models.noteAttempt(ev.runId, ev.attempt); return undefined; });
```

**模型和页面看到什么**
- 模型：失败的尝试不进转录；成功的那次就是正常回答。
- 页面：`retry_scheduled` 期间显示"重试中"（run-projection 已订阅这三个事件，`session-host.ts:121-123`）；全部失败时 `run_end{status:"failed", error}`。

### 12. 后台活、等待

**API**
- Workloop：`BackgroundImmediate` 工具立刻返回 `{id, status:"running"}`；job 结束时 `queueEndSteer` 往发起者排一条 steer "Job <id> ended (<status>)."，模型看到的是渲染时换上的完整结果 `Jobs[id].ModelParts()`；`wait{job_ids, timeout_ms, mode}` 领取后不再 steer，一次只送一次（PRD §1.6、§1.7）。
- Pi 侧能用的：`lane.steer` / `lane.followUp`（忙时排队）和 `lane.accept`（闲时开 run）——即我们的 `deliverInput`。Pi 本身没有 job 概念。
- graphile-worker `addJob(identifier, payload, { jobKey, jobKeyMode, runAt, maxAttempts, queueName, priority })`（`interfaces.d.ts:440-480`）承载后台 job。

**在我们代码里哪里调用**
- 新模块 `packages/adapters/src/background-tool.ts`：`startBackgroundTool(job)` 用现有 `JobPublisher.enqueue`（`wakeup.ts GraphileJobPublisher.enqueue` :26-39）入队，`jobKey = tool:<invocationId>`。job 处理器在 `apps/worker` 现有 `background-job-handlers.ts` 里加一项；结束时用现有 `db/src/session-inputs.ts submitConversationWakeOnce`（:83）写一条 `kind: "followUp"` 的会话输入，`wakeKey = job:<id>`（只送一次）。
- `deliverInput` 的 `case "followUp"`（:430-434）只调 `lane.followUp`；闲着的 lane 由 `drainInbox`（`session-host.ts:612-617`，`lane.accept({ kind: "prompt", prompt: [] })` 取出 inbox）开 run，所以闲时也能送达。唯一例外是 Stop 之后 `parked = true`（:601）时 `drainInbox` 不跑，第 3 行已改。
- 删：`recruiting-agent-run-wait.ts:27-206`（每分钟唤模型再调 `agent_run`）、`recruiting-checkin.ts:47-48, 324-331`（忙就 30 s 后再来）和其他 3 种等待（5 号审计、交接审计 class 5）。

**代码草图**
```ts
// 工具里
const jobId = await startBackgroundTool({ name: "exa.agent_run", payload: req, key: `tool:${inv.invocationId}` });
return { content: [{ type: "text", text: JSON.stringify({ id: jobId, status: "running" }) }], details: { jobId } };
// job 结束（worker）
await submitConversationWakeOnce(tx, sessionKey, { kind: "followUp", trigger: "job",
  payload: { text: `Job ${jobId} ended (${status}).`, internal: true, wakeKey: `job:${jobId}`, jobId } });
```

**模型和页面看到什么**
- 模型：工具结果 `{"id":"j_9","status":"running"}`；之后一条 user 消息 "Job j_9 ended (completed)." 加 job 的结果正文（由 `inputMessage` 按 `jobId` 从存储取出，像 Workloop 渲染时替换）。
- 页面：后台活在任务列表里显示"进行中"，结束时消失；不再出现"每分钟一次"的空转 run。

### 13. 交接、子任务

**API**
- Workloop `agent{message, label}` → 立即 `{id, status}`；子 agent 结束时最后一条 assistant 文本成为 job 结果，以 steer "Job <id> ended" 送回父一次（PRD §4.2）。
- Claude Code subagent：子 agent 的最终消息就是 Task 工具的结果。

**在我们代码里哪里调用**
- 交接线程负责（PR #1940：一条 `ChildJob` 记录、`delegate-work.ts`、`child-jobs.ts`）。本文件不改它，只说接口：子任务结束 = 第 12 行的同一条 `submitConversationWakeOnce(kind:"followUp", wakeKey: "child:<id>")`，所以"结果只送一次"由 `wakeKey` 唯一保证。

**代码草图**
```ts
// child-jobs.ts（交接线程）结束时
await submitConversationWakeOnce(tx, parentSession, { kind: "followUp", trigger: "child",
  payload: { text: `Job ${child.id} ended (${child.status}).`, internal: true, wakeKey: `child:${child.id}` } });
```

**模型和页面看到什么**
- 模型（主聊天）：一条 "Job … ended" + 子 agent 最后的回答，一次。
- 页面：主聊天只显示"岗位 X 已回复"一行，卡片只在岗位里。

### 14. 队列、重试

**API**
- `TaskSpec.jobKeyMode?: "replace" | "preserve_run_at" | "unsafe_dedupe"`：`replace` 更新全部字段（并重置 attempts），`preserve_run_at` 除 run_at 外都更新，`unsafe_dedupe` 只要有同 key 的任务（含已锁、已永久失败）就什么都不做（`interfaces.d.ts:471-479`）。默认 `maxAttempts` 25（:466）。退避 `exp(least(attempts,10))` 秒（4 号审计引 `sql/000001-3.sql`）。
- `WorkerUtils.withPgClient(cb)` 拿到连接，可在同一事务里 `SELECT … FOR UPDATE` 再 `select graphile_worker.add_job(...)`。

**在我们代码里哪里调用**
- stage：`wakeup.ts GraphileJobPublisher.keepExistingMode`（:68-91）先读再 `addJob`，两步分开（4 号审计第 5 行）；`job-reconciler.ts:373-374` 每 30 s `enqueue(sessionDriveJob(id))`，`sessionDriveJob` 没有 `keepExisting`（`adapter-kit/src/background-jobs.ts:123-126`）。
- W1 分支（pr-queue.md）：`sessionDriveJob`、`routineWakeupJob`、`messagingDeliverJob` 的补救入队带 `keepExisting`；`keepExisting` 在一个事务里做；`readyChats` 指标改查 `session.drive`。

**代码草图**
```ts
await utils.withPgClient(async (c) => { await c.query("begin");
  const row = (await c.query("select attempts,max_attempts,locked_at from graphile_worker._private_jobs where key=$1 for update", [key])).rows[0];
  const mode = row && !row.locked_at && row.attempts < row.max_attempts ? "unsafe_dedupe" : "replace";
  await c.query("select graphile_worker.add_job($1,$2,job_key:=$3,job_key_mode:=$4)", [name, payload, key, mode]);
  await c.query("commit"); });
```

**模型和页面看到什么**
- 模型：无。
- 页面：一个坏掉的会话在 graphile 的最大次数后停下，`job:failed` 日志记 exhausted 一次，而不是每 30 s 永远重来。

### 15. 部署关机

**API**
- `WorkerPool.gracefulShutdown(message?)`、`forcefulShutdown(message): { forceFailedJobs }`、`abortSignal`（`interfaces.d.ts:394-410`）；`gracefulShutdownAbortTimeout`（默认 5000 ms，:563-571）；任务里 `helpers.abortSignal` / `helpers.abortPromise`（:122-135）。
- Workloop §1.11：SIGTERM → 不开新 run → 等当前回合和前台工具 → 超时取消 → 存快照 → 释放租约。

**在我们代码里哪里调用**
- W1 分支（pr-queue.md）：`wakeup.ts GraphileJobWorkerHost` 接 `shutdown: { abortAfterMs: 20_000, forceAfterMs: 21_000 }`；`stop()` 调 `gracefulShutdown`，21 s 时对 `pool:create` 事件拿到的 pool 调 `forcefulShutdown`；`apps/worker/src/index.ts` 删 4 s 的 `SESSION_RELEASE_MS`，数据库和 realtime 在 `finally` 里最后关。处理器收到 `signal`。
- 会话那一侧：`session-host.ts quiesce`（:711-722）用 `lane.waitForIdle` 最多 20 s，再 `finish("released")`。

**代码草图**
```ts
process.on("SIGTERM", async () => {
  await jobHost.stop({ abortAfterMs: 20_000, forceAfterMs: 21_000 }); // graceful → abortSignal → forceful
  await realtime.close(); await pools.end();                            // 最后才断连接
});
// 任务处理器：sessionDrive(payload, helpers) → runSessionHost(deps, helpers.abortSignal)
```

**模型和页面看到什么**
- 模型：部署时正在写的回答写完；没写完的下一个 owner 接着跑（第 16 行的"交接"分支）。
- 页面：部署时回答不丢、不重复。

### 16. 崩溃恢复

**API**
- Pi：`AgentHarness.create` 返回 `open: OpenOperation[]`（上个 owner 没结束的 operation，`AH.d.ts:155-161, 707-710`）；`lane.resume(context): Promise<ResumeResult>` 续跑；`lane.abort(context): Promise<AbortResult>` 结束它（`AH.d.ts:656-657`）。续跑时 `replay: "never"` 的工具得到中断标记（`runtime/drive/tools.js:344-358`）。
- Workloop §1.11：`RecoveryHandoff`（正常排空）保持 run active 并续跑；`RecoveryLoad`（硬崩溃后第一个请求）结束当前 run，"poison-pill safe"。

**在我们代码里哪里调用**
- `session-host.ts`（:727-736）只要有 `resumeOpen` 就 `resumeRun` + `lane.resume`，不分原因。
- 改（交接线程那一侧，见 handoff-session 文件 class B）：`db/src/conversation-session.ts releaseSessionLease`（:98-106）正常释放时把 `leaseOwner` 置空（或新列 `leaseReleasedAt`）；`acquireSessionLease` 返回上一个租约是"已释放"还是"过期"。过期 = 崩溃 → `lane.abort`，否则 `lane.resume`。

**代码草图**
```ts
const lease = await acquireSessionLease(prisma, sessionId, owner);   // { ..., previous: "released" | "expired" | "none" }
if (open?.kind === "run")
  lease.previous === "released" ? await lane.resume(ctx) : await lane.abort(ctx);
```

**模型和页面看到什么**
- 模型：崩溃后那个 run 不再继续；下一条输入开新 run，转录里有 Pi 的 "Assistant request was interrupted … the external outcome is unknown."（`runtime/drive/recovery.js:12-13`）。
- 页面：那个 run 显示"已中断"，不会每次重启都再跑一遍。

### 17. 前端同步

**API**
- SSE `Last-Event-ID`：浏览器重连时带上最后一个事件的 id（WHATWG HTML server-sent events）。
- oRPC 1.15：服务端 `yield withEventMeta(value, { id, retry? })` 给事件编号（`@orpc/standard-server` `withEventMeta`）；客户端 `ClientRetryPlugin` 重连时把最后的 `meta.id` 作为 `last-event-id` 请求头带上（`@orpc/client` `dist/plugins/index.mjs:287-348`，`dist/shared/client.BtiuJPEa.mjs:261-262`）；服务端处理函数的选项里有 `lastEventId`（`@orpc/server` `dist/shared/server.CMf4nKky.mjs:84`）。

**在我们代码里哪里调用**
- 服务端：`apps/api/src/router.ts` `threads.subscribe` handler（:2801 起）已经按 `input.cursor` 调 `deps.events.follow(threadId, cursor, signal)`。改：每个 `yield` 包 `withEventMeta(event, { id: String(event.seq) })`，起点取 `lastEventId ?? input.cursor`。
- 客户端：`packages/core/src/thread-subscription.ts runThreadSubscription`（:66-121）重连时既按 cursor 续收**又** `options.refresh()`（:113）。改：只续收，删 :113 和 `snapshotStale` 合并；`refresh` 只留给"服务端说 cursor 太旧"（新事件类型 `resync`）这一种情况。
- 抽屉：`apps/web/src/features/chat/StackedConversation.tsx`（:22 `REFRESH_MS = 3000`，:117 `setInterval`）删轮询，改用同一个 `runThreadSubscription`。

**代码草图**
```ts
// router.ts threads.subscribe
subscribe: authed.threads.subscribe.handler(async function* ({ context, input, lastEventId }) {
  const from = lastEventId ? Number(lastEventId) : input.cursor;
  for await (const event of deps.events.follow(target.threadId, from, context.signal))
    yield withEventMeta(event, { id: String(event.seq) });
});
```

**模型和页面看到什么**
- 模型：无。
- 页面：断线重连只补收漏掉的事件，不整页重载；答完的卡不会闪回；抽屉里的卡实时出现。

### 18. 搜索（Exa / Jev）

**API**（本次抓过 Exa agent API guide、stop-a-run、cancel-a-run）
- `POST https://api.exa.ai/agent/runs`，body：`query, systemPrompt?, effort ("minimal"|"low"|"medium"|"high"|"xhigh"|"auto"|"ultra"), budget{maxCostDollars 1–100}, outputSchema, input{data, exclusion: object[]}, previousRunId, dataSources`；返回 `id`（`agent_run_…`）、`status`（`queued|running|completed|failed|cancelled`）。`Accept: text/event-stream` 得到事件 `agent_run.created / started / source.added / completed / failed / cancelled`。
- `GET /agent/runs/{id}`（轮询），`GET /agent/runs/{id}/events`（补放事件），`GET /agent/runs?limit=`。
- `POST /agent/runs/{id}/stop`：带着已有结果提前完成，`status: completed, stopReason: stopped`，**只支持 effort 为 high / xhigh / ultra**；`POST /agent/runs/{id}/cancel`：不返回结果，`stopReason: cancelled`，任何排队/运行中的 run 都可以。两者都按已用量计费。
- 我们现在走的是 Exa MCP 的 `agent_run` 工具（`mcp-connector.ts:733`），不是 REST。

**在我们代码里哪里调用**
- 发起：`recruiting-research.ts prepareAgentRun`（:369-441）保留（它加 outputSchema、预算、排除名单）；调用改成第 12 行的后台 job：job 里 `POST /agent/runs` 拿到 id 就返回给模型，然后在 job 里读 SSE（或 `GET /agent/runs/{id}` 轮询）直到终态，结束时 followUp 一次。
- 停止：`deliverInput case "stop"` / 第 3 行的 abort 传到 job 的 `helpers.abortSignal` 时，job 调 `/cancel`（effort 不是 high 以上时 `/stop` 不可用，所以默认 cancel；招聘方要"停下但保留已找到的"时且 effort≥high 才用 `/stop`）。
- 续搜：反馈轮次传 `previousRunId`（`prepareAgentRun` 已允许并校验归属，:377-391）；是否提高命中要先跑评测（5 号审计第 16 行 INFERRED）。
- 原则修复各自一行：排除名单、Jev、一个数，见第二部分。

**代码草图**
```ts
// 新 job 处理器 exa-agent-run.ts
const run = await exa("POST", "/agent/runs", prepared, signal);         // { id, status }
await saveRunRef(roleId, run.id);
for await (const ev of exaEvents(`/agent/runs/${run.id}`, signal)) if (isTerminal(ev)) break;
signal.addEventListener("abort", () => void exa("POST", `/agent/runs/${run.id}/cancel`));
const final = await exa("GET", `/agent/runs/${run.id}`);                // output.structured, costDollars, stopReason
await autosavePeople(roleId, final); await followUpOnce(session, run.id, final.status);
```

**模型和页面看到什么**
- 模型：发起时 `{"id":"agent_run_01…","status":"running"}`；结束时一条 "Job … ended (completed)." + 保存结果（一个数 + 名单 + Exa 的 `status/stopReason/costDollars` 原样）。
- 页面：结果一到就出现在 Results；停止后 Exa 那边也停（不再花钱）。

### 19. 邮件

**API**
- Gmail `POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send`，body `{ raw, threadId }`；回信要 `threadId` + `In-Reply-To` + `References`，"The Subject headers must match"（Gmail threads guide，6 号审计已抓）。
- Gmail 推送：`POST users/me/watch { topicName, labelIds }`，通知 payload `{ emailAddress, historyId }`，再 `GET users/me/history?startHistoryId=…&historyTypes=messageAdded`（Gmail sync guide，6 号审计已抓）。
- Instantly v2 webhook `reply_received`（含 `email_id`、`campaign_id`），回信 `POST /api/v2/emails/reply { reply_to_uuid, eaccount, subject, body }`（6 号审计）。
- 结果不确定：Stripe 幂等文档——连接错误/超时/5xx 的结果未知，只能用同一个键重试（6 号审计已抓）。

**在我们代码里哪里调用**
- 发信不确定、线程头：W1 分支（pr-mailsend.md）新模块 `send-outcome.ts writeOutcomeUnknown`、`gmail-message.ts gmailReplyHeaders`，`mcp-connector.ts sendGmail` 返回 `outcome: "uncertain"` 并走现有 `settleUncertainEffect`。
- 回信送达：#1943 已在 stage 加 `mail-push.ts receiveInstantlyPush`（:63-76）和 `receiveGmailPush`（:192-221），但两者都只是触发 `recruitingCheckinStartJob` / `sweepRecruitingCheckins`，check-in 遇忙仍 30 s 后再来（`recruiting-checkin.ts:324-331`），Gmail 通知的 `historyId` 没用，仍整串重读。改：check-in 写会话输入时用 `kind: "followUp"`（忙时直接进当前 run，闲时开 run，第 12 行），删 :324-331 的忙等；Gmail 存每个邮箱的 `historyId`，用 `history.list` 只取新消息。
- 退信/自动回复：删 `core/src/recruiting-reply-sorting.ts:22-35` 的标题正则，改读头 `Auto-Submitted`（RFC 3834）和 DSN `multipart/report`（RFC 3464 没抓到）——这是结构化字段，不是人写的字。
- 不再联系：第二部分。

**代码草图**
```ts
// receiveGmailPush 之后
const { historyId } = decodePush(payload);
const added = await gmail(`/history?startHistoryId=${stored}&historyTypes=messageAdded`);
for (const reply of matchToRoles(added)) await submitConversationWakeOnce(tx, reply.session,
  { kind: "followUp", trigger: "recruiting_checkin", payload: { text, internal: true, wakeKey: `mail:${reply.id}` } });
```

**模型和页面看到什么**
- 模型：候选人回信几秒内作为一条输入进岗位会话（正在跑也一样，下一回合边界）；发信超时得到 "The email to X has an unknown outcome …"。
- 页面：回信马上出现在岗位里；不确定的发送卡显示"结果未知"，读回邮箱前不能再发。

### 20. 约面

**API**
- Google Calendar `POST https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events?sendUpdates=all|externalOnly|none`；客户端可自带 `id`（base32hex `a-v0-9`，5–1024 位，每个日历唯一；文档说不保证创建时一定检测到冲突）；`extendedProperties.private` 只在本日历这份副本可见（本次抓过 events.insert）。
- 读空档 `POST /calendar/v3/freeBusy { timeMin, timeMax, timeZone, items:[{id}] }`（本次没抓，按 v3 参考写）。
- 读回：`GET /calendars/{id}/events/{eventId}`；或 `events.list?privateExtendedProperty=planId=<id>`（本次没抓）。
- 我们走的是 Google Calendar MCP `create_event`（没有 id 或幂等字段，5 号审计已抓），所以 MCP 路径只能按时间和参会人读回。

**在我们代码里哪里调用**
- `db/recruiting-scheduling.ts prepare`（:821-843）要求先读空档且时间完全一致 → 删这个前置条件；空档冲突作为事实写在卡上（`google-calendar-approval.ts:78-83` 已经是"给招聘方决定，不拦"）。
- `calendar-preflight.ts`（:29-48, :198-216）批准后再拦一次 → 删；Cal.com 自己会拒绝已被占的时间。
- 结果不确定：`db/recruiting-scheduling.ts:594-602` 的 uncertain 改成读回：用 `get_event` / `list_events` 按计划的时间和参会人找（`googleEventMatches` 已存在），找到就记成功，找不到才记未发。
- 能走 REST 的连接：`events.insert` 带 `id = planIdBase32`，重复就是同一个事件。

**代码草图**
```ts
// 批准后执行（服务端）
const res = await calendar.create_event({ ...plan.event, notificationLevel: "ALL" }).catch(unknown);
if (res === UNKNOWN) {
  const found = (await calendar.list_events({ timeMin: plan.start, timeMax: plan.end }))
    .find((e) => googleEventMatches(e, plan));
  return found ? settle(plan, "sent", found.id) : settle(plan, "not_sent");
}
```

**模型和页面看到什么**
- 模型：约面卡批准后下一输入里是 `{"status":"sent","eventId":"…"}` 或 `{"status":"not_sent"}`，不再有"先调 get_availability"这类话。
- 页面：招聘方说"周二 15:00"就直接出卡，卡上写有没有冲突；不会因为不确定而发第二封邀请。

### 21. 评测

**API**
- Anthropic《Demystifying evals for AI agents》：客户面 agent 用 pass^k；评测要跑和生产同一个系统；基础设施失败和 agent 失败分开（6 号审计已抓）。tau-bench：模拟用户是模型（没抓，经该文转引）。
- Pi：`MemorySessionRepo`（`harness/session/memory.d.ts:31-39`，`create(options, context): Promise<Session>`）可以给 `AgentHarness.create` 一个内存会话，不用 Postgres。

**在我们代码里哪里调用**
- `packages/testkit/src/evals/runner.ts`（:27 `runtime: AgentRuntime`，:861 `runtime.abort`）跑的是 `PiAgentRuntime`（旧循环）。改：runner 调生产的 `runSessionHost`（或抽出的 `openSessionLane`），会话用 `MemorySessionRepo`，工具是第 7 行的同一批模块。
- 判分：`infra/acceptance/simulated-customer.mjs runOne`（:1426-1467）只有 `InfraError` 算"没跑"，其他异常算失败；`regression.mjs:1483` 只在 `blocks: true` 且连续两次通过后才挡发布。
- intake 用例：`packages/testkit/src/evals/cases.ts:647-680` 改成"先搜后问"（P14、11-15 决定）。

**代码草图**
```ts
// runner.ts
const session = await new MemorySessionRepo().create({ id: caseId }, BACKGROUND_CONTEXT);
const { harness } = await AgentHarness.create({ ...productionConfig(caseBot), session }, BACKGROUND_CONTEXT);
const lane = await harness.lane(SESSION_LANE, BACKGROUND_CONTEXT);
await deliverInput(lane, caseInput, BACKGROUND_CONTEXT);   // 和生产同一个函数
const passed = await Promise.all(range(k).map(() => runOnce(caseId))).then((r) => r.every(Boolean)); // pass^k
```

**模型和页面看到什么**
- 模型：和生产一样的提示、工具、钩子。
- 页面：评测报告里每个用例写 pass^k，环境失败单独列成"没跑"。

---

## 第二部分："缺口"表里机制不同的几行

### 22. 发信结果（不确定就记"结果未知"）

**API**
- Stripe 幂等：连接错误或超时之后结果未知，只能用同一个键重试（docs.stripe.com/api/idempotent_requests，6 号审计已抓）。
- Pi：`replay: "never"` 的工具在恢复时不重跑，得到中断标记 "the external outcome is unknown"（`runtime/drive/tools.js:7, 344-358`）；`invocation.setMemo(name, value)` 可在发出前存"已发出请求"（`types.d.ts:74-75`）。

**在我们代码里哪里调用**
- W1 分支 pr-mailsend：`send-outcome.ts writeOutcomeUnknown(error)`（请求已发出、且不是 <500 回复或没连上时 = 未知），`sendGmail` / `writeInstantly` 返回 `outcome: "uncertain"`，executor 现有 `settleUncertainEffect` 记下；`own-mailbox-sends.ts` 在读回之前拒绝第二封。
- 工具迁成 Pi 工具后：发出 POST 前 `invocation.setMemo("sent", true)`，恢复时 Pi 给中断标记，external effect 仍是 uncertain。

**代码草图**
```ts
await invocation.setMemo("request", { at: Date.now(), to });
try { return ok(await post()); }
catch (e) { if (writeOutcomeUnknown(e)) return { content: [{ type: "text", text: `The email to ${to} has an unknown outcome.` }], details: { outcome: "uncertain" } }; throw e; }
```

**模型和页面看到什么**
- 模型："The email to X has an unknown outcome: the request was sent to Gmail and no confirmation came back."（pr-mailsend 原文）。
- 页面：发送记录显示"结果未知"；读回邮箱确认没发出之前，同一个人不会出第二张发送卡。

### 23. 排除名单（P7）

**API**
- Exa `input.exclusion: object[]`（guide 示例 `[{"animal":"goat"}]`），文档没写上限（5 号审计 create-run 页）。我们传 `{ linkedin_url }`。

**在我们代码里哪里调用**
- `recruiting-research.ts prepareAgentRun`（:425-429）`take: AGENT_RUN_EXCLUSION_LIMIT`（500，:309-310），无 `orderBy`。改：删 `take` 和常量，全部 `linkedin:` 键都发。若将来 Exa 真的报"太大"，记一条失败事实（P11），不悄悄截。

**代码草图**
```ts
const saved = await prisma.recruitingCandidate.findMany({
  where: { roleId, role: { id: roleId, spaceId: actor.spaceId, userId: actor.userId } },
  select: { candidateKey: true } });                          // 不再 take: 500
```

**模型和页面看到什么**
- 模型：无变化（排除名单模型看不到）。
- 页面：大岗位里同一个人不会再出现第二次。

### 24. Jev 判断（P3 / P11）

**API**
- 参考是我们自己的原则：一人一次请求、全文、每条要求四档（strong / partial / not stated / no）+ 证据；没判到的人标"未检查"（AGENTS.md P3、P11）。没有外部 API。

**在我们代码里哪里调用**
- `recruiting-criteria-check.ts`：删 `PROFILE_CHARS = 6_000`（:17）及 :130、:150、:199 的 `slice`；删 `MOST_PEOPLE = 120`（:19）整批不判；删 12 s 总限（:192, :213）。每个人单独一个后台 job（第 12 行的同一机制，`jobKey = judge:<roleId>:<candidateKey>`，替代 :270-282 进程内的 `Set`）；超时或读档失败写 `{ checked: false, reason }` 到候选人行。
- `judge.ts:61-97` 五档改四档，删"两小时内"这条固定规则（P4）。

**代码草图**
```ts
await jobs.enqueue({ name: "recruiting.judge", payload: { roleId, candidateKey },
  replaceKey: `judge:${roleId}:${candidateKey}`, keepExisting: true });
// 处理器：const profile = await fullProfile(key);  // 不截断
// 失败：await markJudge(roleId, key, { checked: false, reason: "profile_read_failed" });
```

**模型和页面看到什么**
- 模型：候选人记录里每条要求一个四档结果 + 证据，或 `checked: false` 和原因。
- 页面：没检查的人明确显示"未检查"，不会像检查过。

### 25. 一个数（P5）

**API**
- 原则 P5：只有一个数 N = 符合要求且已展示给招聘方的人。

**在我们代码里哪里调用**
- `recruiting-round-check.ts`（:122-149）和 `executor.ts:6300-6323` 返回 `counted, turnedDown, fitNotShownYet, notGradedYet, newToResults, alreadyInResults, notShownHere` 七个数；`roundCountLine`（:212-236）发"已展示 N、被你拒 T、计入 C"。改：工具结果只留 `counted` 一个数 + 名单；`roundCountLine` 只写一个数；`listedBeforeRound`（:281-330）用正则读 bot 自己的回复 → 改读结构化的"已展示"记录（Results 里的 shown 标记）。

**代码草图**
```ts
return { counted, people: newPeople.map(row) };   // 不再有其他计数
```

**模型和页面看到什么**
- 模型：`{"counted": 7, "people": [...]}`。
- 页面：进度只有"已找到 7 / 10"一个数，和名单一致。

### 26. 不再联系

**API**
- Instantly v2 block list：`POST /api/v2/block-lists-entries`、`POST /api/v2/block-lists-entries/bulk-create`、`GET /api/v2/block-lists-entries`、`DELETE /api/v2/block-lists-entries/{id}`（本次抓过列表页）。字段名 `bl_value`（邮箱或域名）来自 6 号审计经搜索得到；schema 页本次打不开（只有标题），所以字段名要在实现前对一次真实请求。
- 退订头：Instantly 活动字段 `insert_unsubscribe_header`（我们 clone 时已复制，`instantly-native-writes.ts:3600`）；Gmail 的 `List-Unsubscribe` / RFC 8058 没抓到。

**在我们代码里哪里调用**
- `outreach-stops.ts stopContact`（:173-245）现在 `DELETE /leads/{id}`（:228）。改：`POST /api/v2/block-lists-entries { bl_value: email }`，保留本地 stop 记录；不删 lead。`instantly-native-writes.ts:2966` 同样的删除也改。工具说明里 "Instantly has no per-lead stop"（:700）删。
- `campaignBody`（:693-703）创建活动时设 `insert_unsubscribe_header: true`。

**代码草图**
```ts
await rest("POST", "/block-lists-entries", { bl_value: lead.email });   // 不再 DELETE /leads/{id}
await recordStop(prisma, { roleId, email: lead.email, at: now });
```

**模型和页面看到什么**
- 模型：`{"stopped": "(email)", "blocked": true}`。
- 页面：联系记录保留；换岗位也不会再联系这个人（整个 Instantly 工作区都挡）。

### 27. 文字指挥模型（开发标准 7）

**API**
- 开发标准 7：代码写给模型的文字只写事实；怎么做写进指令和 skill。Workloop job 结束通知 "Job <id> ended (<status>)."（PRD §1.6）是这类文字的样子。Agent Skills：常驻规则在系统提示，任务做法在 skill，按描述按需读。

**在我们代码里哪里调用**
- 每处工具结果、唤醒、每回合提示里"say / tell / call again / never"这类句子：搬进 `recruiting-defaults.ts` 的共享规则或对应 skill，代码里只留事实。#1943 已改了一批，剩下的要在 stage 上重新列（第 8 行给了 grep）。已知还在的例子：`executor.ts:2651 connectAnswerFirst`、`session-tools.ts:634-637` ask_user 校验文字（2 号审计第 10 行）。
- 系统提示只列 agent 自己的工具：`system-prompt.ts` 里提到的工具名对照该 agent 的 `activeToolNames`。

**代码草图**
```ts
// 前： return { error: "Read the candidate with list_crm_candidates ... before requesting approval." }
// 后： throw new Error(`Candidate ${key} has no CRM record.`);
```

**模型和页面看到什么**
- 模型：结果只有事实；该怎么做在它的指令/skill 里。
- 页面：回答不再套路化。

### 28. 信息被卡住（只留四条护栏）

**API**
- Pi `before_tool` 只用于四条护栏的拒绝（`AH.d.ts:550-563`）；其余信息（卡片、打字、状态）作为输入或结果传给模型（P8、P9）。

**在我们代码里哪里调用**（7 号审计、2 号审计、5 号审计列出的拦截，逐个删）
- `executor.ts:2639-2652, 2651 connectAnswerFirst`：打字后不出连接卡 → 删，照常出卡。
- `executor.ts:5493-5508` + `approval-effect.ts:370-422` 同类批准自动拒 → 删。
- `executor.ts:4064-4072` 重放队列拒绝 → 删（setup 已排空）。
- `db/recruiting-scheduling.ts:821-843` 约面要先读空档、`calendar-preflight.ts:29-48, 198-216` 批准后再拦 → 删（第 20 行）。
- 留：`tool-gate.ts createToolGate` 里 owner 规则、关掉的工具、无人值守写记忆、`tool-checks.ts` 发送前检查；`guardrails.ts` 花费和时长。

**代码草图**
```ts
// executor.ts requestConnectionTool：删掉
// if (steeredText) return { error: connectAnswerFirst(steeredText) };
```

**模型和页面看到什么**
- 模型：不再收到"先回答再…"之类的拒绝。
- 页面：连接卡、约面卡按 agent 的调用出现；不用招聘方重说。

### 29. 自建 harness（3 万行）

**API**
- 即第 1、3、4、7、8、11、12 行的 Pi 接口合在一起：`AgentHarness.create`、`AgentHarnessTool.execute(…, context)`、`before_run / before_tool / after_tool / before_request`、`lane.accept / steer / followUp / requestAbort / resume / abort`；后台活和恢复按 Workloop §1.6、§1.11。

**在我们代码里哪里调用**
- 删：`executor.ts` 的 `openRunTurn` 和 `applyTool` 大闭包（:1429-9713，工具搬成第 7 行的模块后）；`pi-runtime.ts PiAgentRuntime`（:246-858，评测改用第 21 行后、自动复查和群聊评判删后）；`session-tools.ts toAgentTools` 桥；`run-turns.ts`。
- 留：`session-host.ts`、`session-config.ts`、`guardrails.ts`、`tool-gate.ts`、`run-projection.ts`、`harness-models.ts`、招聘业务服务和它们的工具模块。

**代码草图**
```
recruiter input → db SessionInput → session-host.deliverInput → lane.accept/steer
  → Pi loop → AgentHarnessTool.execute(ctx.abortSignal) → 业务服务
  → before_tool(护栏) / after_tool(isError) → events → run-projection → 页面
```

**模型和页面看到什么**
- 模型：只有 Pi 一条路径构造的请求。
- 页面：同一批产品事件；不再有两套循环各自写的差异。

---

## 和计划页对不上的地方（改页面时要一起改）

1. "模型调用 / 模型重试" 两格写 "Pi 流选项带首包/空闲/总超时"：Pi 只有 `timeoutMs`（HTTP 请求超时）和 abort signal；首包/空闲是我们 provider 包装里的 watchdog（W1 pr-modelcalls 用 `codexStreamIdleWatchdog`）。
2. "记忆" 一格写 "6 个写记忆的工具"：stage 上只有一个 `memory` 工具（Anthropic 形状），8 号审计已核实；真问题是"loaded into every run"不真、`scratchpad` 还在。
3. "Skill" 一格写 "交给 Pi resources.skills"：Pi 的 `resources.skills` 只服务 `lane.skill(name)`，列表要我们自己用 `formatSkillsForSystemPrompt` 放进系统提示，压缩后重附 skill 正文 Pi 没有。
4. "卡片" 一格写 "答案就是下一个输入"：这是 Pi 能做到的形状（`terminate` + 下一次 accept）；Claude Code 的"答案是暂停调用的结果"在 Pi 里没有对应 API。
5. "回信送达" 一格写 "5 分钟轮询"：#1943 已在 stage 加了 Instantly webhook 和 Gmail watch，但送进会话仍是"忙就 30 s 再来"，Gmail 的 `historyId` 没用。
6. "搜索" 一格写 "可 stop"：Exa `/stop` 只支持 effort high / xhigh / ultra；我们的首轮用 low，停止默认要用 `/cancel`（不返回结果）。
7. 第 12、19 行把 job 结束和回信都写成 `followUp` 输入：闲时由 `drainInbox`（`session-host.ts:612-617`）取出开 run，忙时进当前 run；但 Stop 之后 `parked` 期间不会送达，要和第 3 行的改动一起上。
