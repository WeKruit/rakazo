# 前端连接层：我们的做法 vs harness

读的代码：rakazo 853a66a（本地分支 c935238 只多 #1941 之后的 5 个后端文件，前端文件与 853a66a 相同）。只读，没改代码，没跑东西。
接着 `4-queue-ui-sync.md` 第 11–14 行往下写（重连全量重读、抽屉 3 秒轮询、work estimate 30 秒轮询、进度断线丢失），那几行不重复计数，只在下面引用。

参考（都读了原文）：
- Workloop PRD `docs/handoff/2026-10-23/workloop-prd-zh.md`：第 28/80 行（“事件日志是唯一事实来源，前端用同一套 reducer 投影”），§2.7 队列 UI，§2.11 等人时的 run，§2.12 UX 状态（“客户端跟上日志后从日志推导，否则用同步行；从不混用”），第 1524 行（侧栏不靠轮询，Loom 走同一条连接），M10 §10.2–10.4（一条连接、缓存→追赶→尾流、yield 卡片的状态来自日志）。
- Claude Agent SDK：[Handle approvals and user input](https://code.claude.com/docs/en/agent-sdk/user-input)（AskUserQuestion 经 `canUseTool` 挂起，直到回调返回 `answers`；“Redirect entirely: use streaming input”），[Sessions](https://code.claude.com/docs/en/agent-sdk/sessions)（session 就是推给客户端的那串消息，按 id resume）。
- Vercel AI SDK [Resume streams](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams)：挂载时 GET 恢复 active stream，文档没有另外重读消息；停止要一个专门的 stop 接口，`stop()` 只关连接。
- WHATWG [Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)：重连时用 `Last-Event-ID` 报告最后的事件 id。
- Supabase [Postgres Changes](https://supabase.com/docs/guides/realtime/postgres-changes)：客户端按表和行（`filter: id=eq.1`）订阅数据行的变化，变化由数据库那一行发出，不由调用方猜；人多时用 Broadcast。页面没有讲投递保证和重连补发。
- 项目规则：rakazo AGENTS.md “Frontends express intent and render state; the backend owns orchestration”，P5（一个数），P9（代码不读人写的字），开发标准 2（实时更新，不用轮询）。

不在本层：交接线程 PR A（job 记录等）和 PR B（卡只在子会话出一张、web 的 role_link 卡）。`duplicate-mechanisms-20261129.md` 第 3 类（“这个会话在不在干活”七种读法）。这里只引用。

## 一致的路径（每行一句，带参考）
- 会话事件流按游标续传：客户端带最后的 `seq` 重新订阅（`core/thread-subscription.ts:69,89`），服务端从游标后补发再尾随（`api/router.ts:2801-2862`，`db/events.ts` follow）。等同 SSE 的 Last-Event-ID。KEEP。
- 发送带 `clientNonce`，网络失败用同一个 nonce 重发（web `useShellMessages.ts:448-466,470-487`；mobile `lib/thread-feedback.ts:93-108`）。等同 Workloop 的输入幂等 key（§2.8）。KEEP。
- web 和 mobile 共用一个事件 reducer（`core/thread-reducer.ts:19-21,315`；mobile `lib/api.ts:1329-1335`）。等同 Workloop M10-06 共享纯 reducer。KEEP。
- 浏览器 IndexedDB 存最近会话，打开先画，再读 head，缺的事件少于 200 条就只补事件（`lib/saved-threads.ts:3-12`，`useShellThreads.ts:413-438`）。等同 Workloop §10.3 缓存→追赶→尾流。KEEP。
- 按卡：web/mobile 都走 `threads.answer`（`useShellMessages.ts:206-212`，mobile `thread.tsx:1884-1890`）。服务端把答案交给挂起的那次调用；调用已经收不了，就把按钮的字当一条普通消息发出（`router.ts:3228-3304`，`db/closed-asks.ts`）。等同 AskUserQuestion 的答案回到那次工具调用。KEEP（服务端部分）。
- 停止走专门的 `threads.stop`（`useShellAgentActions.ts:160,183`；`router.ts:2926-2930`）。等同 AI SDK 的专门 stop 接口。KEEP 接口本身（乐观清空见第 11 行）。
- 卡旁边打字就是一条普通消息（`thread-target.ts:834-846`）。等同 Agent SDK “Redirect entirely: streaming input”。KEEP。
- Electron 不自带数据通路，渲染进程的请求由主进程 `net.fetch` 转发（`apps/desktop/src/main.ts:490`）。等同 Workloop §10.8。KEEP。
- 在线心跳 `notifications.desktopActivity` 每 45 秒（`useShellNotifications.ts:175-181`），用来在电脑前时压住手机推送。等同 Workloop §2.12 通知规则。KEEP。
- 页面上的操作（如加入 shortlist）直接调业务服务，带 `expectedRevision`（`recruiting/useRecruitingWorkspace.ts:811-817`）。等同 AGENTS 设计原则 9（页面和工具共用业务服务）。KEEP。

## 不一致的地方
编号接 4-queue 的 14 往下。状态一栏：VERIFIED = 两边都读了。

| # | 路径 | 我们（file:line，做了什么） | harness（出处，怎么做） | 类 | 结论 | 状态 |
|---|---|---|---|---|---|---|
| 15 | 界面和模型读两份记录 | 模型读 Pi 的 session 记录（`agent-session/postgres-session-storage.ts`，表 `session_entries`）。界面读另一份：`run-projection.ts:43-47` 把 Pi 事件“投影”成 `tasks/runs/messages/events` 四张表，界面只读这四张（`threads.get` `router.ts:2738-2760`，订阅读 `events`）。卡是否在等、run 在不在跑，界面看的是 `runs.status`，模型看的是 session 里那次调用挂没挂。两份各自写，可以不一致。 | Workloop：一份 `event_log` 是唯一事实，后端 `state.Apply` 和前端 `reduce.js` 折叠同一份（PRD 28、80 行）；控制面的投影按 `last_event_seq` CAS 更新，旧 seq 丢弃（M5 1446-1447 行）。Agent SDK：session 就是推给客户端的同一串消息（Sessions 页）。 | G | REPLACE WITH 从 Pi session 记录单向投影（带 seq CAS） | VERIFIED（结构）。实际漂移多少需要 staging 只读查询：同一会话里 `runs.status='waiting_input'` 的行，对比 `session_entries` 最后一条是否是挂起的提问调用 |
| 16 | 卡能不能按，由前端算 | `answerableAskMessageIds`（`core/answerable-ask.ts:189-212`）按 `runs.status==='waiting_input'` 和块的 `status` 算；`timedOutAskMessageId`（`:219-236`）、`reopenedAskMessageIds`（`:314-329`）、`closeEndedAsks`（`:40-51`）再补规则。用在 `Transcript.tsx:612`（`canAnswer`，否则显示 InactiveAsk，`AskCard.tsx:238-245`）、`ShellConversation.tsx:262-268`、`StackedConversation.tsx:146`、mobile `thread.tsx:2067`。`useShellMessages.ts:196-205` 算出“不能答”就直接 return，按了没反应也没提示。可服务端对任何一次按都收（第 7 条“一致”）。 | Workloop：卡是不是交互，看日志里那次调用是否 `yielded`（§10.4 “yield 工具…渲染交互卡，提交 tool_result”；§2.12）。Agent SDK：`canUseTool` 挂起到回调返回，UI 只负责展示和回传。规则：前端只表达意图、显示状态。 | H | REPLACE WITH 服务端写在卡上的一个状态字段（open/answered/closed），前端只按它显示；删前端四个推导函数在客户端的使用，删 `answerMessage` 的提前 return | VERIFIED |
| 17 | 校准轮的投票绑在“最新一张卡” | `ShellConversation.tsx:270-275`：角色会话里最新一张可答的卡，就去读 `recruiting.calibrationRound`，在卡上显示投票。哪张卡带投票是前端按位置猜的。 | 同上：卡要显示什么，跟着那次调用的数据走（Workloop §10.6 按工具名注册渲染器）。 | H | REPLACE WITH 卡块自带 round id，渲染器按 id 读 | VERIFIED |
| 18 | 三个输入框，三种路由 | web 主输入框：只在“不显示工具活动”时发 `addressing:"coordinator"`（`useShellMessages.ts:453`），也就是一个显示偏好决定了消息给谁。抽屉/停靠的 Kruit 输入框不发 addressing（`StackedConversation.tsx:176`），mobile 也不发（`thread-feedback.ts:94-106`）。没 addressing 时服务端在原话里找 `@名字`、`@everyone` 来决定唤醒谁（`thread-target.ts:880-886` → `core/group-mentions.ts:44-50`）。 | P9：代码不读人写的字来决定事情。AGENTS：普通界面只有一个助手，coordinator 负责路由。Workloop：指定子 agent 用结构化的 `agent_id`（§2.7 “子 agent 输入 带 agent_id”）。 | I | REPLACE WITH 服务端对正文一律按 coordinator 处理，只认输入框里结构化的提及（chip id）；删 `addressing` 字段和按文本找名字 | VERIFIED |
| 19 | 停靠的 Kruit 发消息不幂等 | `StackedConversation.tsx:176` 的 `threads.send` 没有 `clientNonce`、没有重发、没有本地回显；靠 30 秒 `PENDING_MS` 假装“开始了”（`:23,63,147-148`）。这个组件也是 Kruit 停靠在角色页旁边的主对话（`Shell.tsx:603-614`），不只是一个抽屉。 | Workloop P1 输入幂等 key、失败回填输入框（§2.8）；“发送中”显示到服务端的用户记录出现为止（§2.12 `messagePending` 直到 `lastUserEntrySeq > sentAtSeq`）。 | I | REPLACE WITH 所有输入框共用一个发送函数（nonce、重发、回显） | VERIFIED |
| 20 | `interrupt: true` 没人读 | web 每次发都带 `interrupt: true`（`useShellMessages.ts:452,474`），mobile 也带（`thread-feedback.ts:98`），契约里有（`contracts/rpc.ts:302-303`，`db/events.ts:293-294`），但 api/db/adapters 里没有任何代码读它（grep 只有声明）。服务端总是把消息 steer 进正在跑的那次（`thread-target.ts:834-846`）。 | Workloop 把 interject / steer / follow_up 分开，各有实现（§2.7、2.10）；Pi steer 在下一个边界注入。P10：不留没用的东西。 | J | DELETE 字段（要“立刻打断”另立需求，用 Pi abort+steer） | VERIFIED |
| 21 | mobile 自己一套订阅，还一直轮询 | mobile 不用 `runThreadSubscription`，自写循环（`thread.tsx:1466-1567`），自己列了一份要折叠的事件（`:1497-1512`，少了 `thread.suggestion`、`run.steering.claimed`，和 `thread-reducer.ts:79-99` 不同）。另有定时全量 `threads/get`：跑着且已订阅时每 1.5 秒，没订阅 0.75 秒，空闲 5 秒（`lib/refresh.ts:1-18`，`thread.tsx:1599-1620`）。 | WHATWG：重连带最后 id 续传即可。Workloop §10.3：web、桌面、headless 共用一个 `SessionStore`，一次追赶一条流。AGENTS 开发标准 2：不用轮询。 | F | REPLACE WITH mobile 也用 `core/runThreadSubscription` 和同一份事件表；DELETE `lib/refresh.ts` 的定时读 | VERIFIED |
| 22 | 本地回显按文字配对 | 服务端的用户消息到了，前端按“文字相同”找对应的回显，找不到就删最早的一个（`thread-reducer.ts:753-760`）。服务端的 `thread.message.created` 不带 `clientNonce`（`thread-target.ts:859-871`）。 | Workloop：排队项只显示服务端确认的 `input.queued`，按 id 对上（§2.7）。规则 P9：代码不比人写的字。 | F | REPLACE WITH 事件带 `clientNonce`，按 nonce 配对 | VERIFIED |
| 23 | 其他轮询 | 定时任务历史每 15 秒（`RoutineRunHistory.tsx:109-144`）；电脑文件列表定时读，同时已订阅命令完成事件（`computer/FilesApp.tsx:94-97`）；额度提示定时读（`CreditsNotice.tsx:23`）。 | AGENTS 开发标准 2；Supabase/Workloop 都是数据变了才推。 | F | REPLACE WITH 事件触发重读（定时任务的 run 事件、文件命令事件已有）；额度可 KEEP（不是对话状态，低频） | VERIFIED |
| 24 | 侧栏：服务端有流，客户端不用，改成轮询 | web 侧栏聚焦时每 15 秒 `refreshBots`（`useShellRoster.ts:403-413`，注释写着 ponytail），另外每次 run 结束、bot 变动、出现 role_link、`needsInput` 变化都整表重读（`useShellThreads.ts:584-599,754-761`），多个 tab 之间再用 BroadcastChannel 互传状态（`lib/bot-run-status.ts:50-75`）。服务端早有 `spaces.subscribe` 流（`router.ts:1219-1260`，契约 `rpc.ts:379-387`），web 和 mobile 都没调用（grep 只有 router 和 events.ts）。而且它只发 bot，不发角色（group）。 | Workloop：侧栏 Work 列表不靠轮询，投影变化经同一条连接推到客户端，一个 leader tab 写缓存（PRD 1524 行，§10.5）。 | K | REPLACE WITH 一条账户级变化流：扩展 `spaces.subscribe` 覆盖角色和“在干活/等你”（数据来自 dup 第 3 类那一个读法）；DELETE 15 秒轮询、按事件整表重读、BroadcastChannel | VERIFIED |
| 25 | 账户页借 Kruit 主对话的流当通知 | Inbox 等账户页自己没有流，就订阅 Kruit 主对话，并靠 id 前缀 `recruiting-global-` 认出它（`recruiting/useGlobalRecruitingChanges.ts:8-21`；同样的前缀判断在 `Shell.tsx:457`）。注释记了一次真实漏掉：夜里发出的邮件，开着的 Inbox 没显示（gate 63c860bb）。 | Supabase：按表/按行订阅数据变化（postgres_changes `filter`）。Workloop：环境 feed 和 Loom 是账户级的，不挂在某个会话上（§10.2 帧表）。 | K | REPLACE WITH 第 24 行那条账户级流；DELETE `useGlobalRecruitingChanges` | VERIFIED |
| 26 | 哪些事件刷新招聘面板，靠手写工具名清单 | `eventChangesRecruitingPanel`（`useShellRecruitingRefresh.ts:12-82`）列了 `recruiting_research`、`recruiting_feedback`、`recruiting_role`、`recruiting_shortlist`、`recruiting_crm_import`、`recruiting_reply` 等工具名和结果形状。服务端只有少数写入点发 `recruiting.changed`：`db/recruiting.ts:256-268`（调用在 668、729、1289、8596），`adapters/recruiting-reads.ts:151,4907,4937`，`recruiting-profiles.ts:1192`。新加一个会写数据的工具，不进清单，面板就不刷新。 | Supabase：变化由数据那一行发出（INSERT/UPDATE 事件），订阅方不用知道是谁写的。 | K | REPLACE WITH 每个招聘写操作在同一事务里追加一条数据层变化事件（roleId + 哪类数据），前端按 roleId 失效；DELETE 工具名清单 | VERIFIED（代码）。漏刷的实际例子见第 25 行的 gate |
| 27 | 界面上的第二个人数 | “N 人已加入”：跑的时候，用 `recruiting.roleCandidates.total` 现在的值减去这个 tab 第一次读到的值（`lib/run-people-progress.ts:11-52`，显示在 `ShellConversation.tsx:121-122`，调用 `useShellController.tsx:832`）。`total` 是保存的人加 CRM 的人，不分是否符合要求、是否已给招聘方看（`adapters/recruiting-reads.ts:4377-4443`）。基线取决于 tab 什么时候打开，中途打开就少算。 | P5：一个数，界面上不许出现第二个人数（found/returned/saved）。Workloop 的进度行来自日志里的 `progress.summarized`（§2.12）。 | L | DELETE（要显示进度，就显示工具结果里告诉模型的同一个数，随进度事件带下来） | VERIFIED |

引用、不另计：卡按完整表重读、发送后造一个 queued run、停止乐观清空（4-queue 第 11 行）；抽屉 3 秒轮询（第 12 行，补充：它也是停靠的 Kruit 主对话，见第 19 行）；work estimate 轮询（第 13 行，且 `0-own-harness-inventory` O99/O107 已判 DELETE，后端删了前端 `lib/work-estimate.ts` 一起删）；界面“在干活/等你”混用快照的 run 行、事件、`group.needsInput/working`（`db/groups.ts:94-99`、`db/background-work.ts:150-238`）和整表重读，Workloop §2.12 明说“从不混用”，这是 dup 第 3 类。

## 分类（每类一个改动）

### F. 所有客户端一条“快照 + 游标后事件”通路（第 21、22、23 行；接 4-queue 第 F 类）
- 改动：mobile 改用 `runThreadSubscription` 和 `SNAPSHOT_EVENT_TYPES`，删定时全量读；服务端在 `thread.message.created` 里带 `clientNonce`，reducer 按 nonce 收回回显；定时任务历史、文件列表改为事件触发重读。
- 采用：WHATWG Last-Event-ID 续传；Workloop §10.3 一个共享 store。
- 删除：`apps/mobile/lib/refresh.ts` 的定时读、`thread.tsx:1466-1620` 的自写循环和定时器、`settlePendingUserMessage` 的按文字配对、`RoutineRunHistory` 的 15 秒循环、`FilesApp` 的 interval。
- 风险：低。和 4-queue F 类同一批文件，放同一个 PR 或排在它后面。
- 文件：`apps/mobile/app/thread.tsx`、`apps/mobile/lib/refresh.ts`、`apps/mobile/lib/api.ts`、`packages/core/src/thread-reducer.ts`、`apps/api/src/thread-target.ts`（事件 payload 加 nonce）、`apps/web/src/features/routines/RoutineRunHistory.tsx`、`apps/web/src/shared/components/computer/FilesApp.tsx`。

### H. 卡的状态只有服务端写的一个字段（第 16、17 行）
- 改动：服务端在卡块上维护 `status`：open（那次调用挂着，或服务端认为按下会被收下）/ answered / closed，随 `thread.message.updated` 推下来。前端只按这个字段显示按钮，按下一律发 `threads.answer`，结果由服务端决定（交给调用或当成普通消息）。校准轮的卡带 round id。
- 采用：Workloop yield 卡状态来自日志（§10.4）；Agent SDK AskUserQuestion 由 `canUseTool` 挂起和回传。
- 删除：web/mobile 对 `answerableAskMessageIds`、`timedOutAskMessageId`、`reopenedAskMessageIds` 的使用，`useShellMessages.ts:196-205` 的提前 return，`ShellConversation.tsx:270-275` 按位置找校准卡。服务端自己的用途（`session-seed.ts:152`、`api/thread-message-pages.ts:280,306`）留着，或改读同一个字段。
- 和 PR B 的重叠：`answerableAskMessageIds` 里 `answerTarget`（复制到主聊天的卡）那个分支（`answerable-ask.ts:200-204`）和 `closeEndedAsks` 的 `answerTarget` 条件归 PR B 删，这里不动；不改 `RoleLinkCard`（`ShellMessage.tsx:723-856`）。H 在 PR B 合并之后做。
- 风险：中。卡的显示面广（连接卡、密钥卡、邮件回复卡）。eval：卡超时后再按、run 停了再按、抽屉里按，三种情况都要被收下。
- 文件：`packages/core/src/answerable-ask.ts`、`packages/db/src/events.ts`（卡状态写入）、`apps/web/src/pages/shell/{Transcript,ShellConversation,StackedConversation,useShellMessages,useShellController}.tsx/.ts`、`apps/web/src/shared/components/AskCard.tsx`、`apps/mobile/app/thread.tsx`。

### I. 一个发送函数，路由归服务端（第 18、19 行）
- 改动：web 主输入框、停靠/抽屉、mobile 都调用 core 里同一个发送函数（nonce、重发、回显）。服务端对正文不再找 `@名字`，只认结构化提及；去掉 `addressing`。
- 采用：Workloop `submit_input{agent_id}`（§10.2/§2.7）；P9。
- 删除：`addressing` 契约和 `thread-target.ts:880-886` 的分支、`resolveGroupTargetBotIds` 里按文本找名字的部分（`group-mentions.ts:44-50`）、`StackedConversation` 自己的 send 和 30 秒 pending。
- 风险：开发者视图里有人习惯打 `@Name`：结构化 chip 仍可用。和交接线程 PR A 的 delegate_work 无关（那是模型的工具，不是输入框）。
- 文件：`apps/web/src/features/chat/useShellMessages.ts`、`StackedConversation.tsx`、`apps/mobile/lib/thread-feedback.ts`、`packages/core/src/composer-mentions.ts`、`packages/core/src/group-mentions.ts`、`packages/contracts/src/rpc.ts`、`apps/api/src/thread-target.ts`。

### J. 删没人读的 `interrupt`（第 20 行）
- 改动：从契约、`db/events.ts` 类型、web 和 mobile 的调用里删掉。可以和 I 同一个 PR。
- 文件：`packages/contracts/src/rpc.ts`、`packages/db/src/events.ts`、`apps/api/src/thread-target.ts`、`apps/web/src/features/chat/useShellMessages.ts`、`apps/mobile/lib/thread-feedback.ts`。

### K. 一条账户级变化流，由数据层发（第 24、25、26 行）
- 改动：每个招聘写操作在同一事务里追加一条数据变化事件（roleId + 数据类别），走一条账户级流；把 `spaces.subscribe` 扩展成这条流，同时发 bot、角色和“在干活/等你”（读 dup 第 3 类的那一个读法）。客户端按 roleId 让缓存失效。
- 采用：Supabase postgres_changes（变化由数据行发出，按行过滤）；Workloop Loom/环境 feed 走同一条连接（PRD 1524，§10.2）。
- 删除：`eventChangesRecruitingPanel` 清单、`useGlobalRecruitingChanges`、`recruiting-global-` 前缀判断的这处用法、`useShellRoster` 15 秒轮询、按事件整表 `refreshBots`、`bot-run-status.ts` 的 BroadcastChannel。
- 风险：中。依赖 dup 第 3 类先落地“在干活”的单一读法；事件量要合并（现有 1 秒合并窗口可以留在客户端）。
- 文件：`packages/db/src/recruiting.ts`（`recordRecruitingChange` 推广到所有写入）、`packages/db/src/events.ts`（followSidebar）、`apps/api/src/router.ts:1219-1260`、`packages/contracts/src/rpc.ts`、`apps/web/src/pages/shell/{useShellRecruitingRefresh,useShellRoster,useShellThreads}.ts`、`apps/web/src/pages/recruiting/{useGlobalRecruitingChanges,AccountRecruitingView,MailReplyCards}.tsx/.ts`、`apps/web/src/shared/bot-run-status.ts`、mobile 侧栏（`apps/mobile/app/index.tsx`）。

### L. 删界面上的第二个人数（第 27 行）
- 改动：删“N 人已加入”。如果要进度，就用工具结果里给模型的那个数（P5 的那个），随进度事件带下来，界面只显示它。
- 删除：`apps/web/src/lib/run-people-progress.ts` 及其测试、`useShellController.tsx:832` 调用、`ShellConversation.tsx:121-124`。
- 风险：低。文案删除，按 AGENTS 要在 PR 里引用被删的字。
- 文件：上面三个。

### G. 界面从 Pi 记录单向投影（第 15 行，长期）
- 改动：`run-projection.ts` 只从 Pi session 记录投影，带 seq CAS，界面读的表成为它的纯投影；不再有第二处直接写 run 状态和卡状态。
- 采用：Workloop “一份日志，多种视图”和投影 CAS（PRD 28、80、1446-1447 行）。
- 删除：投影以外直接改 `runs.status` / 卡状态的写入点（具体清单要在交接线程 PR A 之后再数，因为 job 记录会改这些表）。
- 风险：大。排在 PR A、H、dup 第 3 类之后；先跑上面那条 staging 只读查询看漂移有多少再定。
- 文件：`packages/adapters/src/agent-session/run-projection.ts`、`session-driver.ts`、`packages/db/src/events.ts`。

## 有意保留
- 本地回显（发送后立刻显示自己的消息）：Workloop 不回显，但我们的用户要即时感；只把配对改成按 nonce（第 22 行）。
- 发送时带上页面上选中的东西（`recruitingContext`：角色名、联系人、排期计划，`useShellMessages.ts:333-346`）：这是表达意图，和 IDE 把选中的代码带给模型一样，不是前端在定状态。
- IndexedDB 会话缓存和招聘读缓存（`lib/saved-threads.ts`、`lib/recruiting-read-cache.ts`）：只用于显示，动作前服务端重新校验（文件头注释写明）。
- 开发者视图里显示的 agent 身份和提及 chip：AGENTS 允许只在部署者视图出现；只改成结构化，不删视图。

## 总数
13 行不一致（第 15–27 行），7 类：F（3 行）、H（2）、I（2）、J（1）、K（3）、L（1）、G（1）。都已读两边。只有第 15 行的“实际漂移多少”需要 staging 只读查询。
