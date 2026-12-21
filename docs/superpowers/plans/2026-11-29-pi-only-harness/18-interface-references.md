# 每个能力一个接口：照抄的参考设计

> 更正（2026-11-29，评审第 1 轮）：§5“我们怎么对上”和“不许多加”里“回答作为下一次输入”“不做会话树手术”被维护者的决定取代：回答就是暂停那次调用的结果，`session-host.ts` 的拼接（4e4d8df :209-383）保留为我们自己的代码。以 plan.md §5 R1、§5b、§5c 为准。

读的代码：rakazo `origin/stage` a148478（下文 `file:line` 都按这个提交）。
和 17 号的分工：17 号已经逐行读过 Pi 0.87.1 `AgentHarness`、graphile-worker 0.17.3、oRPC 1.15 的签名并写了"改完以后怎么调用"；本篇不重抄那些签名，只引用 17 号的节号，补上 17 号没有的参考方（Supabase / PostgREST / Prisma、Nylas、OpenAI Agents SDK、Claude Agent SDK、MCP、Temporal、Vercel AI SDK、Greenhouse、Azure 事件溯源、TanStack Query、Anthropic memory tool、agentskills.io），并给每个能力定**一个**接口。

每个 `###` 五段：**参考**（名字 + URL 或包内 `path:line`）/ **接口形状**（类型、签名，只写短的）/ **它保证什么** / **我们怎么对上**（stage 上现在的入口、要改什么）/ **不许多加**（参考里没有、我们也不要的东西）。

本次抓取情况：
- 抓到：Supabase RLS、Supabase Realtime Postgres Changes、PostgREST `auth.rst` / `transactions.rst`（GitHub 原文）、Prisma `row-level-security` 示例 README 和 `script.ts`、Nylas send-email、OpenAI Agents JS human-in-the-loop、Claude Agent SDK user-input / streaming input / TypeScript 参考 / model-config、Claude Code hooks（`defer` 一节）、Temporal TypeScript message-passing、Vercel AI SDK provider-management、Greenhouse Harvest、Azure 事件溯源模式、TanStack persistQueryClient、Anthropic memory tool、agentskills.io specification、graphile-worker `tasks.md`。
- 未抓到：`https://docs.postgrest.org/en/stable/references/auth.html` 和 `/en/v12/...`（HTTP 429；改读了 `https://github.com/PostgREST/postgrest/blob/main/docs/references/auth.rst` 原文，内容相同）；Nylas 发送接口的**响应字段**（页面没写，参考页没再抓）；Greenhouse Harvest v3（只读了 v1/v2 页，页面自己写"v1/v2 将在 2026-08-31 移除"，所以字段要按 v3 再核一次）。
- 本次没有重抓、转引 17 号的：Gmail send/threads/watch/history、Instantly v2 webhook 和 reply、Stripe 幂等、Exa agent runs（create/get/stop/cancel）、Workloop PRD、oRPC `withEventMeta`/`lastEventId`。

---

### 1. 按租户隔离的数据读写

**参考**
- Supabase "Row Level Security"：https://supabase.com/docs/guides/database/postgres/row-level-security
- PostgREST 角色切换：https://github.com/PostgREST/postgrest/blob/main/docs/references/auth.rst:13-73（authenticator / anon / user 三种角色，`SET LOCAL ROLE`），`docs/references/transactions.rst:147-161`（`current_setting('request.jwt.claims', true)`）
- Prisma 官方示例 `prisma-client-extensions/row-level-security`：README + `script.ts`（https://raw.githubusercontent.com/prisma/prisma-client-extensions/main/row-level-security/script.ts）

**接口形状**
```sql
-- Supabase / PostgREST：策略只读"本事务的身份"，不读调用方传的参数
create policy p on t for all
  using ((select auth.uid()) = user_id)          -- 读、改、删能看到哪些行
  with check ((select auth.uid()) = user_id);    -- 写进去的新行必须满足
-- PostgREST 每个请求：BEGIN; SET LOCAL ROLE <jwt.role>; set_config('request.jwt.claims', <json>, true); <query>; COMMIT
```
```ts
// Prisma 示例：一个"带身份的客户端"，每条查询包进事务并先 set_config(..., is_local = true)
function forCompany(companyId: string) {
  return Prisma.defineExtension((p) => p.$extends({ query: { $allModels: {
    async $allOperations({ args, query }) {
      const [, r] = await p.$transaction([p.$executeRaw`SELECT set_config('app.current_company_id', ${companyId}, TRUE)`, query(args)]);
      return r; } } } }));
}
```

**它保证什么**
- 隔离在数据库里执行，不靠应用代码里的 `where`；第三方工具直连也一样受约束（Supabase）。
- 身份是**事务级**的（`SET LOCAL` / `set_config(..., true)`），事务结束自动失效，连接池复用不串号（PostgREST、Prisma 示例）。
- `USING` 不匹配 → 静默 0 行；`WITH CHECK` 不匹配 → 报 `42501`（Supabase）。
- 连接角色本身权限极小（authenticator `NOINHERIT NOSUPERUSER`）；能绕过 RLS 的只有显式 `bypassrls` 角色，且不进浏览器（Supabase / PostgREST）。
- 性能：策略里的函数包一层 `(select ...)` 让每条语句只算一次；策略用到的列要有以它开头的 btree 索引（Supabase）。
- Prisma 示例自己写的限制：每条查询各开一个批事务，显式 `$transaction()` 可能不按预期；示例"不用于生产"。

**我们怎么对上**
- 已经是这个形状：`packages/db/src/actor-db.ts` `withDatabaseActor`（:58-89，AsyncLocalStorage 绑定身份，连流式迭代器一起绑）、`bindIdentity`（:98-108，`set_config('app.user_id'|'app.space_id', $, true)`）、`createActorDb`（:110 起，连接时自检：角色不能是表 owner、不能 bypassrls，策略数必须等于 `actorRlsTables.length`，:115-150）；策略在 `packages/db/prisma/rls/first-batch.sql`（`rakazo_actor_isolation`，`USING` + `WITH CHECK` 两边都写，成员函数 `SECURITY INVOKER` + 固定 `search_path`）。这比 Prisma 示例更严（Prisma 示例没有"连接自检"）。
- 只用在 API：`apps/api/src/router.ts:1150, 1163` 的 `authed` 中间件；`apps/api/src/app.ts:644-651` 只在配了 `ACTOR_DATABASE_URL` 时启用，否则退回特权 `prisma`。worker（agent 和所有工具实际跑的地方）用 `apps/worker/src/index.ts:127` 的特权 `createDb`，隔离靠各处手写 `where`（11 号审计 D5 已列）。
- 改什么（就是 11 号审计"类 C"，这里只给接口）：**唯一入口** = `withDatabaseActor(actor, fn)` + `createActorDb` 的客户端；worker 执行一个 run 的工具时用 run 的 actor 包一层（Pi 工具 `execute` 里拿 `toolContext.actor`，17 号 §7）；没有 RLS 的会话 / 记忆表（`conversation_sessions`、`session_*`、`memory_documents`、`memory_revisions` 等，11 号附录）补进 `actorRlsTables` 和 `first-batch.sql`。特权客户端只留给认证、作业队列、租约和跨账号后台任务——和 Supabase "service role 只在服务端、只做必须绕过的事"一致。
- 已核实：stage 上 `withDatabaseActor` 除 router 两处外没有别的调用方（`git grep`）。

**不许多加**
- 不写自己的"仓库层 / unit-of-work"去替代 RLS（参考方把隔离放在数据库里，应用层不再判断归属）。
- 不加 `or user_id is null` 一类放行分支（Supabase 原文警告会"returns every row to any request without a user ID"）。
- 不把身份放进会话级 `SET`（必须事务级），不让特权客户端在缺 actor 时兜底（`actor-db.ts:91-95` 已经抛错，保持）。
- 不用视图绕 RLS（Postgres 15+ 要 `security_invoker = true`）。

---

### 2. 对外发送（Gmail / Instantly）

**参考**
- Nylas v3 发送：https://developer.nylas.com/docs/v3/email/send-email/ —— `POST /v3/grants/{grant_id}/messages/send`
- Gmail `users.messages.send` + threads、Instantly v2 `emails/reply`、Stripe 幂等：转引 17 号 §19、§22（6 号审计已抓）
- 确认这一步：OpenAI Agents JS human-in-the-loop（https://openai.github.io/openai-agents-js/guides/human-in-the-loop/）；Claude Agent SDK `canUseTool`（https://code.claude.com/docs/en/agent-sdk/user-input）

**接口形状**
```http
POST /v3/grants/{grant_id}/messages/send            (Nylas)
Idempotency-Key: <key>
{ to:[{name,email}], subject?, body?, reply_to_message_id?, send_at?, tracking_options?, cc?, bcc?, custom_headers? }
```
```ts
// OpenAI Agents JS：工具声明要批准 → run 以 interruption 结束 → 人决定 → 用同一份 state 继续
tool({ ..., needsApproval: true | (async (runContext, args) => boolean) })
result.interruptions            // RunToolApprovalItem[]
state.approve(item) / state.reject(item, { message })
await run(agent, state)         // 用原来的顶层 agent 恢复；state.toString() / RunState.fromString(agent, s)
// Claude Agent SDK
canUseTool(toolName, input, { signal, suggestions }) =>
  { behavior: "allow", updatedInput } | { behavior: "deny", message }
```

**它保证什么**
- 需要批准的工具在**决定存下之前不执行**（OpenAI）；deny 的理由作为工具结果给模型（Claude SDK）。
- 同一个幂等键重试不会发第二封（Nylas `Idempotency-Key`；Stripe：连接错误 / 超时 / 5xx = 结果未知，只能用同一个键重试）。
- 发送是同步的：请求一直挂到邮件服务商接受或拒绝；客户端超时要 ≥150 s；429 不自动重试，带 `Retry-After`；503 要退避（Nylas）。
- 回信：Nylas 用 `reply_to_message_id` 自动补 `In-Reply-To` / `References`；Gmail 要自己给 `threadId` + 两个头 + 同主题（17 号 §19）。
- 定时发送返回 `schedule_id`，送达前 10 s 内还能 `DELETE .../messages/schedules/{id}`；结果总会发 `message.send_success / send_failed` 事件（Nylas）。
- 服务端批准流程：完整快照留在服务端，审批人身份独立验证，每个待批请求**原子地消费一次**再恢复；反序列化不做认证（OpenAI 原文）。

**我们怎么对上**
- 一个接口三步，全部落在现有 `ExternalEffect`（`packages/db/prisma/schema.prisma:949-979`：`idempotencyKey @unique`、`status`、`request`、`result`）：
  1. `propose(actor, { channel: "gmail"|"instantly", to, subject, body, threadRef?, sendAt? }, key = invocation.invocationId)` → 建 effect + 发送卡，工具结果 `terminate: true`（17 号 §10，对应 OpenAI 的 interruption）。
  2. 招聘方按"发送" → `packages/db/src/events.ts:1230 answerRunInput` 原子地把 effect 置 approved（对应 OpenAI 的"原子消费一次"）→ 服务端按卡上原样内容执行 `send(effect)`，`Idempotency-Key = effect.id`。
  3. `send` 返回 `Receipt = { status: "sent" | "failed" | "unknown", providerMessageId?, threadId? }`；`unknown` 走 `packages/adapters/src/approval-effect.ts:280 settleUncertainEffect`，读回邮箱前同一个人不出第二张卡。
- 现有入口：`packages/adapters/src/mcp-connector.ts:2014 sendGmail`、`own-mailbox-sends.ts:100 ownMailboxSendRefusal` / `:121 recordOwnMailboxSend`、`product-sends.ts:25`、`instantly-native-writes.ts`。W1 分支 pr-mailsend 已做 `writeOutcomeUnknown` 和 Gmail 回信头（17 号 §22）。改的是：Gmail 和 Instantly 都从这一个 `send(effect)` 出去，返回同一个 `Receipt`。
- Gmail API 本身没有幂等头（17 号 §19 没写到；本次没抓），所以"不确定"只能靠读回；Nylas 有 `Idempotency-Key`，将来换成 Nylas 时直接用 effect id。

**不许多加**
- 不抄 OpenAI 的 `alwaysApprove` / 粘性批准：P17 规定一次批准只管一次发送。
- 不给内部动作出卡（保存、去重、记录、草稿、记忆都不批准，P17）。
- 不加第二个模型复查（`ExternalEffect.reviewModel` / `reviewDecision` 那条路，17 号 §10 已列删）。
- 不在客户端重试 429 / 超时之外再自己"补发"；不确定就是不确定。

---

### 3. 外部事件送进会话（回信、job 结束、插话）

**参考**
- Pi `lane.accept / steer / followUp / nextRun / requestAbort`：转引 17 号 §1-§3（`AH.d.ts:85-89, 124-129, 644-661`）
- Workloop PRD inbox：转引 17 号 §1、§12（PRD §2.3、§1.6-§1.7）
- Claude Agent SDK streaming input：https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode；`SDKUserMessage`：https://code.claude.com/docs/en/agent-sdk/typescript（抓下来的 `typescript.md:1780-1828`）
- 对照：Temporal Signals：https://docs.temporal.io/develop/typescript/message-passing

**接口形状**
```ts
// Claude Agent SDK：会话的输入就是一个用户消息流
type SDKUserMessage = { type: "user"; uuid?; message: MessageParam; parent_tool_use_id: string | null;
  shouldQuery?: boolean; priority?: "now" | "next" | "later"; origin?: SDKMessageOrigin; ... };
query({ prompt: AsyncIterable<SDKUserMessage> }); conversation.interrupt();
// Temporal
const s = wf.defineSignal<[Input]>("name"); wf.setHandler(s, (input) => {...});  // 无返回值
await handle.signal(s, input);              // 服务端接受即返回，写进 Event History
client.workflow.signalWithStart(wf, { workflowId, signal: s, signalArgs: [...] });
```

**它保证什么**
- Claude SDK：工具调用期间发来的消息在这些工具结束后进模型；`next`（默认）= 本回合内读，回合先结束就开下一回合；`later` = 等回合结束作为新回合；`now` = 能挪去后台的活挪走，否则打断回合再读。`shouldQuery: false` = 只记进转录、不触发回合，合并到下一条会触发的消息里。`interrupt()` 之前发的、还没读的消息在被打断的回合结束后照样送到。
- Temporal：`signal` 在服务端**接受即持久**（写 `WorkflowExecutionSignaled`）后才返回；处理函数不能返回值；只能发给没关闭的 workflow；`signalWithStart` 原子地"没有就启动、然后送信号"。（页面没有写"保证按序"，不引用这一点。）
- Pi：忙时 `accept` 返回 `LaneBusy`，`steer` 在一个工具批次之后进模型，`followUp` 等 run 结束（17 号 §2）。

**我们怎么对上**
- 唯一入口 = 一行 `session_inputs`：`packages/db/src/session-inputs.ts:83 submitConversationWakeOnce(tx, sessionKey, { kind, trigger, payload: { text, internal, wakeKey } })`。写入提交了 = Temporal 的"signal 已接受"；`wakeKey` 唯一 = 只送一次；同一事务再入队 `session.drive` = `signalWithStart`。
- 投递：`packages/adapters/src/agent-session/session-host.ts:399 deliverInput` 把 `kind` 映射到 Pi：`message` → 闲 `accept` / 忙 `steer`（= Claude SDK `next`）；`followUp` → `lane.followUp`（= `later`）；`stop` → `requestAbort` 后把取出的 steer/followUp 用 `nextRun` 放回（= `interrupt()` 后未读消息照样送到）。`shouldQuery: false` 对应现在 `payload.internal`。
- 外部来源都只写这一行：`mail-push.ts:63 receiveInstantlyPush`、`:192 receiveGmailPush`（现在触发 check-in job，check-in 忙时 30 s 再来，17 号 §19 已列改为直接 `followUp`）、后台 job 结束（17 号 §12）。
- 要改：Stop 之后 `parked` 不 drain（17 号 §3）；`priority: "now"` 我们暂不做（Pi 没有"挪去后台"，见 17 号 §2），长工具改后台就够了。

**不许多加**
- 不加 Temporal Update 那种"同步拿结果"的输入；输入只有事实，没有返回值。
- 不在代码里读消息正文决定送不送、什么时候送（P9）；只看 `kind` / `wakeKey` / `trigger` 这些结构化字段。
- 不保留第二、第三条唤醒路径（忙就 30 s 再来、每分钟唤模型调 `agent_run`，17 号 §12 已列删）。

---

### 4. 工具结果的形状

**参考**
- Pi `AgentToolResult`：`packages/adapters/node_modules/@earendil-works/pi-agent-core/dist/types.d.ts:366-378`；throw → `isError`：转引 17 号 §8（`execution/tools.js:68-72`）
- MCP `CallToolResult`：`node_modules/.pnpm/@(email)…/dist/esm/types.js:1289-1317`
- Anthropic `ToolResultBlockParam`：`node_modules/.pnpm/@(email)…/resources/messages/messages.d.ts:2638-2651`

**接口形状**
```ts
// Pi
interface AgentToolResult<T> { content: (TextContent | ImageContent)[]; details: T; usage?: Usage; terminate?: boolean }
// 失败：execute 里 throw，Pi 变成 { content:[{text: error.message}], isError: true }
// MCP
CallToolResult = { content: ContentBlock[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta? }
// Anthropic
ToolResultBlockParam = { type: "tool_result"; tool_use_id: string; content?: string | Block[]; is_error?: boolean }
```

**它保证什么**
- 工具自己的失败放在**结果里**、标 `isError: true`，不是协议级错误，"否则模型看不到出错、没法自己改正"；只有"找不到工具"这类才走协议错误（MCP `types.js:1308-1315`）。Pi 的规则相同："Throw on failure instead of encoding errors in content"（17 号 §8）。
- 工具声明了 `outputSchema` 时，`structuredContent` 必须有且符合 schema；没有时 `content` 必须有（MCP `types.js:1291-1301`）。
- Pi 的 `details` 只给日志和界面，不进模型上下文；`terminate` 只有一批里**每个**结果都设时才停（`types.d.ts:369-377`）。
- 到 Anthropic 时 `is_error` 原样来自 `isError`（17 号 §8，pi-ai `anthropic-messages.js:935`）。

**我们怎么对上**
- 一个形状 = Pi `AgentToolResult`：成功 `content`（模型读的那份 JSON 文本）+ `details`（同一份对象，给 run 投影和界面，对应 MCP `structuredContent`）；失败 throw。MCP 工具的结果按 `isError` / `structuredContent` 原样映射，不再包一层。
- 现在：`agent-session/session-tools.ts` `toAgentTool`（:701 调 `host.request.executeTool`）把旧执行器的返回包成 Pi 结果；`agent-session/guardrails.ts:99` 的 `after_tool` 在 W1 分支（pr-toolerrors，c935238）里把 `details.error` / MCP `isError` 统一成 `isError: true`。工具改成 `AgentHarnessTool` 之后（17 号 §7），新工具直接 throw，`after_tool` 的兼容判断只留给 MCP 工具。
- 正文只写事实（开发标准 7）：剩余的"下一步怎么做"类文字按 17 号 §8 的 `rg` 命令再清一次。

**不许多加**
- 不加自己的 `status` / `ok` / 错误码字段去重复 `isError`；不把失败写成成功形状（`{ ok: false }` 但 `isError` 为假）。
- 不在结果文字里写指令（"请再调用…"、"告诉招聘方…"）。
- `details` 不复制进 `content`；`content` 不放模型用不上的内部 id 堆。

---

### 5. 问用户（卡片）

**参考**
- Claude Code `AskUserQuestion`：https://code.claude.com/docs/en/agent-sdk/user-input（"Question format"、"Limitations"）；`defer`：https://code.claude.com/docs/en/hooks（"Defer a tool call for later"，抓下来的 `hooks.md:2182-2217`）
- OpenAI Agents JS interruptions / `RunState`：https://openai.github.io/openai-agents-js/guides/human-in-the-loop/
- MCP elicitation：`@modelcontextprotocol/sdk` 1.30.0 `dist/esm/types.js:1731-1783`（form / url 两种请求），`types.d.ts:5381-5401`（`ElicitResult`）
- Pi：`terminate: true` + 下一次 `accept`（17 号 §9）

**接口形状**
```ts
// Claude Code AskUserQuestion 输入
{ questions: [{ question: string; header: string /*≤12 字符*/; options: [{ label; description; preview? }] /*2-4 个*/; multiSelect: boolean }] /*1-4 个*/ }
// 回答 = 同一工具调用的输入补上 answers（工具结果就是答案）
{ behavior: "allow", updatedInput: { questions, answers: { [question]: label | label[] | 自由文字 }, response?: string } }
// Claude Code 进程外回答：PreToolUse hook 返回 permissionDecision:"defer"
// → result { stop_reason: "tool_deferred", deferred_tool_use: { id, name, input } }，待答调用留在转录里
// → claude -p --resume <id>，hook 返回 "allow" + updatedInput(答案)，工具执行、继续
// MCP
elicitation/create { mode?: "form"; message; requestedSchema: { type:"object"; properties: {平铺的 string|number|boolean|enum}; required? } }
ElicitResult { action: "accept" | "decline" | "cancel"; content?: Record<string, string|number|boolean|string[]> }
```

**它保证什么**
- 问题和选项由模型生成，应用只负责显示和回传；应用不能往这个流程里塞自己的问题（Claude Code 原文）。
- 回答是**那个暂停调用的结果**（Claude Code、OpenAI 都是）；`defer` 只在一回合只有一个工具调用时生效，没有超时，会话留盘 30 天；没答好可以再 `defer`，带新 prompt 恢复时模型不拿结果直接答 prompt（`hooks.md:2186-2217`）。
- 用户可以不按选项答：Claude Code 有 "Other" 自由文字和 `response`；MCP 区分 `accept` / `decline` / `cancel` 三种结局。
- OpenAI：未决的项会让 run 再次暂停；快照要在服务端存、原子消费一次。

**我们怎么对上**
- Pi 没有"暂停中的工具调用"（17 号 §9 已核实），所以我们只能做 Claude Code `defer` 的等价物：卡片工具结果 `terminate: true`（"问题 c_12 已显示"），回答作为下一次输入。这是唯一和参考不同的地方，原因是底座。
- 一个接口：
  - 卡片工具输入 = `AskUserQuestion` 的 `questions` 形状原样（1-4 问、2-4 选项、`header`、`multiSelect`）。
  - 回答 = MCP `ElicitResult` 形状 `{ cardId, action: "accept"|"decline"|"cancel", answers?: {[question]: label|label[]|text}, response?: string }`，由 `deliverInput` 作为一条结构化输入 `accept` 进下一 run（17 号 §9 的 `[answer to c_12]`）。按钮和打字都走这一条。
- 现在：`session-host.ts` `cardAnswerPrompt` / `messageAnswersCards`（:224-374）用 `lane.navigateTree` 回退再替换占位结果（会话树手术）→ 删；`CARD_TOOL_NAMES`（`session-tools.ts:425-429`）的几个卡片工具统一成上面的输入形状。发送卡（§2）用同一机制，只是 `answers` 换成批准 / 拒绝。

**不许多加**
- 不做会话树手术去伪造"答案就是那次调用的结果"。
- 不加固定问卷、必问项（P4、P14）；不为内部动作出卡（P17）。
- 不超出参考的数量上限（4 问 × 4 选项），不加我们自己的卡片字段（截止时间、优先级、提醒次数）；提醒只由 run 投影按卡片 id 发一次（17 号 §9）。

---

### 6. 后台活

**参考**
- graphile-worker 0.17.3：`node_modules/.pnpm/(email)…/dist/interfaces.d.ts:104-135`（`JobHelpers`）、`:210`（`Task`）、`:446-480`（`TaskSpec`）；任务语义：https://github.com/graphile/worker/blob/main/website/docs/tasks.md:20-51
- Workloop `BackgroundImmediate` / `wait{job_ids}`：转引 17 号 §12（PRD §1.6、§1.7）

**接口形状**
```ts
addJob(identifier, payload, spec?: { queueName?; runAt?; priority?; maxAttempts? /*默认 25*/; jobKey?;
  jobKeyMode?: "replace" | "preserve_run_at" | "unsafe_dedupe"; flags? })
type Task = (payload, helpers: JobHelpers) => Promise<void>
interface JobHelpers { job; logger; query(); withPgClient(); addJob(); abortSignal: AbortSignal; abortPromise: Promise<void> }
// Workloop：工具立刻返回 { id, status: "running" }；结束时向发起者排一次 "Job <id> ended (<status>)."；wait{job_ids,timeout_ms,mode} 领取后不再推送
```

**它保证什么**
- 任务函数正常返回 = 成功并删除；throw = 失败，按指数退避重排（`tasks.md:20-25`）。所以是**至少一次**：会重跑，不幂等的事（发邮件）要拆成小 job（`tasks.md:44-51`）。
- 任务里所有异步都要 `await`，不能有"脱缰"的 promise，否则提前算成功（`tasks.md:34-40`）。
- `jobKey` 同键只有一个；`unsafe_dedupe` = 只要有同键的 job（包括被锁的、永久失败的）就不新加；`replace` 更新全部属性（`interfaces.d.ts:466-475`）。
- 停机时 `helpers.abortSignal` 触发，任务应退出（`:123-128`，标为 experimental）。
- `queueName` 只在要串行时给，别用高基数值（`:447-452`）。
- Workloop：job 结束只通知一次，领取过就不再推。

**我们怎么对上**
- 一个接口 = 现有 `JobPublisher`（`packages/adapter-kit/src/interfaces.ts:281-285`：`enqueue / cancel / close`）+ `BackgroundJob`（`adapter-kit/src/types.ts:790-805`：`name, payload, availableAt?, replaceKey?, keepExisting?, maxAttempts?`），实现是 `packages/adapters/src/wakeup.ts:20 GraphileJobPublisher`。字段已是 `TaskSpec` 的子集（`replaceKey`=`jobKey`，`availableAt`=`runAt`）。
- 缺一样：`BackgroundJobHandlers` 的处理函数只收 `payload`（`types.ts:807-809`），拿不到 `helpers.abortSignal`。改成 `(payload, { abortSignal, attempt }) => Promise<void>`，搜索 job 收到停机 / 停止信号时调 Exa `/cancel`（§8）。
- `keepExisting` 的"先读再加"在 `wakeup.ts:68-91` 是两步，17 号 §14 已给一个事务的写法（`withPgClient` + `FOR UPDATE` + `add_job`）。
- 工具发起后台活 + 结束通知：17 号 §12（`startBackgroundTool`，`jobKey = tool:<invocationId>`，结束写一条 `followUp` 输入，`wakeKey = job:<id>`）。这就是 Workloop 的形状，送达走 §3 的唯一入口。

**不许多加**
- 不写自己的轮询等待 run（`recruiting-agent-run-wait.ts`、每分钟唤模型）；不写自己的重试表——重试只用 graphile 的 `maxAttempts` + 退避。
- 不加第二个队列系统；不给每个 job 一个 `queueName`。
- 不在 job 里做不幂等又不带键的外部写；发送仍走 §2 的 effect + 幂等键。

---

### 7. 模型调用和备用模型

**参考**
- Pi 模型注册表：`node_modules/.pnpm/@(email)…/dist/models.d.ts:58-157`（`Provider`、`Models`、`createModels`）；`RetryPolicy`、`streamOptions`、`lane.setModel`：转引 17 号 §11
- Claude Agent SDK `fallbackModel`：https://code.claude.com/docs/en/agent-sdk/typescript（选项表 `typescript.md:564`）；链规则：https://code.claude.com/docs/en/model-config（"Fallback model chains"，`model-config.md:529-543`）
- Vercel AI SDK：https://ai-sdk.dev/docs/ai-sdk-core/provider-management

**接口形状**
```ts
// Pi
interface Provider { id; name; auth; getModels(); stream(model, ctx, opts); streamSimple(model, ctx, opts); ... }
interface Models { getProviders(); getProvider(id); getModel(provider, id); getAvailable(providerId?);
  streamSimple(model, ctx, opts); completeSimple(...); ... }
createModels(options?) : MutableModels  // + setProvider / deleteProvider
lane.setModel({ provider, modelId })
// Claude Agent SDK
query({ options: { model, fallbackModel: "sonnet,haiku" } })   // Query.setModel(model?) 运行中换
// Vercel AI SDK
const registry = createProviderRegistry({ anthropic, openai }, { separator: ":" });
registry.languageModel("anthropic:<model>");
customProvider({ languageModels: {...}, fallbackProvider })
```

**它保证什么**
- 模型用 `provider` + `id` 两段定位，一个注册表管所有提供方（Pi `Models.getModel(provider, id)`；Vercel `"provider:model"`）。
- 备用只在**主模型过载、不可用或其他不可重试的服务端错误**时切；认证、计费、限流、请求过大、传输错误**从不**切（这些走正常重试和报错）；最多 3 个；**只管当前这一回合**，下一条消息重新先试主模型（Claude Code model-config）。
- 重试由底座做：Pi `RetryPolicy` + `retry_scheduled/start/end` 事件，provider 自己 `maxRetries: 0`，按 `retry-after` 等，超过上限直接失败（17 号 §11）。

**我们怎么对上**
- 一个接口 = Pi `Models` + `lane.setModel`；账号的模型和备用列表进同一个 `Models`。现在 `packages/adapters/src/agent-session/harness-models.ts:22 createAccountModels` 造了一个委托 `Provider`，里面借旧路径 `pi-runtime.ts` 的 `fallbackAwareModelStream` 换模型，`isProviderFailure: () => true`（:45）——即**任何**错误都换，和 Claude Code 的规则不一致。
- 改：备用判断改成 Claude Code 那张表（只认过载 / 不可用 / 不可重试 5xx，限流和认证不换，W1 pr-modelcalls 已按"不是限流"做了一半）；切换只在本 run 有效（W1 已做）；链最多 3 个。账号备用列表来自 `packages/db/src/model-backups.ts`（现有），不另起配置。旧路径的重试和 `fallbackAwareModelStream` 迁完后删（17 号 §11）。
- 首包 / 空闲超时 Pi 没有，留在委托 provider 的 watchdog 里（17 号 §11 已核实），这是唯一自写的部分。

**不许多加**
- 不加按提供方或按模型的环境变量（仓库规则：只走共享连接设置）。
- 不在 Pi 重试之上再套一层重试；不在限流时换模型；不让备用"粘住"到下一回合。
- 不自己写第二个提供方注册表（Pi `Models` 就是）。

---

### 8. 找人（Exa）

**参考**
- Exa agent runs：转引 17 号 §18、§23（Exa agent API guide、stop-a-run、cancel-a-run，5 号审计 create-run 页）

**接口形状**
```http
POST /agent/runs  { query, systemPrompt?, effort, budget{maxCostDollars}, outputSchema, input{data, exclusion: object[]}, previousRunId?, dataSources? }
  → { id: "agent_run_…", status: "queued"|"running"|"completed"|"failed"|"cancelled" }
GET  /agent/runs/{id}            GET /agent/runs/{id}/events (SSE 补放)
POST /agent/runs/{id}/stop       // 带已有结果提前完成；只支持 effort high/xhigh/ultra
POST /agent/runs/{id}/cancel     // 不返回结果；任何排队/运行中的 run
```

**它保证什么**
- 一次搜索是一个有 id 的资源：创建、查状态、补放事件、停止 / 取消；终态带 `stopReason`、`costDollars`。
- 续搜用 `previousRunId` 接上一轮；排除名单是请求的一部分（`input.exclusion`），文档没写上限。
- stop 和 cancel 都按已用量计费。

**我们怎么对上**
- 一个接口 `PeopleSearch`：`start(req) → { id, status }`、`get(id)`、`cancel(id)`（默认）、`stop(id)`（只在 effort ≥ high 且招聘方要保留已找到的人时），参数就是上面那组字段，不改名。实现放进 §6 的后台 job（17 号 §18 的草图）。
- 现在：`packages/adapters/src/recruiting-research.ts:369 prepareAgentRun`（加 `outputSchema`、预算、排除名单，校验 `runId` / `previousRunId` 归属 :377-391）保留；调用走 Exa MCP 的 `agent_run`（`mcp-connector.ts:733`，17 号 §18），同步等最长 14 分钟（17 号 §2）。改成 REST + 后台 job。
- 排除名单：`recruiting-research.ts:310 AGENT_RUN_EXCLUSION_LIMIT = 500` 删，全部 LinkedIn 键都发（17 号 §23，P7）。

**不许多加**
- 不告诉搜索怎么搜：不加固定次数、固定角度、模板（P1）。
- 不自己打分、排序、复评（P2）；不加招聘方没说的条件（P4）。
- 不截排除名单、不按名字排除（P7）；被拒时记失败事实，不悄悄截（P11）。

---

### 9. 候选人记录和"一个数"

**参考**
- Greenhouse Harvest（领域参考）：https://docs.greenhouse.io/harvest.html（Application / Candidate / Scorecard / Merge 各节；页面写 v1/v2 于 2026-08-31 移除，字段要按 v3 再核）
- 事件溯源 + 读模型：Azure Architecture Center "Event Sourcing pattern"：https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing

**接口形状**
```text
Candidate   { id, application_ids[], email_addresses[{value,type}], social_media_addresses[{value}], is_private, ... }   // 人
Application { id, candidate_id, prospect: bool, jobs[], status: active|rejected|hired|converted,
              current_stage, rejected_at, rejection_reason, source, ... }                                            // 人 × 职位
Scorecard   { interviewer, submitted_at, overall_recommendation, attributes[{name,type,note,rating}],
              ratings{definitely_not[],no[],mixed[],yes[],strong_yes[]}, questions[] }                               // 一次评价
POST /v1/candidates/{id}/applications · POST /v1/applications/{id}/reject {rejection_reason_id,notes,rejection_email}
PUT  /v1/candidates/merge { primary_candidate_id, duplicate_candidate_id }   // 写操作都要 On-Behalf-Of: <user id>
```
```text
事件溯源：append-only 事件（表达意图，如 SeatsReserved，而不是 "remaining=42"）→ 处理器更新只读投影；投影可随时重放重建
```

**它保证什么**
- Greenhouse：人和"人 × 职位"分开；拒绝是 application 上的一个动作（只能拒 `active` 的），和"给人发拒信"（`rejection_email`）是请求里的两个独立部分；合并有明确的主 / 副；每个写操作带操作人，用于审计。
- 事件溯源：事件不改不删，撤销只能追加补偿事件；投影是最终一致的；投递至少一次，所以投影处理器必须幂等（记住处理到的序号或做可重复的变更）；纯 CRUD、要求实时一致的地方**不该**用（Azure 原文 "For most systems … traditional data management is sufficient"）。

**我们怎么对上**
- 已经是 Greenhouse 的拆法：`RecruitingCandidate`（`schema.prisma:1901-1915`，主键 `(roleId, candidateKey)`）= Application；`candidateKey`（LinkedIn）= Candidate 身份（P7）；`RecruitingCandidateOccurrence`（`:1944-1968`，注释"Projection only. Exact provider row bytes remain in the referenced native ArtifactStore receipt"）= 来自搜索结果的投影；`RecruitingCalibrationRound`（`:1772` 起，`status` 恒为 `"shown"`）= "已展示"事件；结果页上的 "not a fit" 标记 = rejection。
- 一个数的唯一来源：`packages/adapters/src/recruiting-round-check.ts:102-124 shownCount` 已经是 `counted = shown − turnedDown`（P5）。接口定成一个读函数 `roleCount(roleId) → { counted, people }`，工具结果、服务端写的消息、页面都只读它；`recruiting-round-check.ts:137-149` 返回的其余计数和 `executor.ts:6300-6323` 那组七个数删（17 号 §25）。
- 只在"展示"和"拒绝"两件事上用事件 + 投影（它们要审计、要重放出一个数）；候选人档案、备注等仍是普通行（Azure："selectively"）。"已展示"由结构化记录给出，不读 bot 回复的文字（17 号 §25 `listedBeforeRound` 改法，P9）。
- 记录 hold/pass 和发拒信分开（P17），照 Greenhouse reject 的 `rejection_email` 是独立可选部分。

**不许多加**
- 不抄 Scorecard 的 `overall_recommendation`：一个人对一个岗位只有搜索给的一个评级（P2）；Jev 只出每条要求的四档 + 证据（P3），可以借 `attributes[{name, rating, note}]` 的形状，但不出总分。
- 不加第二个人数（found / returned / saved），不加由代码推出来的"阶段"状态机（P5、P9）。
- 不把整个产品改成事件溯源；不为投影另起消息总线。

---

### 10. 前端读取

**参考**
- oRPC 事件迭代器 + `lastEventId`：转引 17 号 §17（`@orpc/server` `server.CMf4nKky.mjs:84`、`@orpc/client` `plugins/index.mjs:287-348`）
- Supabase Realtime Postgres Changes：https://supabase.com/docs/guides/realtime/postgres-changes
- TanStack Query：persistQueryClient https://tanstack.com/query/latest/docs/framework/react/plugins/persistQueryClient；`streamedQuery`：`node_modules/.pnpm/@(email)/…/build/modern/streamedQuery.d.ts:5-44`

**接口形状**
```ts
// oRPC：服务端给每个事件编号，客户端重连带 last-event-id
async function* ({ input, lastEventId }) { for await (const e of follow(from)) yield withEventMeta(e, { id: String(e.seq) }); }
// Supabase
supabase.channel("x").on("postgres_changes", { event: "INSERT"|"UPDATE"|"DELETE"|"*", schema, table, filter: "id=eq.1" }, cb).subscribe()
// TanStack
<PersistQueryClientProvider client persistOptions={{ persister, maxAge /*默认 24h*/, buster }}>
streamedQuery({ streamFn: (ctx) => AsyncIterable<T>, refetchMode?: "append"|"reset"|"replace", reducer?, initialValue? })
```

**它保证什么**
- SSE / oRPC：断线重连只从最后一个 id 之后补发，不重拉整页（17 号 §17）。
- Supabase Postgres Changes：变化按单线程顺序处理；每个订阅者单独做一次 RLS 检查；**DELETE 不走 RLS**；页面**没有**写重连补发或丢失保证；人多（约 3000 订阅者以上）改用 Broadcast。所以它只能当"有变化了"的提示，不能当事件源。
- TanStack persist：`gcTime` 要 ≥ `maxAge`，否则缓存提前丢；`buster` 不匹配整份丢弃；保存节流每秒一次；过期 / 出错 / 为空都会删除。

**我们怎么对上**
- 一个接口 = 线程事件流：`apps/api/src/router.ts:2801 threads.subscribe`（现在 handler 只取 `{ context, input }`，没用 `lastEventId`）+ 客户端 `packages/core/src/thread-subscription.ts:11 runThreadSubscription`。改法 17 号 §17：服务端 `withEventMeta(id = seq)`，起点 `lastEventId ?? input.cursor`；客户端重连只续收，删掉重连时的 `refresh()`。
- 抽屉轮询 `apps/web/src/features/chat/StackedConversation.tsx:22 REFRESH_MS = 3000`、`:117 setInterval` → 删，改用同一个订阅。
- 显示缓存：`apps/web/src/shared/recruiting-read-cache.ts`（自己的 `QueryClient` + `dehydrate/hydrate` 到 IndexedDB，`gcTime 5 分钟`）和 `lib/saved-threads.ts`（16 号审计判为 KEEP）。如果要持久化就换成 `PersistQueryClientProvider` + 异步 persister，按 TanStack 规则设 `gcTime ≥ maxAge`、用部署版本做 `buster`；不换也行，但不要再写第三份缓存。文件头已写"Display data never authorizes an action"，保持。
- 不引入 Supabase Realtime 作为前端读的第二条通道；我们已有带序号、可补发的事件流，它更强。

**不许多加**
- 不轮询；重连不整页重载；不在客户端合并"快照 + 事件"两套来源。
- 缓存只用来显示，动作前一律走 RPC 由服务端校验。

---

### 11. 记忆

**参考**
- Anthropic memory tool `memory_20250818`：https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- Claude Code `CLAUDE.md` / `MEMORY.md`（启动载入前 200 行 / 25KB，其余按需读）：转引 17 号 §5（1 号审计已抓 code.claude.com/docs/en/memory）

**接口形状**
```ts
tools: [{ type: "memory_20250818", name: "memory" }]   // 名字必须是 memory，不自定义 schema
{ command: "view", path, view_range?: [start, end|-1] }
{ command: "create", path, file_text }
{ command: "str_replace", path, old_str, new_str? }
{ command: "insert", path, insert_line /*0=开头*/, insert_text }
{ command: "delete", path }
{ command: "rename", old_path, new_path }
// 出错：tool_result { content: "Error: The path … does not exist", is_error: true }
```

**它保证什么**
- 存储在客户端，`/memories` 只是前缀，由我们映射到自己的存储（按用户的目录或数据库键）；每个路径都要防目录穿越（含 URL 编码的 `%2e%2e%2f`）。
- 返回字符串有参考写法：目录列 2 层、带大小；文件带 6 位行号；`str_replace` 找不到 / 多处出现各有固定报错；`rename` 目标已存在报错不覆盖；不能删除或改名 `/memories` 根。
- 文本 `view` 超过 16,000 字符会被截断，模型会再用 `view_range` 翻页；建议限制单文件大小、限制 `view` 返回量、定期清理久未访问的文件。
- 只有用**原生**工具类型时，API 才自动在系统提示里加 "ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE…"；自定义工具没有这一段。

**我们怎么对上**
- 已是这个形状：`packages/adapters/src/memory-tools.ts:47 MEMORY_TOOL`，命令 `:30-38`。范围 `/memories/agent | account | conversation`，按岗位 = conversation；隔离护栏 `db/src/recruiting.ts:2574-2607 authorizeRunMemoryCommit` 留（17 号 §5）。
- 和参考不同的两处，要么有理由、要么删：
  - `search` 命令：参考没有。是否保留由评测决定（有记忆检索需求的用例对比有无 `search`），不评就删。
  - `expectedRevision`：参考没有。理由是 `/memories/account/` 被同一用户的多个 bot 同时写，需要乐观并发（Azure 事件溯源一节里"optimistic concurrency"同理）；保留，但写在 `str_replace` / `create` 的报错里只写事实（"revision 3 is current"）。
- 我们是自定义工具，没有 API 自动加的那段系统提示；"先看记忆"这件事靠 17 号 §4 的 `before_run` 放 `MEMORY.md` 头部（照 Claude Code 只放头部），工具说明里 "loaded into every run"（:49）改成真的。
- 删 `scratchpad`（`builtin-tools.ts:978`，第二套"记忆"，17 号 §5）。

**不许多加**
- 不再有第二个记忆存储或第二个写记忆的工具；不每个 run 塞全部记忆。
- 不加参考之外的命令（`search` 未经评测证明有用之前也不算）；不在记忆说明里写记忆策略长文，规则放共享规则文件（10 号审计 3.2）。
- 不让无人值守的 run 写账号级记忆（tool-gate 现有护栏，17 号 §10）。

---

### 12. Skill / 说明

**参考**
- Agent Skills 规范：https://agentskills.io/specification
- Pi：`pi-agent-core/dist/harness/types.d.ts:25-58`（`Skill`、`AgentHarnessResources`）、`harness/skills.d.ts`（`loadSkills`、`formatSkillInvocation`）、`harness/system-prompt.d.ts:2`（`formatSkillsForSystemPrompt`）、`harness/skills.js:4-5`（`MAX_NAME_LENGTH = 64`、`MAX_DESCRIPTION_LENGTH = 1024`，:244 校验）；调用方式转引 17 号 §6
- Claude Code 压缩后重附 skill（每个 5k、共 25k token）：转引 17 号 §6

**接口形状**
```yaml
# SKILL.md
---
name: start-role          # 1-64，a-z0-9 和 -，不以 - 开头结尾，无 --，必须等于目录名
description: …            # 1-1024，写做什么 + 什么时候用
license: …                # 可选
compatibility: …          # 可选，≤500
metadata: { k: v }        # 可选
allowed-tools: …          # 可选，实验
---
正文（建议 < 5000 token、< 500 行；细节放 references/，引用只深一层）
```
```ts
interface Skill { name; description; content; filePath; disableModelInvocation? }
AgentHarness.create({ resources: { skills }, systemPrompt: () => [rules, formatSkillsForSystemPrompt(skills)].join("\n\n") })
lane.accept({ kind: "skill", name, additionalInstructions })   // → <skill name location>正文</skill>
```

**它保证什么**
- 渐进披露三层：启动只放 name + description（约 100 token）；激活时读整个 `SKILL.md`；`scripts/ references/ assets/` 按需读。
- 名字规则可机器校验（`skills-ref validate`；Pi `skills.js:244` 同样校验）。
- Pi 不会自己把列表放进系统提示，要应用调用 `formatSkillsForSystemPrompt`；`resources.skills` 只服务 `lane.skill` / `accept({kind:"skill"})`（17 号 §6）。

**我们怎么对上**
- 一个接口 = Pi `Skill` + `resources.skills`。已有：`packages/adapters/src/agent-skills.ts` `piSkill`（:43-53，数据库记录 → Pi `Skill`）、`formatAgentSkillsListing`（:56-69，已用 Pi 格式化函数）、`skillsForAgent`（:76-89，按 agent scope 选，照 Claude Code 子代理的 `skills:`）。
- 缺的（17 号 §6 已列）：`session-host.ts:497` 没传 `resources`，`/name` 走不到 `lane.skill`；skill 名字改成规范的 `[a-z0-9-]+`（`recruiting-defaults.ts:382-486`、`builtin-skills.ts:113`），location `skills/<name>/SKILL.md`；入库时按规范校验 name ≤64、description ≤1024、正文 <500 行（超出就拆 references，不截断）。
- 压缩后重附最近用过的 skill 正文：Pi 没有，照 Claude Code 的 5k / 25k 预算写这几行（17 号 §6 唯一自写的部分）。
- 稳定职责在 bot 说明里，流程指导在 skill 里（WeKruit 设计原则 4）；工具结果不写"下一步"（§4）。

**不许多加**
- 不自己定义 skill 格式或额外的必填字段；`metadata` 之外不加自有键。
- 不写自己的 skill 选择 / 路由逻辑（模型按 description 选，P8）；不用关键词匹配人话来触发 skill（P9），只认 `/name` 这个结构化前缀。
- 不在系统提示里放 skill 正文；不把剧本翻成规则引擎或固定调用序列（WeKruit 原则 4）。
