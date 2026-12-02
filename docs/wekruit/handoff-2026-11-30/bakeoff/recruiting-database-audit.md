# 招聘数据库可靠性审计

## 当前工作树的跨端业务接口

下表按招聘者实际追问的事实列出写入方、读取方和已发现的差异。历史运行的结果保留在下方；这里的本地验证只覆盖明确列出的路径。

| 业务事实 | 写入与共同读取入口 | 已核对的差异与待验项 |
| --- | --- | --- |
| 岗位、原始需求与修订 | 网页创建、绑定和修订岗位。角色工具通过 `executeRecruitingRoleMutation` 写入，网页工作区和角色工具都用 `getRecruitingWorkspace` 读取岗位与当前修订。主聊的开岗工具在 `openRoleGroup` 打开对应会话，并复制招聘者原消息。[岗位接口](../../../../packages/db/src/recruiting.ts) · [角色工具](../../../../packages/adapters/src/recruiting-tools.ts) · [会话交接](../../../../packages/adapters/src/role-start.ts) | 核对同名岗位时需固定账号、岗位、来源会话及修订。完整旅程仍须从开岗原件追到后续变更后的同一岗位。 |
| 搜索进度、证据与费用 | Exa 终态原件经 `collectRecruitingTerminalPeople` 归集；角色活动、Results 与续搜从 `roleRequestFacts` 和 `verifiedRequestCount` 取得合格人数。费用由 `readRecruitingSearchBudgets` 从请求的搜索回执和在途预留读取；角色给主聊的消息携带该次读数、岗位、请求和观测时间。[终态归集](../../../../packages/adapters/src/recruiting-terminal-collection.ts) · [进度](../../../../packages/db/src/recruiting-request-progress.ts) · [费用账本](../../../../packages/db/src/recruiting-request-budget.ts) · [交接](../../../../packages/adapters/src/agent-session/claude-peers.ts) | 本机 PostgreSQL 合成重放含模型用量、其他请求和其他账户的费用。当前请求依次返回已结算/预留 USD 0/0.10、0.03/0.07、0.08/0；换请求后为 0/0。同版自主旅程还须核对主聊最终报数。 |
| 候选人列表、邮箱和子集 | 搜索结果和 CRM 成员由各自原件写入。工作树正在把网页和角色列表接到 `readRecruitingCandidatePage`，统一解析成员身份、已存邮箱和查找状态。子集工具用 `readRecruitingCandidateSubset` 返回同一岗位修订下的成员、已复核的其余人员、待核实人员和数量；原生交接与网页消息消费同一个 `RecruitingCandidateSubsetResult`。[列表读取](../../../../packages/adapters/src/recruiting-reads.ts) · [子集读取](../../../../packages/adapters/src/recruiting-candidate-subset.ts) · [返回契约](../../../../packages/contracts/src/recruiting.ts) · [网页消息](../../../../apps/web/src/pages/recruiting/CandidateSubsetReport.tsx) | 回归测试中，数据库列表已有 `saved@example.test`，没有补充查找回执时，原生工具把 **email 字段** 覆写为 `not_looked_up`。网页原有 CRM 成员补全，原生列表也曾跳过。待同版核对 Results、主聊和岗位聊天对同一个人的地址、查找状态、子集成员及数量。[原生工具测试](../../../../packages/adapters/src/recruiting-candidates-tool.test.ts) |
| 外联批准、实际投递和附件版本 | 批准卡记录收件人、内容与附件版本；`sendGmail` 校验获批文件并取得投递回执。主聊工具和角色的发送通知使用 `recruitingSendReceipts`。两个 Inbox 可追到获批投递，角色活动另行按时间汇总。[发送](../../../../packages/adapters/src/gmail-send.ts) · [回执](../../../../packages/db/src/mail-replies.ts) · [Inbox](../../../../packages/db/src/recruiting-global-inbox.ts) | 待招聘者从已发送详情实际下载旧版本，再按同一收件人、消息与文件哈希核对。批准、投递成功与候选人收件各有独立凭据。 |
| 候选人来信、归属和待答问题 | `admitCandidateArrival` 将原信投影到 Inbox；扫描、角色工具和收件箱实时读取复用 `matchingCandidateMailRoles`、`roleMayReadCandidateMail`。角色的 `roleCandidateMailHistory` 读取指定通信人的原信；回复草稿与排期确认沿用 `takeOpenQuestions` 处理待答问题。[身份读取](../../../../packages/adapters/src/candidate-mail-role-matches.ts) · [收件与历史](../../../../packages/adapters/src/candidate-mail-arrival.ts) · [待答问题](../../../../packages/adapters/src/reply-open-questions.ts) | 待在同次旅程验证同人多岗、归属不明由招聘者确认、共性问题的答复范围和个别候选人的例外。 |
| 候选人材料与文件 | 归档保留原信及文件引用。候选人卡的 `notes.materials` 和角色材料工具共同调用 `readCandidateMailMaterials`；`projectMailMaterialFiles` 按原文件 ID、哈希及权限确认现存副本。Files 删除由 `deleteArtifactFamily` 执行。[材料读取](../../../../packages/adapters/src/candidate-mail-materials.ts) · [角色工具](../../../../packages/adapters/src/agent-session/tools/recruiting/records.ts) · [文件删除](../../../../apps/api/src/artifacts.ts) | 旧版删除后仍显示可下载的缺陷已在当前投影修正。跨端验收仍需从候选人卡实际打开最新简历，并与原信曾附的版本分别核对。 |
| 排期、受邀人和 RSVP | 网页和角色都用 `listRecruitingSchedulingPlans` 读计划。获批预约从 `googleEventArguments(plan).attendees` 取得实际邀请名单；日历计划行现在复用该名单。服务商事件到达后替换计划行，网页展示事件中每位来宾的回应。[排期与预约](../../../../packages/db/src/recruiting-scheduling.ts) · [日历投影](../../../../packages/adapters/src/recruiting-live-correspondence.ts) · [参与人展示](../../../../apps/web/src/pages/recruiting/InterviewAttendees.tsx) | 修复前，计划行漏列额外来宾，面试官主持时还被列为受邀人。本地回归覆盖主持与受邀两种身份、改期后名单和实际 RSVP。待招聘者在旅程中展开该候选人的 RSVP 并重新打开私密简报。[回归测试](../../../../packages/adapters/src/recruiting-live-correspondence.test.ts) |
| CRM 联系人与通信记录 | 工作台经 `crmData` 调用 `getRecruitingCrmData`，角色联系人查询经 `readCrmRoleCorrespondence` 读取绑定 CRM 的岗位通信。CRM 导入用 `admitRecruitingCrmImport`、`claimRecruitingCrmImport` 记录写入；`syncRecruitingCrm` 将 CRM 已有记录同步到本地。[工作台](../../../../apps/web/src/pages/recruiting/CrmWorkbench.tsx) · [角色读取](../../../../packages/adapters/src/recruiting-tools.ts) · [导入](../../../../packages/adapters/src/agent-session/tools/recruiting/crm-import.ts) · [同步](../../../../apps/api/src/recruiting-crm-sync.ts) | 工作台分别标识并合并原生邮件和 CRM 邮件。两份来源是否会重复展示同一封原信尚未复现。待以同一服务商消息、候选人及岗位核对同步后与重试后的客户侧读数。 |
| 账号、岗位会话和助手机器人的记忆 | 网页知识页调用 `updateMemoryDocument`；角色的 `runMemoryCommand` 与网页均通过 `MemoryStore.commit` 提交修订。会话启动时 `loadAgentMemoryContext` 按用户、机器人及适用的群组范围加载。[网页修订](../../../../apps/api/src/memory-revisions.ts) · [角色工具](../../../../packages/adapters/src/memory-tools.ts) · [上下文加载](../../../../packages/adapters/src/memory-context.ts) | 账号偏好、岗位会话记忆与单次批准的适用范围不同。待在重新打开会话后验证已授权记忆仍可读，并检查另一岗位与另一账号的隔离。 |

## 12 月 2 日复审与执行计划

复审基线为 `b1150c34c`。沿招聘者开岗、找人、批准外联、候选人回信、材料归档、约面、CRM 到浏览器读回，核对了代码调用方和已有运行原件。本次复审是只读代码与证据审查。历史测试各自的版本、数据来源及可见结果见[主线实测记录](core-flow-test-audit.md)，任务状态沿用[产品看板](../../recruiting-kanban.md)。

**为什么一直在修还会复发。** 12 月 1 日的数据库审计已经修过文件提交后确认丢失、CRM 同步中断、Exa 原任务恢复和锁竞争。随后复现的四个故障发生在已有记录交给下一个入口时。以前的测试可以证明一封信已送达，却无法据此发现主聊查到零封、岗位报两封。完整的签收单位应是招聘者交代的一件事，以及下一位参与者拿到的同一个业务对象。每次发现差异，先找出原件、持久化记录、工具返回、agent 说法、用户屏幕之间**第一处**变化。

| 业务事实 | 已有写入和读取入口 | 复审结论与尚缺的证据 |
|---|---|---|
| 本次任务找到多少合格人选 | Exa 终态原件与岗位、请求、要求修订绑定。列表和进度复用原件证据；岗位、网页和续搜已接入共同的任务事实与人数定义。[证据读取](../../../../packages/db/src/recruiting-assessments.ts) · [进度与续搜](../../../../packages/db/src/recruiting-request-progress.ts) · [人数定义](../../../../packages/contracts/src/recruiting-request-progress.ts) | 真实原岗位重读两端均为 9/10，另 1 人待确认。单独重放更早的首份原件为 10/10。跨入口比较须锁定同一要求修订、请求和观测时点。两个合成版本（e81b05622、c99b98bb8）的原对话均把具备生产集群升级证据的八人列出并说成七人。十人都满足维护集群的硬要求，另外两人只有维护证据；子集与目标人数是不同的量。 |
| 已结算费用与尚在预留的金额 | 账本分别读取服务商结算与在途预留，余额计算会考虑两者；网页和角色上下文显式区分两项。[账本](../../../../packages/db/src/recruiting-request-budget.ts) · [岗位上下文](../../../../packages/adapters/src/agent-session/run-facts.ts) · [网页](../../../../apps/web/src/pages/recruiting/SearchRequestProgress.tsx) | c99b98bb8 第 2 步的 Role progress 和 Results 同为已结算 $0.00、预留 $0.10，无单独岗位上限。原运行另有 SDK 的 budget_usd 记录 used=0.2051799、total=5。岗位交给主聊时将约 $0.20 / $5 写成账户额度，主聊在 02:42:50 将它放进搜索进度。可见的第一处混淆在交接；没有服务商多扣费用的证据。 |
| 哪封信发给谁、附件是哪一版 | 批准卡绑定收件人、内容和文件，Gmail 投递记录带服务商消息 ID。主聊查发送回执，岗位统计活动，两个 Inbox 可按已批准投递查原件。[回执查询](../../../../packages/db/src/mail-replies.ts) · [岗位活动](../../../../packages/db/src/role-activity.ts) · [收件箱](../../../../packages/db/src/recruiting-global-inbox.ts) | 首邀曾被漏查，批次和投递曾被重复计数。已实测一次批准、一封收件；修正后两边都说一封。该次主聊独立读取被中断，不能当作第二份成功读回。发件箱修正后已在原合成岗位只读核实同版哈希，仍缺从已发送邮件详情实际下载的整链证据。 |
| 哪个岗位的候选人回了什么、给了什么、接受了哪个邀请 | 邮件按账号、来源邮箱、消息与线程读取；归档和排期可复用已批准的候选人转发地址关联。简历、联系方式和受邀人自己的日历回应分别保留来源。[身份绑定](../../../../packages/db/src/recruiting-gmail-contact-addresses.ts) · [排期校验](../../../../packages/db/src/recruiting-scheduling.ts) | 回信和排期曾使用不同的身份依据。修后合成场景完成同线程跟进、简历原件读回、电话归档、预约和候选人接受。最终招聘者未展开 RSVP、未完整复查邮件、也未请求并打开私密简报。客户侧 CRM 的同人同岗刷新及重试仍需同程验证。 |

**为什么旧门禁漏掉了差异。** 先前登记的 38 个普通发布场景中有 15 个发送场景，付费寻访和自主候选人场景均为零；这些能力放在另外的测试里。分项各自通过，可能来自不同岗位、不同构建、不同参与者。浏览器曾实际显示发送确认，而文字摘录在此前截断，评审据此误报白屏。独立准绳分别是供应商或隔离收件箱原件、作用域内的产品查询、用户实际看到的截图与下载字节。复用产品读取接口可以防转交时丢字段；独立原件可以发现该接口自身也读错。详见[门禁与采集审计](core-flow-test-audit.md)。

### 官方约定及取舍

- Exa 按 run ID 提供结构化结果、字段引用和费用信息，官方建议保存终态与 grounding。保留每次原件与岗位要求修订；给客户的判断沿用 Exa，读旧结果可以重放。[Exa 结果读取](https://exa.ai/docs/reference/agent-api/get-a-run.md) · [Exa 实践](https://exa.ai/docs/agent/best-practices.md)
- Gmail 的消息 ID 指向一封原信，threadId 指向会话；同步游标过期需重新同步。针对同一邮箱重放时，已有正文、方向和附件仍应可读。日历的事件状态和单个受邀人的 responseStatus 各有含义，客户查看时要能追到同一事件和受邀人。[Gmail 消息](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages) · [Gmail 同步](https://developers.google.com/workspace/gmail/api/guides/sync) · [Calendar 事件](https://developers.google.com/workspace/calendar/api/v3/reference/events)
- PostgreSQL 支持组合唯一约束，事务隔离级别决定连续查询是否看到同一快照。现有 `external_effects.idempotencyKey` 已唯一；复用已有业务键，审计并发时区分操作重复、回执重复和不同时刻的合法状态变化。跨服务的最终结果仍按供应商回执核对。[项目表结构](../../../../packages/db/prisma/schema.prisma) · [PostgreSQL 16 唯一约束](https://www.postgresql.org/docs/16/ddl-constraints.html) · [事务隔离](https://www.postgresql.org/docs/16/transaction-iso.html)

### 按这个顺序收口

| 顺序与负责模块 | 实际改动或检查 | 签收证据 |
|---|---|---|
| 1 · M2 寻访、M1 主聊与岗位 | 沿已定位的两条路径修复：角色给主聊汇报搜索费用时引用同一岗位、请求和观测时刻的 searchBudget，保留 SDK 运行预算各自的归属。子集先选成员，再按这些去重 ID 返回数量；如现有读取已带成员和数量，两处转述均沿用它。分类由 agent 依据 Exa 原证据完成。 | 调换人名、顺序、分组条件和金额，同时提供不同的运行花费、岗位预留和岗位实花，覆盖部分结算、全额结算、待确认与要求变更。每个报数能指回同一个集合，每个已花金额能指回结算回执，评审复算一致。 |
| 2 · M3 通信、M4 材料和约面、M7 CRM | 把一次获批操作贯穿主聊、岗位、收件箱、候选人档案、日历和 CRM，逐处记录实际调用的读取入口。复用上表已有函数；只有发现两个入口对同一事实给出不同答案时，才合并对应读取。 | 普通招聘者从已发邮件下载实际旧版本、从候选人卡打开最新简历、从日历详情展开该人 RSVP，并重新打开私密简报。相同候选人在两个岗位、同名文件多版本、断线重连和重复回执均核对归属；原信缺角色归属时先由人确认。 |
| 3 · M5 长任务、M8 验收 | 在同一发布候选版本、同一岗位和同一对话上，让独立招聘者与候选人自行交互，评审按原始回执、受权的产品查询和实际浏览器动作逐步判定。预算上限或步数用尽时单列尚未触达的目标。 | 招聘者交代一次，得到准确进度；付费搜索不重复创建，批准后逐封对上，不重问已给材料；客户侧 CRM 对齐；刷新后可以打开原件和事件。保存每次路径的实际结果，每个环节的通过都能追到同一个人和岗位。 |

本轮判断是现有 SDK 继续承担会话和工具调用，招聘业务优先收口在上述已有数据接口。现有证据不足以把这些复发归到 SDK。最新整链为 c99b98bb8 的合成运行，3/4 个业务目标、体验 5/10；真实 Exa 整链和发件箱附件修复在其他版本验证。生产放行仍按完整旅程和已有恢复演练要求执行。

## 12 月 1 日原审计

2026-12-01，产品提交 `8aa90dcfb`。使用合成账号、本机 PostgreSQL 16.15、正式 API、独立 worker 测试和受控服务商。下文把观察到的产品故障、受控故障注入、代码推断和生产待核实项分别标明。

## 审计时可复现的故障

| 优先级与模块 | 如何触发，实际结果 | 应该在哪修，如何验收 |
| --- | --- | --- |
| 先修 · Files 上传 | PostgreSQL 已提交文件记录，调用方没有收到成功响应。正式 `createOwnedArtifact` 的错误处理删除已被引用的文件。用同一上传标识重试，返回成功和原 ID，下载仍失败。真实提交，内存对象存储。候选人来信专用上传在相同注入下保住了字节。 | 统一两条上传路径对不确定提交结果的处理：从库中定位这次上传的归属、文件标识与存储键后再清理；已有文件必须可下载。验收覆盖新建、上传版本、重复提交和同时上传相同文件名。[通用上传](../../../../apps/api/src/artifacts.ts) · [来信专用保存](../../../../packages/adapters/src/received-mail-file.ts) |
| 先修 · 档案与文件删除 | 同一普通用户能下载已归档简历，从 Files 删除它，数据库文件行和模拟存储字节都消失。随后档案仍返回 `available`，保留已删除的 ID 并标作当前简历，下载失败。通过产品函数和独立 PostgreSQL 实测。 | 明确区分原信里曾收到什么和现在哪份文件可打开。删除后保留邮件历史，下载入口与实际可读文件保持一致；按用户明确的删除意图处理，不擅自复原。验同名多版、Drive 副本、刷新和换岗。[档案读取](../../../../packages/adapters/src/candidate-mail-materials.ts) · [删除文件](../../../../apps/api/src/artifacts.ts) |
| 先修 · CRM 同步 | 已完成成员、岗位、联系人、关联四步，读取邮件页失败。底层保留续传位置，外层把所有继续执行错误当作游标失效。真实同步循环、模拟来源连续三轮，每轮重新读取前四步。另一次初始组织列表不可读却写下完成时间，空账户按现有调度可等七天。 | 区分游标已失效、来源暂时不可读、成功读到零条。保留失败页；让其他账号继续；只有所需来源成功读完才写完整同步时间。让两个账号同时同步，第一个的邮件持续失败，验证第二个能完成且第一个只重查失败页。[调度](../../../../apps/api/src/recruiting-crm-autosync.ts) · [阶段和事务](../../../../apps/api/src/recruiting-crm-sync.ts) |
| 先修 · 已付费搜索的进度 | Exa 已经接下任务。查询原任务时持续返回 401、404 或 429，真实轮询器在每种响应下连续三次均安排五秒后重试，给岗位会话的更新为零。使用模拟 HTTP 响应；此次没有发起付费搜索。 | 在原搜索请求保存最后一次有效进度和读取受阻状态。按服务商错误性质安排重试与退避，通知原岗位；恢复后接着查询原服务商 ID。验查询恢复、持续限流和凭据失效，核对只发生过一次创建搜索。[轮询](../../../../packages/adapters/src/recruiting-agent-run-wait.ts) · [服务商响应](../../../../packages/adapters/src/people-search-runs.ts) |
| 先修对应运行路径 · 会话锁 | 全库回归中教学旅程在 `skills/start` 返回 500。PostgreSQL 在该用例结束前约 6 毫秒记录死锁，教学启动先锁住线程、再向会话插入停止输入；Pi 先写会话、再更新计数，外键校验又向线程请求 KEY SHARE。独立最小实验捕获到隐式外键 SQL；仅把实验的线程锁改成 NO KEY UPDATE，该计数更新成功。单独重跑整套 41/41 通过。证据指向 Pi 教学和停止流程。Claude 招聘会话走另一条历史持久化路径。 | 用受控并发交错教学启动、停止输入和历史提交，规定一致的锁顺序；对能安全重放的数据库事务重试整个事务。验一次操作一条输入，计数正确，调用方收到结果。[开始教学](../../../../apps/api/src/taught-skills.ts) · [停止时的线程锁](../../../../packages/adapters/src/stop-work.ts) · [停止输入](../../../../packages/db/src/cancel-runs.ts) · [Pi 历史](../../../../packages/adapters/src/agent-session/postgres-session-storage.ts) |
| 扩量前 · 候选人档案查询 | 一个候选人、两个岗位，每封原信分别归档附件、链接、联系方式。正式接口全都返回正确条数，但随原信数量逐封复核权限。在受控请求期间数据库驱动调用数随之增长，见下表。 | 按原信和岗位批量查回原件与读取权，再将结果映射回每条材料。保留同人多岗和权限变更的测试；先比较实际计划与驱动次数，再决定是否加索引。[逐封回查](../../../../packages/adapters/src/candidate-mail-materials.ts) · [岗位可见性](../../../../packages/adapters/src/candidate-mail-arrival.ts) |

另有一条文件生命周期边界。字节写入存储后、数据库插入提交前进程退出，重投可重新生成可见记录，前一次已写的对象可能失去数据库引用。模拟断连时观察到一个无引用对象。生产是否已有独立清理任务待核实。文件丢失和存储空间泄漏应分别验收。

## 可用于复验的故障记录

- 上传确认丢失时，PostgreSQL 保留原文件 ID。用同一个 clientNonce 重试可得到该 ID；通用上传随后取不到字节。对应的来信附件在同样的真实提交与模拟存储下能下载完整原字节。
- 删除已归档简历前下载成功。删除后观察到 `deleted=true, rowPresent=false, blobCount=0`；同一招聘者重新读取时得到 `status=available, items=1, currentResume=true`，下载得到 `IsolationError`。
- CRM 持续邮件页故障时，同步输入依次为 `fresh,T1,T2,fresh,T3,T4,fresh,T5,T6`（T 为不同续传标识）；外部读取顺序三次均为成员、岗位、联系人、关联、邮件。初始成员来源不可用时，另一次观察到组织数 0、跳过数 1、清除进度一次、写入完成时间一次。
- Exa 任务查询对每类 401、404、429 分别做三次。每类的供应方 GET 有 3 次，重试间隔均为 5,000 毫秒，岗位唤醒次数为 0。实验观察持续故障时的行为；一次偶发错误之后恢复属于另一场景。
- 教学故障的数据库日志包含互相等待的两个事务。单独的锁实验中，持有线程行 FOR UPDATE 时，会话计数写入在外键检查处得到 55P03；仅更换父行的锁模式后该写入完成。55P03 是控制实验设置的锁超时；全库回归记录的是 PostgreSQL 实际死锁。

## 读放大的实测

同一普通招聘者、隔离数据库、同一 API。客户端按同一候选人依次追加原信，每次用进程内探针计数这一请求期间的 PostgreSQL 驱动调用。耗时为单次样本，不代表线上分位数。

| 原信 | 实际返回材料 | 驱动调用 | 应用完成日志中的 db.statements | 本地 HTTP 耗时 |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 3 | 20 | 10 | 31 ms |
| 5 | 15 | 44 | 10 | 49 ms |
| 10 | 30 | 74 | 10 | 72 ms |
| 20 | 60 | 134 | 10 | 117 ms |

20 封时，对其中一封原信单独运行相同过滤条件的 EXPLAIN ANALYZE，使用索引 `recruiting_inbox_messages_receipts`，返回 1 行、过滤 39 行、执行约 0.06 ms。这个样本支持先减少多次往返。它不足以估计生产索引选择、锁等待或容量上限。完成日志与驱动计数的口径也应先对齐。

## 哪些能力已经有证据

| 产品环节 | 现有保证以及证据边界 |
| --- | --- |
| 收信与候选人归档 | 原信、岗位输入、材料回执、附件行及附件字节各有独立作用。中断续读、重复投递、同名附件、多岗归属和 CRM 重新绑定有 PostgreSQL 回归。上次模型回复前漏调归档工具，原信仍在，材料回执为零；模型在当前版本自主重走同一条链尚待验收。[候选人通信记录](launch-candidate-correspondence.md) |
| 找人、预算和进度 | PostgreSQL 回归覆盖外部创建结果未知后恢复、并发抢最后一份预算、请求版本归属及停搜与服务商返回竞态。搜索 GET 失败后的调度和通知另见上表。[搜索测试](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) |
| 审批、发信和预约 | 审批绑定、重复消费、预约占位和日历结果不确定后的核对有回归。数据库可保存审批、提交和核对结果；收件人真正收到邮件或邀请仍须服务商侧证据。[审批测试](../../../../packages/adapters/src/send-confirmation.postgres.test.ts) · [预约测试](../../../../packages/db/src/recruiting-scheduling.postgres.test.ts) |
| Kruit、岗位、历史与记忆 | 产品消息和待处理输入可同事务提交，有重新派发及防旧 worker 写入的租约。原生 Claude 会话按会话和子会话保存。岗位记忆、个人技能的作用域和修订有测试；已记录的受控重启旅程验证恢复相同的岗位文件。没有证据把上述 CRM、Files、Exa 故障归到 Claude SDK。[会话存储](../../../../packages/adapters/src/agent-session/claude-transcript.ts) · [恢复](../../../../packages/adapters/src/job-reconciler.ts) · [岗位记忆验收](launch-session-clear.md) |
| 账号与岗位权限 | 专门启用 RLS 的测试有 26 项通过。另一个只运行 231 项迁移的空白库在 public 的 107 张普通表中，2 张已启用 RLS；正式流程还需激活策略并让 API、worker 使用受限连接。这是两种不同部署状态。此处没有观察到生产越权或生产 RLS 状态。[受限角色验证](../../../../packages/db/src/actor-db.postgres.test.ts) · [激活入口](../../../../infra/modal/migrate.py) |
| 备份与恢复 | 仓库记录中，独立真实备份演练从 183 项迁移升级到 228 项。当前 231 项通过了空库迁移。同版本在真实备份上补齐 48 项、恢复文件存储后按候选人从产品中下载字节、以及可达到的恢复点和恢复时间，都不能由空库测试推出。[备份演练记录](launch-database-privileges.md) · [Modal 演练内容](../../../../infra/modal/backup_rehearsal.py) |

## 测试与上线边界

全仓发现 85 份 PostgreSQL 测试文件。API、worker 和各 packages 共 84 套，首轮 669 项通过、1 项失败、零跳过。独立 SDK 原型的岗位邮箱另跑 4/4。因此首轮合计 673/674。出现 500 的整套测试单独复跑 41/41，保留首次失败和 PostgreSQL 死锁记录。文件删除、上传回执丢失、CRM、搜索轮询以及查询量实验是额外探针，没有混入这 674 项。

此次未读取生产客户数据。生产实际数据库身份、池等待、死锁发生率、磁盘与备份恢复点、真实服务商投递，以及同版本招聘者/候选人自主模型全流程均未据此签收。生产运维核对需要同时确认目标是招聘应用的 rakazo 数据库、API 与 worker 所用身份，以及卷中文件能按数据库指针复原。

## 官方资料怎么用在这里

- PostgreSQL 的行锁与事务级 advisory lock 在事务结束后释放，跨表操作应尽量以相同顺序取得锁。死锁会中止参与事务之一。这里先复现停止输入和会话历史的锁顺序。[PostgreSQL 16 并发锁](https://www.postgresql.org/docs/16/explicit-locking.html)
- 任务队列会重试。任务键能协调同类调度，跨边界的动作仍需记录业务对象、重试状态和服务商原始标识。这里优先修 CRM 的续传与 Exa 原运行状态。[Graphile Worker 任务](https://worker.graphile.org/docs/tasks) · [任务键](https://worker.graphile.org/docs/job-key)
- 查询性能应以真实数据形状和执行计划验证。这里单条原信查询已命中索引，档案 API 的驱动调用次数随原信数增长。[Supabase 查询优化](https://supabase.com/docs/guides/database/query-optimization) · [PostgreSQL 16 执行计划](https://www.postgresql.org/docs/16/using-explain.html)
- 表级授权、行策略、执行数据库身份共同决定权限。数据库备份与文件正文也需各自验证；本项目文件使用 ArtifactStore/Modal 卷，恢复验收应打开真实字节。[PostgreSQL 行级安全](https://www.postgresql.org/docs/16/ddl-rowsecurity.html) · [Supabase 备份的文件边界](https://supabase.com/docs/guides/platform/backups)


## 修复后的模块验收

下表对应审计中的同一组故障。测试使用独立 PostgreSQL、普通招聘账号和受控外部服务。

| 模块 | 修复后的实际结果 |
| --- | --- |
| Files / 候选人档案 | 上传已提交但确认丢失时，新文件和新版本都能读回逐字节一致的内容。普通招聘者删除已归档 PDF 后，档案显示“已从文件中移除”，保留来源与 Signal 等其他材料。再次读取同一原信不会重建已删除的文件。Drive 链接和已删除的本地副本分别显示。旧上传行的字节缺失时，相同上传可恢复原 ID 和版本。迁移前已删除且没有原附件标识的文件仍无法追溯拦截重投。Files 验证 66/66，受限数据库身份验证 27/27。存储在数据库登记前中断所留下的历史无引用对象没有做生产清理。 |
| CRM | 每页数据和续传位置同事务保存。A 在第三条邮件失败时保留前两条，B 在同轮完成三条，A 恢复后从偏移 2 继续。组织来源不可读会留下待同步状态，成功读取零条会完成。在锁内选取断点后，同目标并发启动会接着原页，其他目标的手动任务与试运行保留原断点。30 项数据库测试、17 项调度和日志测试通过。 |
| Exa | 真实任务处理代码连续遇到限流、临时不可读、授权失效、未知任务；恢复时查询原服务商 ID，岗位收到状态变化，界面保留已核实进度。重复调度和恢复合计只创建一次搜索并结算一次。供应方响应由本地服务提供。40 项数据库测试、51 项单元和界面测试通过。 |
| Pi 教学停止 | 用实际教学停止入口所用的 stopRuns 与 Pi 存储并发，旧线程行锁阻塞历史计数更新，稳定捕获 55P03。改用允许外键校验、仍串行化线程更新的行锁后，历史成功写入，只有一条停止输入。Pi 存储 24 项和含教学的 41 项旅程通过。 |
| 档案读取 | 收件归属按来源、邮箱和通信人合并读取，线程归属、招聘者更正和原消息仍逐封判断。当前用户读取 1、5、10、20 封原信时分别得到 3、15、30、60 条正确材料，各 21 次数据库驱动调用，包含一次批量文件可用性查询。原版本在同类 20 封场景为 134 次。此数只适用于本次两岗同一通信人的夹具。对两封邮件按正序和倒序批量读取，两岗各自可见的材料均与逐封读取一致。 |

验收入口为[普通招聘者 Chromium 旅程](../../../../infra/acceptance/product-candidate-material-profile.mjs)、[双账号 CRM 测试](../../../../apps/api/src/recruiting-crm-sync.postgres.test.ts)、[Exa 恢复与预算](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts)和[Pi 停止与历史提交](../../../../packages/adapters/src/agent-session/postgres-session-storage.postgres.test.ts)。浏览器旅程可加 `--query-volume` 复测调用次数。独立 reviewer 核对了三份原 PDF 与五次实际下载的摘要、字节长度、对应岗位、联系方式，以及删除后的界面和再次查信的结果。

**版本与全仓回归。** 产品提交 `2159096f0` 的默认 Vitest 通过 10,365 项，跳过 20 项。另启真实 PostgreSQL，85 个测试文件合计 690 项通过，覆盖受限身份以及 SDK 原型的岗位邮箱。权限组限定本机端口 55434，在该端口独立重跑通过 6 项。首轮岗位 PDF 渲染曾失败，重跑实际 Chrome 生成、预览和发送所选字节通过，首次失败原因未定位。六个受影响包的类型检查、67 项发布程序测试和开发规范检查通过。普通招聘者浏览器证据摘要 SHA-256 为 `243de772e243d561fe3d1e2af3125c5b1d5eac52379d073782fcb7ce715d35d5`。

**发布边界。** 本轮合成服务控制了邮件、Exa 和 CRM 响应，浏览器旅程明确给出了归档工具参数。同版仍须由独立招聘者和候选人 agent 自主完成找人、内部邮件往来、材料归档、审批、客户提交和约面，并核对实际服务回执。真实备份恢复目前只验证旧版本的 45 项迁移，本版需验 49 项及恢复卷上的原件下载。详见[备份与权限记录](launch-database-privileges.md)和[共享测试账号的 CRM、日历条件](launch-global-fixture.md)。

## Kruit 主聊的故障归属

下表按一轮请求中最先出现偏差的位置记录。岗位聊天可以直接使用，能帮助定位主聊增加的步骤。受控模型证明接口是否可用，自主模型记录说明招聘者在该次运行得到什么。两类证据分别注明。

| 招聘者请求 | 核对的原件和最早偏差 | 归属及验收 |
| --- | --- | --- |
| 请岗位重新汇报名单 | 自主模型 de842a659 首次直接读名单，未调用岗位。再次请求后取得回传。旧桥接还只附本轮新产出的结构化结果，跨轮原件引用会缺失。084b552a9 首次请求即得到原岗位回传，原报告重开也有相同的 6 位有证据和 4 位缺证据。 | 首次路径选择属于 Kruit；原件跨轮保留属于产品接口。区分查已有原件与请岗位重新核实。按原消息及岗位版本读结果。此项在修后该次运行通过。 |
| 分别审阅一批人的首邀 | 自主模型 00d7f3fc0 的原生专员返回（序号 37）已有 10 个地址、具名问候和完整正文；送达 Kruit 的记录仍完整。序号 43 主聊给出一份带占位符的正文和十个地址。除问候外各封措辞相同。稍后的连接卡能逐封预览。 | Kruit 的呈现行为。按招聘者要求的粒度展示已有成品，复用已可见的原件。指令改动须用自主模型验证；源码一致性测试不能证明呈现效果。 |
| 连接个人邮箱后打开真正的发送审批 | 同一运行中连接成功，招聘者重复要求审批，主聊搜索工具仍无相应操作。连接器发现阶段及会话工具装配阶段都过滤了该账号范围的 Gmail 审批操作。此轮发送审批为零，邮件为零。 | 产品工具权限工程。让两处使用同一项受支持的个人邮箱操作，保留逐人预览及人审。用招聘者账号在正式连接器发现、SDK 工具和浏览器三处验证。 |
| 岗位汇报本次找人花了多少钱 | 084b552a9 的 Results 为已结算 $0、预留 $0.025。岗位聊天先后报告约 $0.18、$0.20、$0.21，与原生 SDK 三次模型运行用量四舍五入相符。 | 岗位 agent 对费用的归因以及搜索工具回执的上下文。岗位与主聊用同一本次请求账本，核对预留和结算两个时刻。 |
| 收到子任务结果后向招聘者报告 | 早期受控模型记录中，三个专员均返回，产品把岗位运行提早结束，公开聊天只有“已派出”；另一次产品权限回调拒绝向同一专员补发信息。 | 产品的 SDK 接入。修后受控旅程核对了原生空闲事件、子调用身份、最终汇总及另一岗位零串信。 |
| 询问候选人原话与是否已发 | 历史自主岗位里只显示了草稿卡。较新受控复验从原信读回原话，审核后对准原线程发出一封。 | 原失败发生在岗位内。需由自主招聘者再从主聊、直接在岗分别查原信、已审版本和投递状态。 |

本次材料没有给出 Kruit 在所有真实请求中的失败占比。双岗交错、人审中途改口、重连或换设备后继续，以及个人邮箱批量发送到候选人回复的同版自主整链，仍应逐项核对。每次失败至少保留招聘者原请求、当时可发现并可执行的工具、原生调用及返回、公开聊天或卡片、业务回执。直接在岗位重复同一意图可区分岗位自身失败与主聊交接增加的失败。

依据见[岗位专员原生调用与通知](launch-native-role-specialists.md)、[真实岗位从开岗到约面](launch-f7-rc12-whole-live.md)和[各轮浏览器结果](../../recruiting-kanban.md)。

### 主聊全部职责怎样验

| 职责 | 已知证据 | 同版自主验收还要看到什么 |
| --- | --- | --- |
| 选岗、建岗、恢复 | 主聊和岗位负责人使用相同的 Main 身份标识，但运行时按会话分别加载指令和工具。受控浏览器验过只建一个岗、拒绝建岗后记录不变、同名岗位隔离及恢复原岗。 | 自主招聘者同时谈两个同名岗位并补附件。仅目标岗收到原话和原附件；存在实质歧义时先问清。 |
| 分派、补充和取消 | 历史自主测试中，主聊将新的城市条件和两位人选交给岗位，岗位保存了第 3 版。另一轮停止成功后曾晚到一条旧的运行中通知。 | 在两个进行中的任务间改一项、停一项，核对两份最终回执及聊天，不重复外部动作。 |
| 检索、记忆和技能 | 主聊允许账户偏好和历史检索，业务技能和用户技能在岗位加载。岗位内的技能范围与另一用户隔离已有 SDK 和 Chromium 验证。 | 自主招聘者更正和撤回偏好，旧会话与新岗位读取当前授权版本；在陌生请求中实际选对技能。 |
| 进度、原件和卡片 | 原生回传、账号开支、搜索请求、名单、邮箱及审批卡分别有来源。直接在主聊检索与委派岗位核实都是获准的动作，模型会做选择。 | 把“给我已存结果”和“请岗位重新核对”成对提问。前者打开原件，后者取得新的岗位回传。以原消息、当前卡和收件人逐一比对。 |
| 对外动作及交接回来 | 已有岗位首邀一次批准、一次合成收件的自主记录。十人独立邮件的主聊入口另有上述权限故障。 | 同版依次核对首次审稿、连接、实际发送审批、逐人收件、候选人独立回信及招聘者在主聊查回原话。换设备后仍应打开相同的原件。 |

主聊规则同时允许直接查询和转交岗位，两种动作都能产生看似合理的回答。原生交接的停止检查能发现已经选了岗位却尚未送出的请求；若一开始直接查库，它没有待交接对象可查。另一个真实选择是把专员成果压缩为进展摘要，虽然招聘者要的是逐项审核。两处都应按招聘者最终能否得到所要的动作或原件验收。暂无依据把所有遇到过的卡顿计为 Kruit 的失败率。
