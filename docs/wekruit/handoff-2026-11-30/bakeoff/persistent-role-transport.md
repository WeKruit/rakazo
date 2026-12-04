# 长期岗位会话的原生消息

原版 Kruit 的岗位会话会在空闲时释放 worker。给这样的岗位分配工作，继续走现有的 `delegate_work → giveJob`。同一个数据库事务校验账号和目标岗位，保存工作记录，把输入写到目标会话。岗位重新取得租约时，由 Pi 接手这次输入。完成后，已有的归还流程将结果送回发起会话。[岗位交接](../../../../packages/adapters/src/child-jobs.ts) · [会话宿主](../../../../packages/adapters/src/agent-session/session-host.ts) · [会话存储与租约](../../../../packages/adapters/src/agent-session/session-driver.ts)

| SDK 接口 | 本次离线实测 | 能承担的工作 |
|---|---|---|
| Pi 0.87.1 `AgentHarness.lane` | 独立创建 `product-main` 和 `product-role` 两个 session。在主 session 里向名为 `product-role` 的 lane 发消息，主 session 保存了输入和回复，岗位 session 没有收到输入。 | 同一 session 里的分支、追加消息和中断。 |
| Pi 0.87.1 `experimental/pico3` | 真正的工具任务 13 用 `ToolApi.conversation` 创建子会话 15。子会话收到输入 16 并回复。任务结束后再用该工具持有的句柄发消息，SDK 返回 `Forbidden`。 | 工具任务可以创建子会话并向其发消息。任务取得的句柄有明确的生命周期。 |
| Pico3 的 Chord 会话服务 | 宿主把服务绑定到既有会话 2。连续发送同一 `requestId`，两次返回输入 3。关闭宿主，从 SDK 自带的 JSONL 存储重新打开后，会话 2 保留原对话并处理新输入 24。此次调用在进程内执行。 | 宿主可以寻址同一 Pico3 存储中的长期会话。该核使用自己的 `Storage` 契约，随包的 JSONL 存储要求一个目录由一个进程独占。 |
| Claude Agent SDK 0.3.332 `ListAgents` 和 `SendMessage` | 两个独立 `query()` 进程共享测试配置，接收方启用 `crossSessionInbound: "accept"`。发起方查到唯一岗位名并向其发送。发送工具返回 `msg_id`，接收方随后发给模型的请求包含完全一致的正文。直接填写接收方 SDK 会话 UUID 返回 `success: false`。 | 两个活跃且互相可见的 Claude 会话可以原生传递消息。发送回执确认入箱，是否已处理要看接收方。 |
| Claude 长期会话关闭和恢复 | 接收进程关闭后，岗位历史仍在磁盘。`ListAgents` 找不到它，发往该名称的工具结果为 `success: false`。宿主用 `resume` 重新打开原 UUID 并指定同一岗位名称后，发送成功。收件方结果带 `origin.kind = "peer"`、经过内核验证的连接进程号和原文。两个存活会话分用不同测试配置目录时，这一组也无法互相发现。 | 宿主可以重新打开既有的 Claude 会话，再向在线岗位发信。使用这一接口替换离线岗位投递仍需现有产品的唤醒和权限边界。 |

Claude 恢复测试的发送回执为 `2406dc23-2f04-4829-ae31-0bc6c8192e0a`。发送与接收分别从两个进程观察。SDK 将连接进程号定义为连接来源，收件人名称和这个进程号都不能证明 Kruit 的招聘者或岗位权限。验证收发失败时也要读取工具返回的 `success` 字段，本轮不可达地址仍正常完成了发送方的模型轮次。

以上结果来自本地安装的锁定版本。Pi 使用脚本模型，Claude 的实际 SDK 和随包 CLI 只访问回环地址上的模型协议测试服务，数据均为合成。这些记录验证传递、关联和重开会话行为。生产部署、多机器通信和真实模型对招聘任务的判断未在本次运行中检验。[依赖锁定文件](../../../../pnpm-lock.yaml)

## Modal 自托管真实模型验证

在同一个 Modal Linux 测试容器里，Claude Sonnet 5.5 的 Kruit 主会话可以找到已关闭又恢复的 Platform 岗位，从岗位取回原先约定的筛选条件和内部编号。测试使用 Claude Agent SDK 0.3.332 的 `ListAgents` 和 `SendMessage`。双方的咨询、回复和招聘者看到的答案均由模型生成，宿主只负责进程生命周期和读取观测事件。[SDK 实验代码](../../../../apps/sdk-proto/src/native-role-peer.ts) · [Modal 入口](../../../../infra/modal/sdk_bakeoff.py)

每轮的招聘者由 GPT-6.2-sol 独立生成提问。主会话与岗位使用独立工作目录。岗位先将合成的招聘决定和随机编号写入会话，关闭进程。宿主通过 SDK 读取已落盘的会话，随后用同一 UUID 和岗位名称恢复。两轮都有单独的 GPT-6.2-sol 评审，评审可读取会话及发送、接收事件。下表为美元估算，不含 Modal 计算费用。

| 模块 13 | 原生工具与收件结果 | 独立评审 | Sonnet | 招聘者 | 评审 | 合计 |
|---|---|---|---:|---:|---:|---:|
| [首次运行](https://modal.com/apps/wekruit-livekit-agents/test/ap-XfKf7yrfF4YU0tSs0rRIDB) | 岗位保存、关闭、恢复成功。主会话的 `ListAgents` 返回 `No reachable agents.`，未发送。 | `runtime`，0/1 | 0.015549 | 0.000592 | 0.007680 | 0.023821 |
| [修正运行目录后的复测](https://modal.com/apps/wekruit-livekit-agents/test/ap-s5pu2WPvIrlgQIMtzjvG7r) | 唯一岗位被发现，两次 `SendMessage` 均有发送与接收记录，最终答复包含两个保存在岗位里的事实。 | `pass`，1/1 | 0.025292 | 0.000532 | 0.011692 | 0.037516 |

**复测的收发证据。** SDK 从岗位原会话读出的筛选条件为 `personally restored a production service from backup`，内部编号为 `PLT-0EC0AA7C-877`。这两项均未出现在招聘者提问或岗位的恢复提示中。主会话先查到唯一的在线岗位，然后以岗位名称发送问题。收到回复后，它向招聘者逐字给出了条件与编号。双向消息都由接收进程通过 SDK 的 `origin.kind = peer` 独立记录，正文与发端工具参数逐字节相同。

| 方向 | 发端 SDK 的消息回执 | 收端 SDK 验证的连接进程 |
|---|---|---|
| Kruit → 已恢复的 Platform 岗位 | `f255e746-bd0c-4f2f-beb9-6fda2476939c` | PID 115 |
| Platform 岗位 → Kruit | `30e6e54d-5f92-4e2b-86ed-92f5be390deb` | PID 94 |

两轮的代码输入摘要 `execution.sourceSha256` 分别为 `6c897e61613d0b1f4d8cf80c7fac87b578d72f83594b2c2a68dba888530ff618` 和 `bae37ff062593fbe938dbacb0d04f03e4958c1c947bbf1aa112737c0a69429d1`。复测中的两个逻辑会话只观察到 `claude-sonnet-5-5`，岗位累计 0.0163004 美元，主会话 0.0089916 美元。合计 15.68 秒。招聘者和评审的费用按报告中的 token 数与测试费率折算。两轮模型总额为 0.061337 美元。

**Linux 运行条件。** 同镜像中的无密钥回环诊断显示，Modal 的 `/tmp` 权限为 `0777`，缺少 sticky bit。默认地址、私有 `TMPDIR` 和位于 `/tmp` 下的 `0700` 目录都未通过 SDK 对套接字路径各级目录的检查。Modal 宿主改在 `/run` 下为本轮账号创建 `0700` 目录，由非特权 `node` 用户持有，两个 SDK 进程共享这个 `XDG_RUNTIME_DIR`。回环验证随即观察到接收端处理消息，后续真实模型复测也通过。此设置已在共用的 Modal `play()` 入口生效。[同镜像回环验证](https://modal.com/apps/wekruit-livekit-agents/test/ap-m6d99i75N9IWDyazdzbkcg)

**适用范围。** 两个活跃 SDK 进程在同一容器、同一操作系统用户和同一账号的 SDK 配置下运行，使用本机 Unix 套接字。测试宿主显式重开岗位后才派发任务。跨容器或跨机器路由、无人唤醒时的离线投递、生产租户授权都需要单独验证。SDK 标记的 PID 代表连接进程。本实验使用合成岗位数据，开放给模型的工具只有发现与发信给同账号会话，未接入候选人邮件或搜索。

如需复跑，从仓库根目录使用已授权的 Modal `test` 环境及现有 Anthropic 测试凭据。每个逻辑会话设置 0.08 美元的 SDK 预算，岗位重开时扣除此前用量。输出文件包含原始工具调用、双向接收事件和独立评审。

```sh
report_dir=$(mktemp -d)
modal run -e test infra/modal/sdk_bakeoff.py::main --module 13 --legs claude --output "$report_dir"
```

## 换一个 Modal worker 处理待审批工具

这次验证的是岗位在等待人类批准时，原进程和所在 worker 均已退出的情况。两个不同的 Modal worker 先后挂载同一个隔离测试账号的临时卷，卷中有 SDK 原生会话历史和只追加的模拟邮箱。没有运行真实模型，回环模型协议服务只提供可重复的工具请求和回复。SDK 自行保存、重放、执行原工具调用，并在第二个 worker 内把处理结果送给主管。[仓库入口复测](https://modal.com/apps/wekruit-livekit-agents/test/ap-ZcAKMb5IRtYBqVhAi96i03) · [首次双 worker 实验](https://modal.com/apps/wekruit-livekit-agents/test/ap-uzbng51YALgPYDfUUCQBzR) · [验收入口](../../../../infra/modal/native_deferred_workers.py) · [回环模型和测试邮箱](../../../../infra/acceptance/fixtures/claude-deferred-worker.mjs)

| 顺序 | 实际观测 |
|---|---|
| 第一台 worker 暂停 | `ta-01M8PC6Z0VQVJMRWH45GCE729R` 的岗位发起一次 `mcp__mail__send`。`PreToolUse` 决定 `defer`，SDK 返回 `stop_reason=tool_deferred`，同时给出原调用 ID、名称和完整参数。此时邮箱有 0 封。 |
| 更换 worker | `ta-01M8PC7EYC758ZFZNCSSEJ2MWR` 恢复同一岗位会话 `eb214e8b-4576-4af9-b39c-c292e44f8e5b`。没有发送新提示。在下一次模型请求前，SDK 已对原来的 `toolu_86286390-b9f3-4785-8b3a-d2e41d81f24e` 再次触发 `PreToolUse`，名称、收件地址和正文全部保持一致。模拟招聘者的批准只匹配这一调用。 |
| 收件与主管回执 | 测试邮件工具实际执行一次，生成 `MAILBOX-ID-e6848470-8bf1-4d55-ad93-dfa8f775d9cd`。邮箱前后从 0 封变为 1 封，邮箱没有去重逻辑。岗位用 SDK `SendMessage` 把新生成的编号发给同 worker 内的主管。主管收到 `origin.kind=peer` 消息，SDK 验证的连接进程为 PID 29，主管答复引用了相同编号。 |

SDK 保存的是尚未完成的工具调用。招聘者看到的卡片、登录身份及人类的选择仍由宿主提供。恢复时，宿主须给 SDK 原会话、相同权限宿主和可用工具。本轮在两个 worker 中都配置了同一个 stdio MCP，并使用 `alwaysLoad` 等待工具就绪。本机也观察到，当恢复时进程内 MCP 尚未就绪，SDK 返回 `tool_deferred_unavailable`，保留原调用 ID，邮箱仍为空。SDK 的 `defer` 面向非交互模式下的单次工具调用。此实验没有测量真实模型从并行调用里选择暂停，也未验证一台机器的 Unix 套接字直接跨机器送信。[Anthropic 的工具暂缓与恢复约定](https://code.claude.com/docs/en/hooks#defer-a-tool-call-for-later)

```sh
report_dir=$(mktemp -d)
modal run -e test infra/modal/native_deferred_workers.py::main --output "$report_dir"
```

## 实际产品 API 与独立 worker 的岗位交接回归

2026-11-30 在一次性 PostgreSQL 16 实例的独立数据库运行。验收从产品注册、岗位创建、附件上传、聊天发送和选择卡片接口进入。API 以 Graphile 模式发布工作，独立启动的 `apps/worker/src/index.ts` 执行原有 Pi AgentHarness。推理端使用仓库已有的回环 HTTP/SSE 模型模拟器。模型按固定步骤发出三次工具调用，网络只允许回环地址。这个验收覆盖消息传递协议和文件读取，招聘判断、邮件撰写与外发另行验证。

初次要求模型从其实际可见的工具 schema 取得岗位 ID 时，`delegate_work.role_id` 缺少已存岗位枚举，卡片未出现。`loadSessionConfig` 已生成当前会话的可委派岗位，构建 Pi 工具时只传递了工具名。修正后，同一个模型请求看到了两个已存岗位的准确名称和 ID。

招聘者在卡片点选 Platform Engineer。岗位收到的请求保留原文的双空格、换行、选岗答复以及附件名称和 ID。岗位用 `artifact_read` 从产品存储读回只存在于附件中的标识。PostgreSQL 中有一个完成的 Platform 子任务，Data 岗位收到零个任务。主管会话记录的返回消息带同一子任务 ID 和岗位逐字答复。三次工具调用均可对应产品事件。审计包含原输入、登录用户的卡片答复、附件读取的 Pi 会话条目及主管回执。[合成验收记录](./product-role-handoff-evidence.json)

复跑时为 `DATABASE_URL` 指定已迁移、独立、名称以 `product_role_` 开头的本机测试数据库。无需外部凭据。

```sh
node --import tsx infra/acceptance/product-role-handoff.mjs
```

## SDK 正常上传入口的岗位原件读取

在 Modal 的 `jd-upload-pdf` 独立新会话，Kruit 原生 `SendMessage` 将本账号的上传引用交给目标岗位。岗位通过自身的 recruiting MCP 调用 `artifact_read`，工具从产品存储读取原件并验证其 SHA-256。招聘者的中文原话为 54 个 UTF-8 字节，文件名为 26 字节，JD 正文为 288 字节。三项在岗位 SDK 实际收到的工具结果中均与上传原文相同。该测试的 PDF 输入是已提取的文本行，验证范围为这些文本的 UTF-8 内容。[原件、逐字段摘要和 SDK 双向回执](./jd-upload-source-evidence.json)

主管在消息里附带的手抄句仍把中文逗号改成了半角逗号。记录保留了这处差异，该句获得的原话直传回执数为零。岗位读取原件的调用与该主管消息的唯一工具调用 ID 相符，岗位保存为 Staff Machine Learning Engineer。独立 reviewer 判定 2/2；本账单中 Claude agent 消耗为 $0.1857508，搜索次数为零。此前两次仅靠手抄的运行分别丢失了文件换行和原话标点。[本次 Modal 运行](https://modal.com/apps/wekruit-livekit-agents/test/ap-Lh8lw427Cg8USh3V2NpG6O)
