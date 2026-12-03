# 招聘 API 受限数据库账号验收

12 月 1 日 07:12 UTC，使用只读加密备份在断网临时实例重建了独立 PostgreSQL。备份已有 183 项迁移，版本 `b8d17d436` 补齐 45 项至 228 项。11 张表的备份与恢复行数一致，迁移后另核对了选定业务表、各账户额度与累计用量、队列结构，以及两位招聘者各自能看到的岗位。演练耗时 217 秒。私有原始回执 SHA-256 为 `6c015f1c75b5a422dcec52c64c1ca7c49f8d1f9f0e9897a6a06ccc4062b10e10`。

上轮候选版本有 231 项迁移。同一备份须补齐 48 项，新增三项分别保存入站邮件材料、绑定寻访请求的人数归属和限定个人技能的岗位范围。本机合成数据库已验证旧有受限账号升级后只能读回本人技能历史。该版本的 48 项在真实备份上未完成验收。数据库输入包的 SHA-256 为 `7c14530318b7e2a6ccf4bcdb484bb9439257e3c0be49d68c5a0cbde0fbac8291`。

上一轮版本新增入站文件回执，共 232 项迁移。从同一备份升级要执行 49 项。独立合成库已验证回填、受限身份（27/27）、删除后重投及迁移回退。本轮尚缺真实备份的同版恢复，并须从恢复后的文件存储实际下载核对原件。

本轮只申请将数据库架构、迁移和验证配置送入 WeKruit 私有 Modal `main`，在单个断网容器内临时解密原加密备份，输出汇总计数与指纹。自动审批要求对这个目的地及真实数据解密范围取得明确授权，在创建进程前拒绝了调用。实际上传、容器和费用均为零，预留的 $0.10 已释放。生产库及生产配置未执行变更。

12 月 3 日 08:10 UTC，冻结版本 `6306dadc8` 在私有 Modal 的断网 PostgreSQL 副本恢复了已核对指纹的真实备份。迁移从 183 项增至 235 项，52 项新增记录的 SQL 校验和逐项匹配，Prisma 状态为最新。恢复时核对 11 张表，迁移后核对业务行数、每个账号的额度和累计使用量。两名内部招聘者使用受限连接分别只能读到本人岗位。耗时 367 秒，私有汇总回执 SHA-256 为 `6e7373235837793e05b4e2c2937f6e7c15ffe1c177c71e48ab7740555039906e`。附件二进制校验仍待完成。

### 生产连接与发布次序

12 月 3 日 07:52 UTC 的只读元数据检查确认生产命名 Secret 存在且缺少 `ACTOR_DATABASE_URL`。恢复副本中的两账号隔离结果已经通过。生产受限登录、运行时连接端口和同样的两账号检查仍需在生产端取证。

1. 核对同一个 Supabase 项目和数据库。API、worker 业务查询与受限登录使用事务池 6543，Realtime、队列监听和 Prisma 迁移的会话锁使用会话池 5432。只记录端口和比对结果。
2. 从私有环境用待配置的登录实连，查询实际会话身份为 `rakazo_actor`，确认无超级用户、绕过 RLS、创建角色或表所有者成员资格。角色名称和密码有效性须用受限连接自身验证。
3. 产品验收通过后，发布进程先检查生产迁移账本中的失败记录，再通过会话池执行 `prisma migrate deploy`。按生产实际账本计算待执行项数。随后调用仓库的 `prisma/rls/activate.ts` 安装策略和授权，并通过 `createActorDb` 检查所有受保护表。
4. 通过受限事务连接为两名内部招聘者分别设置事务内账号和空间，按同一对岗位查询，逐次核对恰好返回自己的岗位。再启动新 API 和 worker，核对两个服务均可从受限连接完成业务查询。所有凭据留在私有配置，检查结果只输出布尔值与计数。

2026-11-30，API 和独立 Graphile worker 共用同一个无超级用户、无 RLS 绕过权、无表所有权的登录角色。每轮使用新建的本地 PostgreSQL 数据库、完整 Prisma 迁移及仓库的 RLS rollout。登录使用真实密码流程，招聘会话使用真实 Anthropic SDK 和 CLI；模型在本地响应协议请求，邮件进入内部合成邮箱。模型和外部邮件费用均为零。

## 验证过的授权范围

| 对象 | 已验证的授权 | 使用入口 |
| --- | --- | --- |
| public schema | USAGE | ORM 访问应用表 |
| 本分支 `actorRlsTables` 的 86 张表 | SELECT、INSERT、UPDATE、DELETE，逐表由现有 RLS 策略约束 | 岗位、联系人、邮件、事件、会话、工具调用、计费记录 |
| `spaces`、`space_members`、`member` | SELECT | 已有会员资格策略及工作区导航。本次按交接给定的三表权限测试 |
| `organization` | 仅 SELECT `id` | 招聘入门时校验所属组织是否只有本人 |
| `deployment_settings` | 仅 SELECT `id`、`defaultModelProvider`、`defaultModelId`、`computerHost` | 用户资料、默认模型与工作区电脑 |
| 同上 | 仅 SELECT `ownerUserId` | 为执行该会话的 SDK 选择已授权的工具范围 |
| 同上 | 仅 SELECT `usageCreditsPerUsd`、`usageGrossMargin` | 模型调用写入账本时，`usage_records_snapshot_price` 触发器读取报价参数 |
| 同上 | 仅 SELECT `senderSelfSetup`、`sendingMailboxLimit` | 无已分配发件邮箱的新账号从发送工具读回邮箱路线和数量上限 |
| 仓库已安装的数据库函数 | 保留迁移授予的既有执行权限 | 会员资格校验、当前账号开支、写入收据 |

Postgres 实际返回 `has_any_column_privilege(..., 'SELECT') = false` 的表有 `user`、`account`、`session`、`verification`。受限角色也没有部署凭据密文列的 SELECT。角色默认权限未包含全表写入、序列或 schema 创建权限。

## 普通账号和部署管理员

| 身份 | 从普通产品入口观察到的结果 |
| --- | --- |
| 普通招聘者 | 登录后 20 次 RPC 全部成功。覆盖 bootstrap、本人资料读写、招聘入门、Home 的完整事件流、Contacts 列表与筛选、Sequence、Inbox 与侧栏、Interview、创建真实岗位及上传 JD、岗位聊天、读取 SDK 卡片和确认编辑后的邮件。真实岗位 ID 为 `1c3c44c6-5c0d-44b8-a2f3-bb5ba705a9f6`。 |
| 普通招聘者的邮件审批 | 在原生工具调用 `toolu_03b4a6b8-dea4-4fba-b91c-34e90c65755a` 的卡上修改正文并批准。内部候选邮箱 `riley@localmail.example.test` 收到准确正文 “Hi Riley, please share a preferred number for this role. Morgan Reed”。产品 effect 为 `cmx3hk4kj0002d2qi1ou1763f`，独立供应商回执为 `9728643e-e2d8-4a2b-8418-2fb34072d228`。 |
| 第二位尚无外联邮箱的招聘者 | 在本人的受限数据库身份下，产品的账户路由及原生 `ensure_sender/read` 都返回 `own_gmail`，邮箱上限为 2，未访问任何外部服务。 |
| 部署管理员 | 独立登录后 12 次 RPC 全部成功，涵盖工作区、五个招聘视图和 owner-only 设置的读、改、再读。将本地邮箱上限从 2 改为 3 后读回成功。系统表放入合成测试标记，管理员看到凭据已配置，响应中没有出现标记的内容。普通账号访问同一管理接口收到 HTTP 403。 |

另一轮通过普通岗位聊天键入编辑指令。原卡 `cmx3hnoko00028iqiv8phncy6` 被新草稿 `cmx3hnp04000d8iqixwfhdy13` 替换；审批前合成邮箱没有出站邮件。在新卡上再编辑正文并确认后，唯一供应商回执为 `4c19205a-5844-4ce7-b9bd-723018fdc37e`，收件人仍为同一候选人。此轮普通账号 21 次 RPC、管理员 12 次 RPC 均成功。

旧版在相同最小权限下，bootstrap 尝试取整行部署设置和用户资料而失败。岗位 Interview 在复核会员资格时也读取了认证表。修后，签名和个人资料由已认证的身份读取，业务内复核只核对工作区、会员和组织；邮箱归属使用账号受 RLS 保护的分配记录；收费检查通过 worker 的账户计费服务取得当前账号的金额及限额。部署管理员操作在站长授权检查后进入现有管理服务。[API](../../../../apps/api/src/router.ts) · [会员资格](../../../../packages/db/src/scope.ts) · [会话](../../../../packages/adapters/src/agent-session/session-driver.ts)

代码回归覆盖 14 个文件的 633 个测试，API、DB 和 adapters 三个包的 TypeScript 检查均通过。
