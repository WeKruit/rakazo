# 数据存储层：行为对照 harness（11）

读的代码：rakazo 853a66a（工作树在 c935238，它和 853a66a 只差 5 个 adapters 文件；`packages/db`、`packages/memory` 和 schema 两边完全一样，已用 `git diff --stat` 核对）。只读，没有跑任何东西。

参考资料：
- Pi 0.87.1 `pi-agent-core/dist/harness`：`session` 的 Storage 接口；`runtime/drive/response.js:255-290`（一次 commit 写入 entry、usage 和分支指针，事件由 commit 的 seq 生成）；`response.js:37`（`message_end` 带 `entryId`）。
- Workloop PRD `docs/handoff/2026-10-23/workloop-prd-zh.md`：§3.1-3.3（存储与同步：`event_log` 是唯一真相，Loom 投影 + IndexedDB）、§1.10（每步持久化，durable 和 transient 两种事件，PK `(session_id, seq)`）、M5 §5.1（"wattson 持有真相，queue-anon 只存投影"，投影对 `last_event_seq` 做 CAS）、M5-R1、M5-R10（消息索引、session_search）、§3.6（长期记忆是文件 `AGENTS.md`/skills，room 记忆按 ACL 存）、§2.8（幂等只用在输入上）。
- Claude Agent SDK sessions（code.claude.com/docs/en/agent-sdk/sessions，本次已抓取）：会话里有"你的 prompt、agent 的每次工具调用、每个工具结果、每条回复"，存成一个 JSONL；跨主机用 SessionStore 镜像。
- Anthropic memory tool（第 1 号审计已抓取）：一个目录，用文件命令读写。
- Supabase RLS 文档（supabase.com/docs/guides/database/postgres/row-level-security，本次已抓取）："Enable RLS on every table in an exposed schema"；service_role 带 `bypassrls`；RLS "also protects your data when it is reached through third-party tooling"。
- Postgres 惯例：只有一个真相来源，其余是由它派生的投影；事件溯源时投影带游标，可以重放。

不重复报告的内容：交接和会话层（handoff-session-behaviour）、重复机制清单（duplicate-mechanisms）、第 0 号审计 G4 中的运行记录状态机（run/task 状态、checkpoint、卡片手术）、第 1 号审计中的上下文注入、第 2 号审计中的 effect 当审批机制。下文只在存储视角下引用它们。

## 一、先说结论（按"一个事实存在哪里"）

| 事实 | 现在存在哪里 | 谁读 | 判断 |
|---|---|---|---|
| 对话（模型看到的） | `session_entries` 等 Pi 表（postgres-session-storage.ts） | 模型（Pi 加载） | 唯一真相，符合 Pi、SDK 和 Workloop |
| 对话（屏幕上看到的） | `messages` + `events` + `runs`/`tasks`/`attempts`（run-projection.ts） | UI、代码检查、search_history | 是投影，但没有游标，也无法重放（D1、D2） |
| 岗位要求 | `recruiting_role_revisions` +（每次 role 写入的）`external_effects.result` 整份副本 + 每次运行的 context JSON 制品 + `recruiting.context.adopted` 事件 | 模型（recruiting_role 结果）、UI | 有 3 份副本（D6、D7） |
| 对某人的判断（好例子/不合适） | `external_effects.request`（recruiting_feedback）∪ `messages.blocks.recruitingFeedback` ∪ `recruiting_candidates.consideration`（hold/pass） | P5 计数（round-check）、UI | 3 个来源，读的时候用 SQL 拼起来（D8） |
| 某人的分数 | 每条出现记录各存一份 `matchFields.match_tier`；读的时候取最新一条 | UI、模型 | 违反 P2"第一个分数保持不变"（D9） |
| 评审（Jev）的逐条判断 | `occurrences.matchFields.criteria` + `report.fields`（criteria-check.ts:334）；`recruiting_assessments` 表一直空着 | UI、模型 | 投影被改写成了真相；评审专用的表是死表（D10） |
| 搜索返回的原始数据 | `external_effects.result` + 制品存储（Supabase bucket） + 出现记录投影 + Pi 会话里的工具结果 | 代码（填 matchFields）、UI | 原始数据存了两份（D11） |
| 发出去的邮件、campaign | `external_effects`（JSON 回执） + CRM 镜像的 `recruiting_crm_campaigns/leads` + `recruiting_inbox_messages` + 发信服务商本身 | 代码（SQL 查 JSON）、UI | 第 8 号审计已经报过，这里只补存储层面的判断（D12） |
| 长期记忆 | `memory_documents`/`memory_revisions`（虚拟 /memories 目录） + 旧的语义记忆服务（Supermemory/Serenity，只读） | 模型（memory 工具、recall_memory）、UI | 两个记忆库（D13） |
| 待办 | `scratchpad_items` | 只有 UI 和 task_catalog 读；模型只能写，看不到 | D4 |
| 技能 | 代码内置 + `agent_skills` + `taught_skills` | 模型（列表 + read_file） | 两个用户技能库（重复机制第 7 类，已登记） |
| 花费 | `usage_records`（护栏） + Pi `session_usage` + `conversation_sessions.usage` | 花费上限（usage.ts）、Pi | 两本账可以接受；问题是会悄悄漏记（D3） |

## 二、相符的路径（每条一行，附参考）

- 模型的对话记录用的是 Pi 的 Storage 接口（`postgres-session-storage.ts:101-120`，语义和 Pi MemoryStorage 一致；每次 commit 先在 `fence` 上预留 seq），和 Pi `session` Storage、SDK JSONL"会话是唯一记录"、Workloop M5-R1/R2 一致。已核实。
- 单写者租约 + fence（`db/conversation-session.ts`），对应 Workloop M5-R2。已核实（handoff 审计已确认）。
- 输入发件箱 `session_inputs`（`db/session-inputs.ts`），对应 Workloop §2.3 和 §1.10 的输入持久化。已核实。
- 清空对话时，删掉会话、消息和事件放在同一个事务里（`events.ts:391-410`），下一条消息会开新会话。符合 SDK"新会话不带旧 transcript"。已核实。
- 实时推送用 Postgres `LISTEN/NOTIFY`（`adapters/realtime.ts:40-151`），流式增量只在内存里传，太大就退回写持久事件（`events.ts:2120-2148`）。这正是 Workloop §1.10 的 durable/transient 两分法；进程结束时删掉 `thread.progress`（`run-projection.ts:936`），相当于"冷读看 message.text"。已核实。没有用 Supabase realtime（grep 结果为 0）。
- 消息向量索引 `message_embeddings`：由 worker 写入（`apps/worker/src/index.ts:414` 调 `embedRecentMessages`），供 `search_history` 使用，对应 Workloop M5-R10 的 session_search。已核实。
- 记忆的版本和冲突处理：`MarkdownMemoryStore.commit` 用串行化事务，带 `expectedRevision`，每次写都追加一条 `memory_revisions`（`memory/src/index.ts:80-134`）。版本历史由 API 读（`api/memory-revisions.ts:39-57`）。对应 Anthropic memory tool 的文件模型，再加上 Claude Code 的"先读后改，旧版本拒绝"。已核实。
- 文件制品 `artifacts`：元数据在表里，内容放 Supabase bucket（`artifacts.ts:156`），内容哈希不可变，版本族用 `rootArtifactId`。是标准的对象存储做法。已核实。
- 招聘的客户/CRM 镜像（`recruiting_crm_*`）按 owner 隔离，用 upsert，从不删除，用 `archivedAt` 标记（`db/recruiting-crm-sync.ts`）。它是外部 CRM 的读缓存，有 RLS。已核实。
- 付费查询复用 `recruiting_saved_profiles`（P18，`recruiting-profiles.ts:796`）、公共 logo 缓存 `organization_logos`。已核实。
- 招聘表和对话表上的 RLS（`rls/first-batch.sql` 和 `actor-db.ts:11-55`，共 39 张表），连接时会自检：角色不能 bypass，也不能是表的 owner（`actor-db.ts:115-150`）。这符合 Supabase 的做法，但覆盖面有缺口（见 D5）。已核实。
- 新账号的初始化游标 `deployment_settings.recruitingBackfillKey/Cursor`：属于产品能力（AGENTS.md 中"新账号初始化"），保留。已核实。

## 三、分歧

| # | 存储 / 路径 | 我们（file:line，实际行为） | harness（来源，它怎么做） | 类 | 状态 |
|---|---|---|---|---|---|
| D1 | messages / events / runs 投影 | `run-projection.ts:660-1021` 由内存中的 harness 事件驱动，一边收一边写。`postReply`（:820-831）调 `publishMessage`，没有传 Pi 的 `entryId`；`messages` 没有存会话条目 id 或 seq 的列（schema.prisma:737-770）。进程在 Pi commit 之后、投影写入之前死掉，这条回复就永远不会出现在屏幕上；之后也没有办法从会话重新生成。重放时也没有键可以去重。 | Pi 的事件在 commit 之后由 commit 的 seq 生成（response.js:268-283），`message_end` 带 `entryId`（:37）。Workloop M5 §5.1：投影是对 `last_event_seq` 的 CAS，过期的 seq 直接丢掉；投影可以从日志重建。 | A | 已核实（两边都读过） |
| D2 | runs / tasks / attempts 三张表记同一件事 | 每次运行都新建一条 `task`（:758），状态和 run 一模一样（:920）。`tasks` 只被 `work-metrics.ts:55,100` 的统计 SQL 和 executor:1568 读。`attempts` 只写不读（写：executor:1454、events.ts:1350/1420/1707、cancel-runs:95、expire-stuck-run:56；读：只有 testkit `discard-bot-intro`）。 | Pi 一个 lane 只有一个 operation，状态由 lane 自己知道（lane.js `inspectExecution`）；Workloop 的 run 状态从日志推导（M5-R3）。 | A | 已核实 |
| D3 | 花费记账悄悄漏掉 | 用量事件到来时，如果没有正在运行的 run，或者不知道是哪个模型，`run-projection.ts:993-1000` 只打一条 warn 就返回，`usage_records` 不写。花费上限读的是 `usage_records`（db/usage.ts），所以这笔钱不会被算进上限。 | P11"没有静默的上限"；Pi 在同一个 commit 里写 usage 行（response.js:257），不会丢。Claude Code `total_cost_usd` 来自同一份账。 | A | 已核实（代码）；实际发生频率需要查 staging：`grep "run projection usage not recorded"` 日志 |
| D4 | 待办（scratchpad）模型写了看不到 | `scratchpad` 工具说明写的是"The current open items are in your context"（builtin-tools.ts:980）。但唯一负责注入的 `loadAgentScratchpadContext`（scratchpad-context.ts:7）没有任何调用者（只在 index.ts 里导出）。所以模型只能整份写，写完后上下文里并没有这份清单。 | Claude Code TodoWrite：清单在会话里，模型每次都看得到（它是工具调用和结果，留在 transcript 中）。Dev standard 7：工具文字只能陈述事实。 | B | 已核实 |
| D5 | 数据隔离的覆盖面（P20） | RLS 只开在 39 张表上（actor-db.ts:11-55）。没有开的包括模型的完整对话记录 `conversation_sessions/session_entries/session_inputs`，以及 `memory_documents`、`memory_revisions`、`scratchpad_items`、`usage_records`、`bots`、`routines`、`secrets`、`connections`、`agent_skills` 等（共 69 张，清单见附录）。而且只有配置了 `ACTOR_DATABASE_URL` 时，API 才走 RLS（app.ts:644-650）。worker（agent 和所有工具实际运行的地方）始终用特权客户端（app.ts:642 的注释），隔离全靠代码里的 `where`（db/scope.ts）。 | Supabase："Enable RLS on every table in an exposed schema"，并把 RLS 当作纵深防御。Workloop 的 room 记忆按 ACL 存（§3.6）。 | C | 已核实（代码）；是否开着需要查 staging：API 服务的环境变量里有没有 `ACTOR_DATABASE_URL` |
| D6 | 岗位要求存了 3 份 | 真相是 `recruiting_role_revisions`（criteria/preferences/brief/definitionQuestions）。另外两份是：(a) 每次 `recruiting_role` 写入时 `external_effects.result` 存一份完整的 `workspace.role+revision`（recruiting.ts:2657-2700，重放时还要逐字段核对一致）；(b) 角色对话里每次运行都把岗位加记忆写成一个 JSON 制品，存进 Supabase bucket，再写一条 `artifacts` 行和一条 `recruiting.context.adopted` 事件（recruiting-context.ts:178-216）。第 1 号审计第 5 行已经说明这份快照模型看不到。 | 一个事实一个来源；工具调用的回执就是 Pi 会话里那条工具结果（SDK sessions："every tool result"）。内部写入的幂等靠 `expectedRevision`，这已经有了。 | D | 已核实 |
| D7 | 事件表被当成证据台账 | `events` 里有些事件只是为了给代码查"证明"：`recruiting.material.read`（recruiting.ts:3508-3545 写，3201/3074、executor:9039 读）、`recruiting.context.adopted`（2905/4015 读）、`recruiting.read`（4249/4976 只有读，全仓库没有写入的地方，所以是死路径）、`effect.approval.answered`（executor:4858/5264 读）、`agent.tool.called`（tool-gate.ts:26 用来判断"读过外部文字"）。代码按 payload 的 JSON 路径查询，然后抛 `IsolationError` 或者改变行为。 | Pi 会话里本来就有每次工具调用和结果；Workloop 的事件日志是给投影和恢复用的，不是给业务代码做判断用的（M5 §5.1"queue-anon 不持有 agent 状态"）。P9：代码不根据日志决定下一步。 | D | 已核实；`agent.tool.called` 那一条属于"无人值守写记忆"护栏，保留（见第六节） |
| D8 | 对某人的判断有 3 个来源 | P5 计数（recruiting-round-check.ts:102-124 → search-quality.ts:285-325）每次读都现拼："不合适"来自 `external_effects.request->>'fit'`（search-quality.ts:59-68）∪ 面板反馈的 `messages.blocks[].recruitingFeedback.choice`（:70-78），再和 `recruiting_candidates.consideration` 的 hold/pass（:305-318）合并。判断这个事实没有自己的列，只能在回执 JSON 和消息 JSON 里找。 | 一个事实一个来源：领域行（`recruiting_candidates`）上放一个判断字段，UI 和工具都写它；回执留在 Pi 会话里。 | E | 已核实 |
| D9 | 一个人有多个分数，读最新的 | 分数存在每条出现记录上（schema:1962 `matchFields`），同一个人可以有多条。列表读取用 `ORDER BY page."observedAt" DESC … LIMIT 1`，并注明"A person's grade is the newest saved tier, whoever gave it"（recruiting.ts:5679-5693）。 | P2："The first grade a person gets stays… a second grade for someone already graded"属于禁止项。应该在人这一行上存一个分数。 | E | 已核实（代码和规则对照） |
| D10 | 评审结果写进投影，评审表是死的 | `checkUnjudgedPeople` 把评审的逐条判断 merge 进 `occurrences.matchFields`，又往 `report.fields` 里追加内容（criteria-check.ts:323-347）。但 schema 注释说这张表是"Projection only. Exact provider row bytes remain in the … receipt"（schema:1944），现在它已经不能从回执重建了。专门的 `recruiting_assessments`（schema:1879，有 version、basedOnVersion、roleRevisionId、judgments）全仓库没有写入方，也没有读取方。还有一个进程内的锁 `judgingRoles`（criteria-check.ts:269），多个 worker 时不起作用。 | 原始数据加派生投影；派生出来的东西不改回原始数据。评审记录应当有自己的行（P3：一次请求对应一个人，有证据，可以重查）。 | E | 已核实 |
| D11 | 搜索原始数据存了两份 | 搜索返回的内容存在 `external_effects.result`（`savedProviderBody`，recruiting.ts:5366-5371，用来回填 matchFields），同时又以哈希制品的形式存在 bucket 里（`recruiting_candidate_pages.artifactId/artifactHash`，schema:1918-1940）。 | 原始数据存一份（对象存储），表里只存引用加投影。 | D | 已核实 |
| D12 | 发信和 campaign 归属只存在回执 JSON 里 | 一个岗位的 campaign、一次发信的收件人和一封回信属于哪个岗位，都只能用 SQL 去查 `external_effects` 的 JSON 才知道（campaign-send-record.ts:20-27 的 `kind LIKE '%activate_campaign'`；第 8 号审计列出的 mail-replies.ts:553-663）。CRM 镜像（campaigns/leads）和 `recruiting_inbox_messages` 是另外两份副本，后者有 4 个写入方（第 8 号审计第 83 行）。 | 在发信或 campaign 那一行放 role id 列（第 8 号审计的结论）。发信保留回执，用来防止重复发送（第 6 号审计采用 Stripe 的幂等语义）。 | D | 已核实（存储侧）；行数和重复程度见第 8 号审计 |
| D13 | 两个长期记忆库 | `/memories` 存在 `memory_documents`。旧的语义记忆服务（Supermemory/Serenity，配置在 `space_memory_configs`）只剩只读的 `recall_memory`（builtin-tools.ts:956-967，"nothing new is saved to it"），而清空对话时还会调 `purgeHistory`（router.ts:2954-2990），配合 `threads.historyCompaction*` 三列（schema:613-615）。 | Anthropic memory tool 和 Claude Code 只有一个文件目录；Workloop §3.6 也只有一个 room 记忆库。 | F | 已核实；有没有空间还在用需要查 staging：`SELECT count(*) FROM space_memory_configs` |
| D14 | 已经没人写的列和表（P10 遗留） | `memory_documents.data`（schema:1138，原本给 tool-fixes 用，tool-fixes 已删，commit 现在一律写 DbNull）；`runs.checkinReplyIds`（schema:878，已移到 `session_inputs.payload`，recruiting-checkin.ts:358/480）；`message_thinking`（`saveRunThinking` 没有调用者，只有一次性的 seed 在读，session-seed.ts:97）；`agent_homes`（读写都为 0，已被 `computers.homeRevision` 取代）；`browser_profiles`（只在 repos.ts:198 创建，没有读取方）；`recruiting_research_tasks/actions`（只有读，没有写，recruiting.ts:1546/3044/3934/4339）；`recruiting_assessments`（读写都为 0）；`recruiting_calibration_rounds.status/version/statusAt`（注释写着永远是 "shown"，只有 create 时写，schema:1786-1792）。 | Pi 和 Workloop 都没有这些；P10：不留残余。 | F | 已核实（grep 了所有非测试的 .ts 文件）；表里有没有存量需要查 staging（见第七节） |
| D15 | 进程内缓存和锁 | `judgingRoles`（见上）；`calendarCache`（recruiting-live-correspondence.ts:59，按进程的 TTL 缓存，会在每次使用前后做权限检查）；`appendTails`（events.ts:61，注释写明数据库行锁才是跨进程的权威）；`createRunHistoryCache`（db/messages.ts:192，为旧的运行路径常驻历史，重复机制第 1 类）。 | Workloop：缓存和锁放在 Redis，单写者靠租约。Pi：一个 lane 只有一个 owner。 | G | 已核实；只有 `judgingRoles` 和 `createRunHistoryCache` 会产生行为问题（重复评审一个人 / 旧路径），另外两个是有上限的优化，可以留 |
| D16 | 首页快照存在服务器端 | `recruiting_overview_snapshots`（schema:2365）把上次的首页存在数据库里，下次先显示它，再用实时读取替换。另外 web 端本来就有 TanStack Query 缓存（apps/web/src/shared/recruiting-read-cache.ts）。 | Workloop §3.2：客户端用 IndexedDB 秒开，然后补增量。这是客户端缓存，不需要服务器表。 | G | 已核实 |

共 16 条分歧，全部已核实（D3、D5、D13、D14 另外需要在 staging 上读一下，确认生产环境的实际情况）。

## 四、逐表结论（KEEP 保留 / REPLACE 替换 / DELETE 删除）

写入方和读取方都是 grep 所有非测试 .ts 文件得到的（`.<model>.create|update|upsert|delete`、`find|count`，以及原生 SQL 里的表名）。"模型读"指的是模型通过工具或上下文看得到。

**对话和运行（共 14 张）**
- `conversation_sessions`、`session_entries`、`session_values`、`session_list_elements`、`session_usage`：保留。它们是 Pi 的唯一真相，写读都在 postgres-session-storage.ts 和 session-driver.ts。需要补 RLS（类 C）。
- `session_inputs`：保留（Workloop 的输入发件箱）。
- `messages`：保留，作为投影，但要加 `piEntryId` 并用它去重（类 A）。读的一方是 UI，还有 search_history 工具供模型使用。
- `events`：保留，用作 UI 的变更流。去掉其中的证据类事件类型（类 D）。
- `runs`：保留，作为投影（UI 和运行中状态要读），状态机部分归第 0 号审计 G4；删除 `checkinReplyIds`（类 F）。
- `tasks`：替换为 `runs`（类 A）。`attempts`：删除（类 A）。
- `message_thinking`：删除（类 F，等 seed 完成）。`message_embeddings`：保留。
- `threads`：保留；删除 `historyCompaction*` 三列（类 F）；`activeRecruitingRoleId` 保留（对话和岗位的指针）。

**记忆、技能、待办（共 7 张）**
- `memory_documents` 和 `memory_revisions`：保留（唯一的记忆库）；删除 `data` 列；补 RLS。
- `space_memory_configs` 加上外部语义记忆服务：替换为 `/memories`（先一次性导入，再删除），见类 F。
- `scratchpad_items`：替换为 Pi 会话里的一个值（`rakazo.todos`，TodoWrite 的模式，清单随会话走、模型看得见）；或者先修最小的一处，把它放进 before_run 的事实里（类 B）。
- `agent_skills`：保留（SKILL.md 记录，通过 read_file 和 write_file 读写）。`taught_skills`：替换为 `agent_skills`（重复机制第 7 类已登记，这里不另计）。

**招聘领域（共 27 张）**
- `recruiting_roles`、`recruiting_role_revisions`：保留，岗位要求的唯一真相。
- `recruiting_candidates`：保留，并增加判断字段（好例子/不合适）和一次性写入的分数字段（类 E）。
- `recruiting_calibration_rounds`：保留（"展示过"和 P5 计数的来源）；删除 status/version/statusAt（类 F）。
- `recruiting_candidate_pages`：保留（引用原始数据制品）。`recruiting_candidate_occurrences`：保留，恢复成纯投影，评审结果搬走（类 E）。
- `recruiting_assessments`：改作评审记录表，接收 D10 的评审结果（类 E）。如果不想要单独一张表，就删除。
- `recruiting_research_tasks`、`recruiting_research_actions`：删除（类 F），同时删掉 `recruiting.read` 的读取路径。
- `recruiting_crm_imports`、`recruiting_replies`、`recruiting_crm_workspace_attachments`：保留（CRM 导入和回复的绑定，用来防止重复发送，属于发信护栏）。
- `recruiting_crm_roles/contacts/role_contacts/messages/campaigns/leads/sync_progress/sync_passes`：保留（CRM 镜像）。
- `recruiting_reminders`、`recruiting_candidate_notes`、`recruiting_contact_tags`、`recruiting_saved_profiles`、`organization_logos`：保留。
- `recruiting_inbox_messages/cursors/initializations/index_progress`：保留，作为投影；只留一个写入方（第 8 号审计第 83 行，这里不另计）。
- `recruiting_overview_snapshots`：删除，改用客户端缓存（类 G）。

**外部 effect 账本（1 张）**
- `external_effects`：对外发送（邮件、campaign 激活、日历邀请、CRM 导入）保留，用于确认和防止重复，属于护栏。内部写入类（`recruiting_role`、`recruiting_feedback`、`recruiting_research`、`recruiting_shortlist`、`recruiting_crm_target`、work_estimate 等）替换为领域表 + Pi 会话里的工具结果（类 D），同时去掉 result 里的整份副本。

**平台和产品，不属于 harness，也不属于招聘（共约 55 张，保留，只写一行理由）**
- 身份认证：`user`、`session`、`account`、`verification`、`rateLimit`、`organization`、`member`、`invitation`，由 Better Auth 通过 prismaAdapter 读写（auth/index.ts:283），grep 不到读写方是正常的。
- 空间和计费：`spaces`、`space_members`、`billing_accounts`、`deployment_settings`、`ai_data_consents`。
- 模型和语音凭证：`user_model_credentials`、`user_voice_credentials`、`space_model_preferences`、`space_backup_models`（模型备份链属于第 0 号审计 PR3）、`space_voice_preferences`、`model_oauth_sessions`。
- 密钥：`secrets`、`bot_secrets`、`agent_secrets`、`integration_provider_configs`。
- 连接和 MCP：`connections`、`capability_installs`、`mcp_servers`、`mcp_oauth_sessions`、`bot_mcp_servers`、`sending_mailbox_assignments`。
- bot 和群组：`bots`、`bot_sections`、`bot_deletions`、`chat_groups`、`chat_group_members`。
- 外部消息通道：`messaging_*`（5 张）、`agent_connections`、`external_conversations`、`external_messages`、`push_tokens`、`notification_preferences`。
- 电脑和沙箱：`computers`、`computer_updates`、`computer_execution_leases`、`home_authority_tombstones`（由触发器写，见迁移 20261027160000:59）、`home_authority_cutover`。`agent_homes` 和 `browser_profiles` 删除（类 F）。
- 其他产品功能：`routines`（Workloop 的自动化；其中 precondition 和 probe 归第 0 号审计 G5）、`cloud_agents`、`boards`、`tickets`、`ticket_comments`、`artifacts`、`usage_records`（花费护栏）、`action_approval_rules`（owner 的阻止规则，在 before_tool 里作为配置保留）、`action_auto_review_preferences`（自动审核会随第 0 号审计 PR2 删除，这张表跟着删）。

**统计（schema 共 111 个 model）**：
- 保留 99 个。其中 7 个保留但要改：messages、events、runs、external_effects（内部类）、recruiting_candidate_occurrences、recruiting_candidates、recruiting_assessments（改作评审记录）。
- 替换 5 个：tasks、taught_skills、space_memory_configs、scratchpad_items、recruiting_overview_snapshots。
- 整表删除 7 个：attempts、message_thinking、agent_homes、browser_profiles、recruiting_research_tasks、recruiting_research_actions、action_auto_review_preferences。
- 另外删除 8 个死列：memory_documents.data、runs.checkinReplyIds、calibration_rounds 的 status、version、statusAt 三列，以及 threads.historyCompaction* 三列。
- taught_skills 和 inbox 的单一写入方已由其他审计计入，这里不重复计入分歧数。

## 五、类（每类一次改动）

**A. 投影由 Pi commit 驱动，并且可以重放（D1、D2、D3）。**
- 改动：run-projection 收到 `message_end` 和 `entry_added` 时，带上 `entryId`/seq 写入 `messages.piEntryId`（加唯一索引，`ON CONFLICT DO NOTHING`）。`conversation_sessions` 增加 `projectedSeq`，投影写完就推进（CAS，`WHERE projectedSeq < $seq`）。worker 接手会话时，把 `projectedSeq` 之后的条目补投影一遍。用量行和消息放在同一个事务里，用 Pi 的 `usage.row.id` 当 `callId`（`usage_records.callId` 已经有 unique）；找不到正在运行的 run 时，按会话写入（runId 为空），不再丢弃。`tasks` 合并进 `runs`（`prompt` 搬到 run 上），删除 `attempts`。
- 采用的机制：Workloop M5 §5.1 的投影 CAS `last_event_seq`；Pi response.js 中事件在 commit 之后生成并带 entryId。
- 删除的东西：`tasks` 和 `attempts` 两张表，以及它们在 cancel-runs、expire-stuck-run、events.ts、executor:1454 的写入；`run-projection.ts:993` 的 warn 加 return。
- 风险：中等。迁移要新增列和索引（`messages` 很大，索引要用 CONCURRENTLY，仓库里已有先例 20261126140100）；`work-metrics.ts` 的两条 SQL 改成 join runs。用 journey `long-search-finishes`、`stop-while-searching` 测，再加一个"worker 在回复后被杀"的离线用例。
- 涉及文件：`agent-session/run-projection.ts`、`agent-session/session-driver.ts`（接手时补投影）、`db/src/messages.ts`、`db/src/usage.ts`、`db/src/work-metrics.ts`、`db/src/cancel-runs.ts`、`db/src/expire-stuck-run.ts`、`db/src/events.ts`（attempt 部分）、`executor.ts:1454,1568`、schema 加迁移。会和第 0 号审计 PR7 碰到同一批文件，要排在它之后，或者和它合并。

**B. 待办随会话走（D4）。**
- 改动：`scratchpad` 工具的状态改存成 Pi 会话值 `rakazo.todos`（`session_values`，和 `rakazo.seed` 一样）。工具结果返回整份清单（TodoWrite 的做法：清单在 transcript 里）。UI 改读会话值。如果先做最小改动：把 `loadAgentScratchpadContext` 接进第 1 号审计类 A 的 before_run 事实。不管哪种，都要删掉说明里那句不符合事实的话。
- 采用的机制：Claude Code TodoWrite。
- 删除的东西：`scratchpad_items` 表、scratchpad-context.ts、router.ts:4721-4760 的 CRUD（改为读会话值）。
- 风险：低。每个 bot 的清单变成每个对话一份（角色 bot 只有一个对话，所以没有影响）。
- 涉及文件：`scratchpad-tools.ts`、`scratchpad-context.ts`、`task-catalog.ts`、`api/router.ts`（scratchpad 部分）、`builtin-tools.ts:978-990`、schema。

**C. RLS 覆盖模型的记录和记忆，worker 也走这个角色（D5）。**
- 改动：在 `rls/first-batch.sql` 里给 `conversation_sessions`（带 userId 和 spaceId）、`session_*`（经由父表）、`memory_documents`、`memory_revisions`、`scratchpad_items`、`usage_records`、`routines`、`connections`、`agent_skills`、`bots` 加 `rakazo_actor_isolation` 策略，并把它们加进 `actorRlsTables`。worker 执行工具时（每个 run 的 actor 都已知）改用 `createActorDb` 加 `withDatabaseActor(run.actor)`。只有租约、作业队列和跨账号的后台任务继续用特权客户端。
- 采用的机制：Supabase"每张表都开 RLS"，加上现有 actor-db 的自检。
- 删除的东西：不删除代码。db/scope.ts 的 `where` 保留，作为第一层。
- 风险：高（会影响性能和后台路径）。已经有 `testkit/cli/rls-benchmark.ts` 和 `account-isolation.ts`，用它们测。迁移要和只读回滚方案一起发布。这一类属于"数据隔离"护栏，按 P12 要先报告、再动手。
- 涉及文件：`packages/db/prisma/rls/first-batch.sql`、`db/src/actor-db.ts`、`apps/worker/src/index.ts`（客户端组合）、`apps/api/src/app.ts`。

**D. 一个事实一份：领域表为准，回执在 Pi 会话里（D6、D7、D11、D12）。**
- 改动：
  - 内部写入工具（`recruiting_role`、`recruiting_feedback`、`recruiting_research` 的保存和展示、`recruiting_shortlist`、`recruiting_crm_target`）不再新建 `external_effects` 行。幂等靠 `expectedRevision` 加上以 toolCallId 为键的 upsert；结果直接返回给 Pi，由会话保存。
  - 删除每次运行的 context 制品和 `recruiting.context.adopted` 事件，与第 1 号审计类 A 一起做。
  - `recruiting.material.read` 证据改成在 `role_revisions.sourceRefs` 里直接引用制品 id 和哈希，不再查事件。
  - 删除 `recruiting.read` 的读取路径（它没有写入方）。
  - 搜索原始数据只放在制品里，`external_effects.result` 只留引用。
  - 发信和 campaign 行增加 `roleId` 列（第 8 号审计的建议），删掉按 JSON 去查的 SQL。
- 采用的机制：Claude Agent SDK sessions（transcript 就是工具结果的记录）；Workloop M5 §5.1；Postgres"一个真相，其余派生"。外部发送仍然保留 effect 回执，这是发信护栏（第 6 号审计采用的 Stripe 幂等语义）。
- 删除的东西：recruiting.ts 中 effect 重放核对的代码块（例如 2657-2700、2283-2363，以及 shortlist、crm_target 的对应部分），recruiting-context.ts:178-216，证据查询 3074/3201/3508-3545/2899-2943/4009/4244/4972，`savedProviderBody` 回填。
- 风险：高（recruiting.ts 有 9,442 行，改动面大）。分两个 PR 做：先删死的和副本（`recruiting.read`、context 制品、result 里的整份副本），再改内部写入不走 effect。用 journey `jd-link-opens-role`、`jd-upload-pdf`、`feedback-then-more`、`schedule-interview` 验证。和第 2 号审计（effect 当审批）、第 8 号审计（发信归属）有重叠，要和它们合并成一个改动，不要各改各的。
- 涉及文件：`db/src/recruiting.ts`、`adapters/src/recruiting-context.ts`、`executor.ts`（effect 创建 4010、10236 一带）、`db/src/mail-replies.ts`、`adapters/src/campaign-send-record.ts`、schema。

**E. 人这一行上存判断、分数和评审（D8、D9、D10）。**
- 改动：
  - `recruiting_candidates` 增加 `verdict`（good_example、not_fit，加上来源消息和引用，格式和 consideration 一样）。面板和 `recruiting_feedback` 工具都写这一列；`latestVerdictsSql` 改为直接读列。
  - 增加 `grade`、`gradedPageId`，只在第一次写（`WHERE grade IS NULL`），列表读这一列，替换 recruiting.ts:5679-5693 的"取最新"。
  - 评审结果写入 `recruiting_assessments`（要求修订版本、逐条判断、证据），`occurrences` 恢复成纯投影。`judgingRoles` 改为数据库约束（同一个人在同一个要求版本下 `ON CONFLICT DO NOTHING`）。
  - 迁移时用一次 SQL 回填：从 effects、messages、occurrences 取出现有的判断和分数（分数取最早的一条）。
- 采用的机制：P2、P3、P5 本身；Postgres 一个事实一列；Workloop 的投影不回写原始数据。
- 删除的东西：search-quality.ts:59-82 的 UNION 拼接；criteria-check.ts:323-347 对 occurrences 的改写；`judgingRoles`。
- 风险：中等。分数改成"第一次的值"后，部分人的分数会变。先在 staging 上对比一个岗位的列表再发。计数用 journey `find-20`、`feedback-then-more` 测。这一类会改变现在的行为，按 P12 要先报告、等同意再动手。
- 涉及文件：`db/src/recruiting.ts`（列表读取、反馈写入）、`db/src/recruiting-search-quality.ts`、`adapters/src/recruiting-criteria-check.ts`、`adapters/src/recruiting-round-check.ts`、web 面板反馈的写入接口（router 中的 recruiting feedback）、schema 加回填迁移。

**F. 删除遗留（D13、D14）。**
- 改动：
  - 语义记忆：先确认 staging 和 prod 有没有 `space_memory_configs` 行。如果有，一次性导出到 `/memories/agent/recalled.md`；然后删除 `recall_memory`、memory-provider-factory 和两个服务适配器、clear 时的 purge、`threads.historyCompaction*`。
  - 删除死列和死表：`memory_documents.data`、`runs.checkinReplyIds`、`calibration_rounds.status/version/statusAt`、`message_thinking`（及 `saveRunThinking` 和 `loadMessageThinking`，等第 0 号审计 PR10 的 seed 清零之后）、`agent_homes`、`browser_profiles`（及 repos.ts:198）、`recruiting_research_tasks/actions`（及 recruiting.ts 中的读取和 `candidate_pages.taskId/actionId`）。`recruiting_assessments` 如果类 E 不用它，也一起删。
- 采用的机制：P10。
- 风险：低。每张表先在 staging 上数行数；数据迁移不可逆，所以先备份再 DROP。
- 涉及文件：schema 加迁移、`memory/src/index.ts`、`adapters/src/memory-provider-factory.ts`、`supermemory-memory-provider.ts`、`serenity-memory-provider.ts`、`memory-tools.ts:414`、`builtin-tools.ts:956-967`、`executor.ts:7668-7680`、`api/router.ts:2954-2990`、`api/memory-provider-config.ts`、`db/src/message-thinking.ts`、`db/src/repos.ts:198`、`db/src/recruiting.ts`（研究任务部分）、`db/src/events.ts:411-428`。会和第 0 号审计 PR10 碰到同一批文件，可以合并。

**G. 缓存回到该在的地方（D15、D16）。**
- 改动：`recruiting_overview_snapshots` 改成 TanStack Query 的持久化缓存（IndexedDB），然后删除这张表和 `db/recruiting-inbox.ts` 中对应的部分。`judgingRoles` 跟着类 E 处理。`createRunHistoryCache` 跟着重复机制第 1 类处理。
- 采用的机制：Workloop §3.2 的客户端 IndexedDB；TanStack Query persistQueryClient。
- 风险：低。
- 涉及文件：`apps/web/src/shared/recruiting-read-cache.ts`、`db/src/recruiting-inbox.ts`、schema。

## 六、有意保留的（维护者决定优先于 harness）

- `external_effects` 里对外发送的部分：发信确认和防重复（P17，四个护栏之一）。harness 本身没有这一层，这是我们必须自己做的。
- 无人值守写记忆的护栏：读 `events` 中的 `agent.tool.called`（tool-gate.ts:21-36）。它属于数据隔离护栏（BRIEF 补充说明）。今后可以改成读 Pi 会话里本次运行的工具调用，这样就不再依赖 events，但这个护栏本身保留。
- 花费账本 `usage_records`，与 Pi 的 `session_usage` 并存：花费上限是护栏，要按账号、岗位、研究点数和连接器调用来记（schema:1298-1350 有触发器写入），Pi 的账本表达不了这些。
- CRM 镜像表：P18"付费和外部查询要复用"，加上首页的读取性能。它是外部 CRM 的缓存，不是第二个真相（外部 CRM 才是）。
- 一个对话对应一个岗位（`threads.activeRecruitingRoleId` 和 `recruiting_roles.sourceThreadId`）：维护者 11-28 的决定。
- 不加"阶段"字段：候选人状态由各条记录拼出来，P9 要求如此（第 9 号审计已经保留）。

## 七、需要在 staging 上读一下（全部是只读的安全查询）

- `SELECT count(*) FROM agent_homes; … FROM browser_profiles; … FROM message_thinking; … FROM recruiting_assessments; … FROM recruiting_research_tasks; … FROM recruiting_research_actions;`
- `SELECT count(*) FROM memory_documents WHERE data IS NOT NULL;`
- `SELECT count(*) FROM space_memory_configs;`
- `SELECT count(*) FROM runs WHERE "checkinReplyIds" IS NOT NULL AND "createdAt" > now() - interval '3 days';`（看看还有没有新写入）
- `SELECT count(*) FROM recruiting_calibration_rounds WHERE status <> 'shown';`
- `SELECT count(*) FROM threads t WHERE t."historyCompactionSummary" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_sessions s WHERE s."threadId"=t.id);`（还没 seed 的对话）
- `SELECT "roleId","candidateKey",count(DISTINCT "matchFields"->>'match_tier') FROM recruiting_candidate_occurrences GROUP BY 1,2 HAVING count(DISTINCT "matchFields"->>'match_tier')>1 LIMIT 20;`（D9：有多少人有多个不同的分数）
- API 服务的环境变量里有没有 `ACTOR_DATABASE_URL`（D5）。
- 日志：`run projection usage not recorded` 最近 7 天出现的次数（D3）。

## 附录：没有 RLS 的表（schema 中 @@map 的表名，减去 first-batch.sql 和迁移里启用了 RLS 的表）
account, action_approval_rules, agent_connections, agent_homes, agent_secrets, agent_skills, attempts, billing_accounts, boards, bot_deletions, bot_mcp_servers, bot_secrets, bot_sections, bots, browser_profiles, capability_installs, chat_group_members, chat_groups, cloud_agents, computer_execution_leases, computer_updates, computers, connections, conversation_sessions, deployment_settings, external_conversations, external_messages, integration_provider_configs, invitation, mcp_oauth_sessions, mcp_servers, member, memory_documents, memory_revisions, message_embeddings, message_thinking, messaging_channel_members, messaging_channels, messaging_identities, messaging_link_codes, messaging_outbound, model_oauth_sessions, organization, organization_logos, push_tokens, rateLimit, recruiting_crm_sync_passes, routines, scratchpad_items, secrets, sending_mailbox_assignments, session, session_entries, session_inputs, session_list_elements, session_usage, session_values, space_members, space_memory_configs, space_model_preferences, space_voice_preferences, spaces, taught_skills, ticket_comments, tickets, usage_records, user, user_model_credentials, user_voice_credentials, verification。其中身份认证、部署配置和公共缓存不需要 RLS；需要补的见类 C。

没有跑任何东西：没有运行测试、评估或 staging。上面全部是读代码得出的。
