# 招聘数据库可靠性审计

2026-12-01，产品提交 `8aa90dcfb`。使用合成账号、本机 PostgreSQL 16.15、正式 API、独立 worker 测试和受控服务商。下文把观察到的产品故障、受控故障注入、代码推断和生产待核实项分别标明。

## 招聘者实际会遇到什么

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
