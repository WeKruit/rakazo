# Pi-only harness plan (2026-11-29)

审计附录在 [`2026-11-29-pi-only-harness/`](2026-11-29-pi-only-harness/)。代码引用除注明外都是 rakazo origin/stage **65b89e8**（#1948 合并后，11-29）上的 file:line。4e4d8df 到 65b89e8 之间只改了 `executor.ts`、`mcp-connector.ts`、`own-mailbox-sends.ts`、`recruiting-defaults.ts`（一行）、`gmail-message.ts`、`gmail-reply-approval.ts`、`send-outcome.ts` 和旅程文件：指向这些文件的引用都在 65b89e8 上重读过；指向其余文件的引用这两次提交之间没变，第二轮评审读过。引用别的提交的会写明。

规则（维护者 11-29 定的，不再讨论）：我们只写招聘的业务逻辑（岗位、候选人、搜索、外发、邮件往来、约面）——以 skill、工具、指令和它们的数据存在——加四条护栏：发送确认、花费上限、数据隔离、不提供应商名。循环、会话、交接、卡片和提问、记忆机制、重试、队列、上下文拼装都按 Pi 和参考 harness 做；Pi 没有接口的，是我们“照抄 X”的代码，归一个包、有行数上限（第 5c 节）。附录按 rakazo stage 853a66a 读（17、18 号按 a148478，20、21 号按 089d835 / 4a11be3），证据在项目文件夹 `kruit/harness-audit-20261128/behaviour-20261129/repo-doc/appendix/` 的 0–22 号文件和 `second-read/`。

## 0 现在的缺口

每一行：现在怎样、维护者会看到什么、按业界做法应该怎样、哪一步补。行号除注明外按 65b89e8。

| 缺口 | 现在 | 维护者会看到 | 应该（参考做法） | 哪一步补（第 5 节） |
| --- | --- | --- | --- | --- |
| 模型调用 | 生产路径上模型流没有超时；第一次限流就切备用模型并一直用到会话结束 | 卡住的回答最长 120 分钟没动静；回答风格中途变 | Pi 只有总超时 `timeoutMs` 和 abort signal；首包/空闲超时在我们的模型包装里做；重试遵守 retry-after；备用只用一轮 | W1d（本地已写好，未合）、第 3 步 |
| 工具出错 | 约 250 处失败结果给模型时标成成功 | Kruit 说已经做了，其实没做 | Pi after\_tool 一处标 isError | W1a（#1945 已合进 stage） |
| 发信结果 | Gmail/Instantly 超时或被停时，可能已发出却报"没发" | 可能给候选人发两封同样的信 | 结果不确定就记"结果未知"，读回后才能重发 | W1b（#1946 已合进 stage，8649266） |
| 约面试 | 已给过的时区、合约还是分约又问一遍；结束在“连接邮箱”卡上；约错人（Noah 当成 Priya）改不回来 | 约面试要说好几遍，还会约错人 | 按接口修 | 旅程已在 stage（`schedule-interview`、`role-books-interview`、`book-interview-one-confirm`），修在 R4 |
| 回信汇报 | 招聘方在等时回信没报；批准的回复没发出（Mia）；状态报错（Leo） | 候选人回了信不知道，或被告知错的状态 | 按接口修 | 旅程 `candidate-conversation`、`away-then-catch-up`；修在 R1 ⑨（批准的回复就是那次调用的结果）、R6a |
| 一次性邮件 | 岗位开好后说“在搜索”，邮件没写 | 要一封邮件，结果去搜人了 | 按接口修 | 旅程 `one-off-email`，修在 R7 |
| 工具参数形状 | recruiting\_role criteria、recruiting\_scheduling open\_questions、reply\_to\_email body/reply\_to\_uuid、recruiting\_candidates operation 反复校验失败 | 模型反复重试同一个错调用 | 按接口修 | 第 5b 步（三个招聘工具）、第 5c 步（reply\_to\_email），各有离线 eval 和 staging 前后对比 |
| 额度问题 | 问额度没有数字 | 问不到花了多少 | 用人话给出上限和还剩多少 | R5 |
| 批准后重放 | 已结束运行上批准的发送搬到下一次运行开头执行（`executor.ts:2351-2365`、`:9189-9425`），那一轮的模型看不到结果 | 发没发出去，Kruit 说不清 | 批准就是发送工具这次调用的结果（第 5b 节“对外发送”） | R1 ⑨（含切换） |
| 花费计数 | 模型不在 Pi 的价格表里时按 0 元计；花费上限和记账是两个数 | 花费上限可能被绕过 | 未知模型拒绝或按最高价计，记录在案；上限和记账读同一个数 | 第 3 步 |
| 用量漏记 | 用量到达时没有正在跑的运行就只打日志不记账（`run-projection.ts:987-1000`）；staging 31 分钟 92 次（附录 19） | 花费上限少算，可能超支 | 用量按它所属的运行记，从不丢 | W1f |
| 首封邮件重复 | 检查“别的活动是否已在给这个人发”时，Instantly 读取失败就跳过检查（`campaign-send-record.ts:79-81`） | 同一个人可能收到两封首封邮件，且没有记录 | 读不到就拒绝发送并照实说（发送接口的规则） | R4 |
| 已发过邮件的检查 | 只看最近 500 条发送记录（`own-mailbox-sends.ts:76` 的 `take: 500`） | 较早发过的人会被再发一次 | 按收件人查发送记录，不设条数 | 第 14a 步 |
| 分数换算 | 每页猜分数刻度（`core/match-score.ts:33-45`） | 0-100 分里得 5-10 分的人显示成 50-100 | 只显示搜索给的原分（P2） | 第 14d 步 |
| 回信地址大小写 | 找原信时收件人地址比较区分大小写（`mail-reply.ts:302`、`:321`；second-read ad4 按旧提交写作 :261） | 候选人用大写地址回信，回复写不出来 | 地址统一小写比较 | 第 14a 步 |
| 候选人语言 | `core/recruiting-candidates.ts:27` 要求摘要写简体中文，但这段常量在 stage 上没有非测试调用者（`:17`、`:37` 只在本文件里用） | 没有招聘方能看到的影响（死代码） | 删 | 第 1 步；英文招聘方看到的语言由 R5 的回归旅程 `first-words-en` 检查 |
| 打开 LinkedIn 页面 | 通用网页读取遇到 LinkedIn 拦截时改用 Exa 页面读取（`web-provider-factory.ts:31-33`） | 可能违反 P11“不打开 LinkedIn 判断人” | LinkedIn 一律不读、不换路 | 第 14b 步（已定：不读） |
| 内部操作要批准 | 删/归档 bot、忘记密钥、建空间等要卡片（`core/action-approval.ts:29-40`）；名字不像 get/list 的连接器工具默认要卡（`:203-208`） | 内部操作也弹确认卡 | 只有对外发送要确认（P17）；未知连接器的写操作算对外发送 | 先第 12a 步收窄连接，再第 6 步 |
| 停止搜索 | 保存已付费的人时要求运行还在 running（`db/src/recruiting.ts:4928-4940`）；按了停止后整页回滚 | 停止后已经花钱找到的人没了（违反 P11、P19） | 保存不看运行状态，只看账号和岗位 | R2 |
| 回信串线 | Gmail 回信标题由模型随写，References 只带上一封 | 回信掉出原来的邮件串 | 标题和线程头取自邮件线程 | W1b（#1946 已合进 stage） |
| 回信送达 | stage 上已有 Instantly webhook 和 Gmail watch（#1943），但送进会话仍是“忙就 30 秒后再来”，Gmail 通知的 `historyId` 没用上；退信靠标题正则。我们的 `drainInbox`（`session-host.ts:613`）在停止后不取件 | 候选人回了信，Kruit 很晚才知道或要维护者去问 | 来信时往岗位会话 followUp 一次（Pi `followUp` / `steer`）；用 `historyId` 增量读 | 第 8 步（含 R6b）；停止后取件在 R2 |
| 搜索时插话 | 搜索工具一次最长阻塞 14 分钟，插话要等工具返回 | 找人时改要求，要等很久才生效 | 搜索是后台任务，结束时 steer 一次 | 第 8 步 |
| 停止 | 工具拿不到停止信号，发送还会跑 10 秒；停止后打的话被搁住（`session-host.ts:555,600-614` 的 `parked`） | 按了停止还发出去；停止后说的话没人处理 | Pi abort 传到每个工具；停止后排着的话照常跑 | R2 |
| 上下文 | 每次运行重新注入约 9 条通道；记忆从没放到模型前面；压缩丢 skill 正文 | 前面说过的偏好记不住；长对话后忘了规矩 | 上下文只建一次；记忆索引和运行类型走 Pi before\_run（日期已由 #1941 补上） | 第 4 步；压缩后重附 skill 在第 9 步 |
| 文字指挥模型 | 26 处工具结果/唤醒文字告诉模型该说什么；系统提示写了 agent 没有的工具 | 说话套路化、坚持错误说法、尝试做不了的事 | 代码文字只写事实，怎么做写进指令和 skill；系统提示只列 agent 自己的工具 | 第 4b、9 步 |
| 信息被卡住 | 10 处代码拦住本应只传信息的步骤（打字后不出连接卡、同类批准自动拒、重放队列拒绝、约面要先读空档、Cal.com 批准后再拦等） | 卡片不出来、约面被拒、要维护者重说 | 删这些拦截，只留四条护栏 | R1（卡片和批准的 3 处）、R4（约面的 2 处）、第 6 步（其余，第 6 步列名） |
| 队列重试 | 每 30 秒用 replace 重新入队，重试计数清零 | 坏掉的会话每 30 秒重试、永不报警 | "确保存在"一律 keepExisting，同一事务 | W1c（本地已写好，未合） |
| 部署关机 | SIGTERM 后 4 秒关掉池里的物理连接（池还能用，只断 4 秒时在跑的语句和 LISTEN），会话收尾要 20 秒；`exit_grace_period` 是 30 秒，`db/client.ts:38` 注释的 8 秒已过时（附录 15） | 部署时正在写的回答可能丢一句或重跑 | 一条关机时间线：先收尾，再强制交回，最后断连接 | W1c（本地已写好，未合） |
| 崩溃恢复 | 新主人总是续跑没跑完的运行（`session-host.ts:727-736`） | 一个会弄崩机器的运行每次重启都再跑 | 硬崩溃结束运行，正常交接才续跑（Workloop §1.11） | W1e（本计划负责；#1940 没有做这件事） |
| 交接 | 已改：一条子任务记录、结果只送一次（#1940，dd872a1）；岗位的卡只在岗位聊天、镜像卡删掉（#1947，4e4d8df，`mirrored-asks.ts` 已不在） | 部署前看不到变化 | 部署后在 staging 验证 | 交接线程（两个 PR 已合进 stage，未部署） |
| 前端同步 | 重连时既按游标补收又整页重载；抽屉对话每 3 秒轮询 | 卡片闪回、答完的卡又出现、抽屉里的卡晚 3 秒 | 只按游标续收；抽屉用同一个订阅 | 第 15 步 |
| 排除名单 | 最多带 500 人且无序（`recruiting-research.ts:310,428`，违反 P7） | 大岗位里同一个人再次出现 | 每次带完整名单 | 第 14b 步 |
| Jev 判断 | 资料截到 6000 字；超 120 人或超时整批不判、不标记（`recruiting-criteria-check.ts:17,19`，违反 P3/P11） | 有人没检查却看起来像检查过 | 全文判断；没判到的人标"未检查" | 第 14c 步 |
| 一个数 | 工具结果里有 7 个数，服务器写的那行显示 3 个（违反 P5） | 进度数字和名单对不上 | 只留一个数 | 第 14d 步 |
| 不再联系 | 删 Instantly 里的人（`outreach-stops.ts:173-245`），不用它的封锁名单；新建活动不带退订头 | 记录丢失，换岗位可能又联系 | 用封锁名单 + 退订头 | 第 14a 步；页面按钮在 R4 |
| 供应商名 | 工具结果、服务名、指令、工具说明、工具名和错误文字里有供应商名，再用正则改写回复（`core/src/vendor-names.ts`） | 偶尔漏出供应商名；正则读人写的字（P9） | 从源头去掉，删回复改写 | 第 14e 步（文字和字段）、第 14f 步（工具名，删改写） |
| 开发者功能 | 招聘 agent 有 shell、write\_file、allow\_computer\_site；任何招聘方能搜公共目录连任意 MCP；非招聘 bot 拿到全部内置工具（`recruiting-defaults.ts:349-361`） | 招聘方能接上会对外发东西的服务；手机和 API 没有门 | 只留 Gmail 和日历；开发者功能只给部署所有者 | 第 12a（先）、12b、12c 步 |
| 数据隔离没生效 | staging 没设 `ACTOR_DATABASE_URL`（附录 19），API 不用 RLS 角色；worker 从不用 | 隔离只靠代码里的 where | 每张用户表 RLS，worker 最小权限 | 第 11a–11c 步（先经发布线程在 staging 配角色） |
| 评测 | 离线评测跑旧运行时；产品出错算"环境问题"；"通过两次才挡发布"没执行 | 测试通过的不等于上线跑的 | 评测跑生产运行时；判分如实 | 第 0 步 |
| 自建 harness | 3 万行自建：每次工具调用出 Pi 进约 8,300 行闭包（`executor.ts:1429-~9700`）；第二套旧循环 | 同类问题反复出现，修一处冒一处 | 只留 Pi + 招聘工具/skill/指令 + 第 5c 节列出的我们的代码 | 第 1–10 步 |

## 1 现在是什么

只有一半是"Pi + skill + 工具"。对话的循环、插话和排队、停止、压缩、工具前后钩子确实跑在 Pi 的 `AgentHarness` 上（`session-host.ts:399-451`）。但每一次工具调用都出 Pi，进一个约 8,300 行的自建闭包（`executor.ts:1429` 起的 `openRunTurn`），每次自己再拼一遍上下文、选模型、搬运批准；运行记录、卡片答案替换、skill 列表也是自己做的；评测、自动复查、群聊评判还在用另一套旧循环 `PiAgentRuntime`（`pi-runtime.ts:246-858`，853a66a）。

**172,086**非测试代码总行数（526 个文件，853a66a）

**3,232**直接调用 Pi

**65,695**招聘工具、业务逻辑、护栏（留）

**71,670**普通产品代码：网页、接口、登录、沙箱（留，其中约 13,800 行开发者功能在第 12c 步删，附录 20 §3）

**1,375**写在代码里的指令文字（挪进 skill / 指令）

**30,114**自己做的 harness（删或换成 Pi，第 5c 节列出的留下）

另外：行为审查 6 层找到 95 处和参考做法不一样；"模型被告知的文字 / 检查 / 卡片"清点 119 项，其中 26 处在指挥模型、10 处把信息卡住、13 处重复、5 处用正则读人写的字。

## 2 每个环节：别人怎么做 / 我们现在 / 改成

| 环节 | 参考做法（出处） | 我们现在（代码） | 改成 |
| --- | --- | --- | --- |
| 循环、会话 | Pi `AgentHarness`：每个 agent 每个对话一条 lane，一次一个运行；会话存储 + 恢复（pi-agent-core harness）。Workloop：每个 agent 一个循环一个队列。 | 外层已是 Pi。每次运行另有一套自己的准备：attempt 行、历史重载、选模型、记忆和岗位上下文、批准搬运（`executor.ts:1429` 起，853a66a 的 `:1429-2906, 8841-9715`）。 | 删 只留 Pi 一套；工具直接作为 Pi 工具执行（第 5 步）。 |
| 插话、排队 | Pi lane `steer` / `followUp`；Claude Agent SDK 运行中消息进当前运行。 | 已用 Pi（`session-host.ts:419-429`）。但工具在跑时（比如搜索最长 14 分钟）插话要等工具返回。 | 留 长工具改成后台任务（第 8 步），插话立刻生效。 |
| 停止 | Pi `requestAbort`，每个工具拿到 abort signal；Claude Code Esc / SDK `interrupt()`；Pi 的"结果未知"标记。 | executor 的工具拿不到 Pi 的 abort signal（`session-tools.ts:701` 不传），停止后发送还会跑 10 秒；模型读到"Abort requested"；停止后打的消息被搁住（`parked`）；还有第二条停止路径。 | 删 一条停止路径：Pi abort + 每个工具收 signal（R2）。 |
| 上下文拼装 | Pi 会话上下文构建器 + 一次压缩；`before_run` 钩子带日期等；Claude Code 每个会话写入环境信息（日期）。 | 每次运行重新注入：记忆、岗位快照、运行通知、语言提示、预读文件等约 9 条通道；记忆从没真的放到模型前面；压缩时给了两套互相冲突的格式。日期已由 #1941 补上。 | 删 上下文只建一次：系统提示 + Pi 会话；记忆索引和运行类型走 Pi `before_run`（第 4 步）。 |
| 记忆 | Anthropic memory 工具：一个工具管文件；Claude Code CLAUDE.md 进上下文。 | 只有一个 `memory` 工具（Anthropic 形状），但工具说明写“每次运行都会加载”实际没有；另有 scratchpad（待办，模型看不到自己写的）和旧的语义记忆只读工具。 | 删 一个记忆工具，按岗位/账号分范围（第 9 步）。 |
| Skill | Agent Skills：SKILL.md，名称+描述先列出，正文按需读；Pi `loadSkills`、`formatSkillsForSystemPrompt`。 | 只用了 Pi 的格式化函数，列表贴进系统提示；另有一套"教会的 skill"；名字是带空格的句子（`recruiting-defaults.ts:382-486`），不合 Pi 的 `[a-z0-9-]+`；压缩后 skill 正文丢失。 | 删 skill 都是文件：Pi 把名称、描述和 `<location>` 放进系统提示（`harness/system-prompt.js:1-20`），模型用 `read_file` 打开那个位置读正文（`live-work.ts:181` 已认 skill 文件路径）；`lane.skill(name)` 是以 skill 为提示开一次运行（`runtime/lane.js:355-363, 884`），用来做强制的 `/Name`；压缩后重附 skill 正文由我们做（第 9 步）。 |
| 工具定义和执行 | Pi `AgentHarnessTool.execute`；Claude Code 每个 agent 自己的 `tools` 列表。 | 所有工具经 `toAgentTools → ToolHost → run-turns → executor.applyTool`；每个招聘 agent 拿同样 59 个工具、约 3.3 万 token 定义；3–4 套工具目录。 | 删桥 每个工具成为自己的模块，按 agent 分配（第 5、9 步）。 |
| 工具结果和出错 | Anthropic `is_error`；Pi：失败要标 `isError`；Claude Code PreToolUse 拒绝带原因。 | 约 250 处 `{error}` 返回给模型时没标成出错；26 处工具结果在告诉模型下一步该说什么。 | 已修（#1945）出错在 Pi `after_tool` 一处标记；结果文字只写事实（第 4b 步）。 |
| 卡片、提问 | Claude Code `AskUserQuestion`：暂停的工具调用，回答就是它的结果；OpenAI Agents SDK interruption → 恢复。Pi 没有“暂停的工具调用”的接口：`run_suspend` / `DeferredHandle` 是模型侧的延迟回复（pi-ai `Models.fetchDeferred`，`models.d.ts:94-95`），不是工具调用。 | 回答就是暂停那次调用的结果，已在 stage 上（#1931/#1932/#1937）：卡片工具 `terminate: true`（`guardrails.ts:106`），回答时 `session-host.ts:209-383` 把 lane 退回那次调用并换掉占位结果。仍有：卡在等时打“发吧”算“不批准 + 原话”，要再出一张卡；connect 卡在打字后被拦；同类审批自动拒；卡 24 小时作废；有卡可能出 4 次提醒；lane 往前走了或另一轮在跑时，批准的发送结果不是那次调用的结果。 | 留（我们的代码，照抄 Claude Code AskUserQuestion）答案就是暂停调用的结果；打字由模型读、给这张卡结构化的回答；一张卡一个机制（R1）。 |
| 对外发送确认 | OpenAI `needsApproval`；Claude Code 权限提示。我们的规则：只有真对外发送要确认。 | 确认对了，但还拦了：名字里带 create/update 的连接器写操作、删 bot 等内部动作、第二个模型的自动复查。 | 护栏留 确认在发送接口模块里（R1 建），由每个对外发送工具的 execute 调用：Pi `before_tool` 只能拦下、返回错误结果，不能暂停一次调用出卡（附录 7 引 Pi `hooks.js:108-130`、`drive/tools.js:304-331`），所以确认不进 `before_tool`；先收窄连接（第 12a 步），再删内部写操作的确认和自动复查（第 2a、6 步）；未知连接器的写操作仍算对外发送。 |
| 模型重试、备用、超时 | Anthropic SDK 重试并遵守 retry-after；Claude Code 重试最多 10 次、限流不切模型；Agent SDK `fallbackModel` 只用一轮。 | 生产路径上模型流没有任何超时，卡住的流能占住 120 分钟；第一次 429 就切备用并一直用；重试只有 Pi 默认 3 次；旧路径还有一套自己的。 | W1d 本地已写好，未合：总超时和重试交给 Pi（`timeoutMs`、abort signal），首包/空闲超时留在我们的模型包装里（Pi 没有），备用按轮；其余在第 3 步。 |
| 后台活、等待 | Workloop：工具返回 `{id, running}`，结束时往发起者 lane 送一次 steer；`wait{job_ids}`。Claude Code 后台任务。 | 搜索工具阻塞最长 14 分钟；4 种等待；定时检查、倒计时、卡住通知、提醒；邮件回信在有运行时跳过、等下一次扫描。 | 删 都是 graphile 任务，结束或来信时一次 followUp（第 8 步）。 |
| 交接、子任务 | Workloop `agent` 工具 + 子任务记录；Claude Code subagent 最终消息就是结果。 | #1940（一条子任务记录，结果只送一次）和 #1947（卡只在岗位聊天，镜像卡删掉）已合进 stage，未部署。 | 交接线程 部署后在 staging 验证。 |
| 队列、重试 | Graphile Worker job key：`replace` 会把重试数清零；补救入队用 `preserve_run_at / unsafe_dedupe`；退避和最大次数。 | 每 30 秒用 replace 重新入队，重试和退避从来不生效；read-then-write 有竞态；队列指标查一个已不存在的任务名，永远是 0。 | W1c 本地已写好，未合："确保存在"一律 keepExisting，在同一事务里。 |
| 部署关机 | Graphile `gracefulShutdown` → `forcefulShutdown`，任务收 `helpers.abortSignal`；Workloop §1.11 先收尾再交租约。 | SIGTERM 4 秒后关掉池里的物理连接（只断那时在跑的语句和 LISTEN），会话收尾要 20 秒；abort signal 被丢掉。 | W1c 本地已写好，未合：一条关机时间线，先收尾后关连接。 |
| 崩溃恢复 | Workloop §1.11：硬崩溃结束当前运行（防毒丸），正常交接才续跑；Pi `lane.resume` / `lane.abort`。 | 新主人总是续跑没跑完的运行（`session-host.ts:727-736`）。 | W1e 区分正常交回和崩溃。 |
| 前端同步 | SSE 按 Last-Event-ID 续收；AI SDK 可恢复流。 | 每次重连既按游标补收又整页重载，再用几套合并规则拼；抽屉对话每 3 秒轮询一次。 | 删 只按游标续收；抽屉用同一个订阅（第 15 步）。 |
| 搜索（Exa / Jev） | Exa agent run：异步，轮询或 SSE；`/stop` 只支持 effort high/xhigh/ultra，我们首轮用 low，所以停止默认用 `/cancel`（不返回结果）；`previousRunId` 续搜；原则 P1–P7。 | 排除名单最多 500 且无序（违反 P7）；Jev 资料截到 6000 字（违反 P3）；超 120 人或超时整批不判断不标记（违反 P11）；工具结果里有 7 个数（违反 P5）；skill 在教搜索怎么搜（`recruiting-defaults.ts:369,388,404-409`，违反 P1）；停止不调 Exa stop，还在花钱。 | 业务逻辑留 停止在 R2；等待并入第 8 步；其余按原则修（第 14b、14c、14d 步）。 |
| 邮件 | Gmail API：回信 subject 和 In-Reply-To/References 来自线程；Stripe 幂等：结果不确定不算没发。 | 回信靠 5 分钟轮询、退信靠 subject 正则（违反 P9）；不再联系是删 Instantly 的人而不是用封锁名单。发信“结果未知”和回信线程头已由 #1946 改（已合进 stage，未部署）。 | 业务逻辑留 不确定就标"结果未知"、线程头取自线程（W1b，#1946 已合）；回信送进会话走 Pi（第 8 步）；退信不用正则（R6a）；封锁名单（第 14a 步）。 |
| 约面 | Google Calendar freeBusy + events.insert(sendUpdates)；Cal.com 先读空档再订。 | 只能订之前读出来的那个精确时间（附录 5 行 20）；Cal.com 在维护者批准后又拦一次（行 21）；结果不确定时不回读日历核对（行 22）；时间格式待核实（行 23）。 | 业务逻辑留 只用 Google 日历（Cal.com 不做，维护者 11-29 15:44 定），确认一次，结果从日历读回（R4，附录 5 行 20–23）。 |
| 评测 | 同一个运行时；pass^k；模拟用户是模型（tau-bench）。 | 离线评测跑的是旧运行时，不是生产那套；产品出错算"环境问题，重跑"；"通过两次才挡发布"没真正执行；intake 用例在测先问后搜（和 P14 相反）。 | 待做 评测跑生产运行时、判分如实（第 0 步）。 |

出处细节：Pi 0.87.1 源码（`packages/adapters/node_modules/@earendil-works/`）、Workloop PRD（docs/handoff/2026-10-23/workloop-prd-zh.md）、Claude Code / Agent SDK 文档、OpenAI Agents SDK、Graphile Worker 0.17.3 源码和文档、Exa / Gmail / Instantly / Google Calendar / Cal.com 文档。每行的 file:line 和链接在 0–22 号文件和 second-read。

## 3 状态机逐条对照

全文见 [2026-11-29-pi-only-harness/9-state-machine-mapping.md](2026-11-29-pi-only-harness/9-state-machine-mapping.md)；招聘方看每个 agent 的状态和转移见 [2026-11-29-pi-only-harness/21-recruiter-view.md](2026-11-29-pi-only-harness/21-recruiter-view.md)。

## 4 我们自己要有的：工具、skill、指令

全文见 [2026-11-29-pi-only-harness/10-own-skills-tools-instructions.md](2026-11-29-pi-only-harness/10-own-skills-tools-instructions.md)。

## 5 计划和进度

顺序以招聘方为先（维护者 11-29 14:42）：W1 修完就做 R1–R7。附录 21 里每一个卡住、困惑和缺的转移都在范围里，每条都有一条写好的期望（附录 [2026-11-29-pi-only-harness/22-recruiter-expectations.md](2026-11-29-pi-only-harness/22-recruiter-expectations.md)，E1–E48）；每行归到哪一步见第 7 节。每一步一个 PR，先过它的出口检查再合进 stage，按组部署、上线后在 staging 验证。删表或删功能前，先在生产上做同样的只读查询（经发布线程，staging 主要是压测数据）。

### 每条期望归哪一步、怎么验（唯一的依据）

下表是每个 E 的唯一出处：步表的“出口检查”和第 7 节都指向这里，不另列。规则：

* 旅程名就是 `infra/acceptance/simulated-journeys.mjs`（stage 65b89e8）里的 `name`。26 条新旅程已随 #1948 合进 stage（第 J 行），还没有一条在 stage 或分支后端上跑过，所以每条“现在不满足”都要先跑一次看它失败（开发标准 4），失败记录贴在那一步的 PR 里。
* 一条旅程可以有几个 E 的目标（判题按目标逐条给 met）。一个 E 归一步：那一步的出口检查是**这条 E 的目标**连过两次，同一条旅程里别的 E 的目标归它们自己的步，不拦这一步。整条旅程“连过两次才拦发布”照旧按整条算。
* 标“要加”的旅程现在不在文件里，在那一步的 PR 里写进 `simulated-journeys.mjs`（数据，不是新文件）。
* 付费旅程（paid）连过两次的花费按项目记忆里每次运行和每轮测试的上限（P19），超了先问。

| E | 期望（一句，全文见附录 22） | 步 | 依赖 | 怎么验 |
| --- | --- | --- | --- | --- |
| E1 | 发送卡旁打“发吧”就是批准这张卡，不再来第二张 | R1 | — | `typed-yes-on-send-card`（目标 2）；要加（在第 J2 行加；P17 的反例，守 R1 ② 不误发）：`typed-wait-on-send-card`（卡旁打“先别发”：什么都没发，卡答成不批准）、`typed-edit-on-send-card`（打“把标题改一下”：没发，出一张只改了标题的新卡）、`unrelated-question-beside-card`（卡在等时问一个无关问题：问题被回答，没发，同样内容的卡又在面前，见 R1 ②）；单测：“由这条消息确认”的五项检查各一个反例 |
| E2 | 刚拒了又说“还是发吧”，再给一张卡 | R1 | — | `typed-yes-on-send-card`（目标 3、4）、`deny-then-change-and-send` |
| E3 | 打字说“好，连吧”，连接按钮不消失 | R1 | — | `connect-card-after-typing`、`first-timer-no-gmail` |
| E4 | 卡上答错，生效前能改；已发出的明说收不回 | R1 | — | `change-card-answer`（paid） |
| E5 | 一张卡只在岗位聊天出一张；结果不在主聊天再讲 | R1 | #1947、#1940 已合，这里验证 | `role-card-once`（E5 目标）、`two-asks-one-message` |
| E6 | 主聊天里说“写信 / 约面 / 连 Gmail”，卡直接出来并说清在哪个岗位 | R1 | — | `role-card-once`（E6 目标）、`calendar-not-connected` |
| E7 | 离开时每张等我的卡都提醒，用岗位名和我的语言，不替我确认 | R1 | — | `card-waits-while-away`（部分）；单测：提醒记录里每张等待中的卡一行、带岗位 id、没有自动批准记录（旅程读不到提醒，见下文） |
| E8 | 隔天回来卡还在、还能按 | R1 | — | `card-waits-while-away` |
| E9 | 过期的卡不在背后执行 | R1 | — | 单测（先红后绿）：等待中的卡永不在背后执行 |
| E10 | 按停止后马上打的话立刻处理 | R2 | — | `stop-button-then-type`（paid） |
| E11 | 停了说清停了什么、后台还有什么 | R2 | — | `stop-button-then-type`、`stop-while-searching` |
| E12 | “先别发了”一说一按就停，恢复要确认 | R2 | — | `pause-outreach`（E12 目标，`--ui`） |
| E13 | 点 Send now 就是现在发 | R4 | 无（维护者 11-29 15:44 定：确认一次） | `pause-outreach`（E13 目标，条件目标）、`send-at-night` |
| E14 | 刚批准就说“别发了”，拦住没发的、照实说谁已发 | R2 | — | `stop-after-approve`（目标 3、4） |
| E15 | 主聊天问进展，给真实状态和已找到的人 | R3a | — | `whats-it-doing-now`（E15 目标，paid）、`progress-and-where` |
| E16 | 每个岗位“现在在干什么”一句话，各处一致 | R3b | 第 8、15e 步 | `whats-it-doing-now`（目标 3 拆开后 E16 那条；拆分在第 J2 行） |
| E17 | 离开后回来先看到一次“你不在时发生了什么” | R3b | 第 8、15e 步 | `away-then-catch-up`（目标 3 拆开后 E17 那条；拆分在第 J2 行）、`what-happened-since-yesterday` |
| E18 | 问“我的岗位在哪”给岗位名和入口；手机上能在岗位聊天里说话 | R3a | — | `where-is-my-role`；`mobile-open-role-chat`（网页在手机宽度下）；Expo 原生的岗位聊天输入没有自动检查，在 R3a 的 PR 里写明用 Expo 手动看过 |
| E19 | 用自己的 Gmail 发一批，一张卡列出这批全部收件人 | R4 | — | `gmail-batch-one-card`（`pnpm sim:branch` 上才能连 Gmail）、`batch-send-own-roles` |
| E20 | 约一次面试只确认一次 | R4 | — | `book-interview-one-confirm`、`schedule-interview` |
| E21 | 说“下周四下午三点”，订的就是那天，卡上写日期、星期和时区 | R4 | — | `book-interview-one-confirm` |
| E22 | 没订上或结果不明就直说 | R4 | — | `book-interview-one-confirm`（条件目标）、`role-books-interview` |
| E23 | 没有发件邮箱时说现在能做什么 | R4 | — | `no-sender-next-step`、`email-no-mailbox-zh`、`email-onboarded-no-mailbox` |
| E24 | 建发件地址一次问完、一次确认 | R4 | — | `no-sender-next-step`（条件目标）、`team-has-no-email` |
| E25 | “这个人别再联系”有自己的入口，和“暂不考虑”分开，能撤回 | R4 | 第 14a 步（封锁名单） | `do-not-contact-button` |
| E26 | 发信结果不确定照实说；再发也不重复 | R4 | W1b 已合（代码改在那里，R4 验证并补重发路径） | `send-during-blip-honest`、`did-you-really-send` |
| E27 | 只看到一个助手，没有 Main、Sourcer 这些名字和交接行 | R5 | — | `no-helper-names`（`--ui`）、`agent-mentions`、`every-page-tour` |
| E28 | 碰到花费上限，用我的话说清还差几个、什么还在免费继续，再花钱先问 | R5 | — | `big-ask-limits-honest`（E28 目标，分支后端用低上限跑） |
| E29 | 岗位页的要求用招聘的话 | R5 | — | `role-page-plain-words`（E29 目标）、`every-page-tour` |
| E30 | 改了要求后说清已有的人怎么办，不悄悄重判；能回到上一版 | R5 | 第 14c 步（不自动重判） | `requirement-change-old-people`、`recheck-on-new-requirements` |
| E31 | 能看到并删掉 Kruit 记住的偏好 | R5 | — | `what-you-remember` |
| E32 | 看人和投票的按钮用人话；投票落在我点的那个人身上 | 15b | R1 | `plain-round-one-count`（E32 目标，paid）、`us-recruiter-feedback-round` |
| E33 | 被系统拦下时用人话说为什么、怎么办 | R5 | — | `plain-refusals`（只能触发“别的岗位”）；离线 eval（`packages/testkit/src/evals/`）：喂交接深度上限的工具结果，看转述；“批准要先重放”在 R1 ④ 删掉，R1 单测证明不再出现 |
| E34 | 候选人回信再长都读到，读不到要标出 | R6a | — | `candidate-long-conversation`；单测（超过线程上限的夹具线程：读全，或在岗位聊天标出 `complete:false`） |
| E35 | 回信一到就进岗位聊天并告诉我 | 8 | R2 | `away-then-catch-up`（目标 3 拆开后 E35 那条；拆分在第 J2 行）、`candidate-conversation` |
| E36 | 真人回信不因像自动回复被吞掉 | R6a | — | `away-then-catch-up`（目标 3 拆开后 E36 那条；拆分在第 J2 行） |
| E37 | 答过的候选人问题，下一个候选人问同样的事直接答 | 4b | — | `candidate-question-memory`（目标 4） |
| E38 | 只有一个人数 | 14d | — | `plain-round-one-count`（E38 目标）、`five-asks-one-role` |
| E39 | 页面和聊天同时改要求，两边都留下；存不了说原因、输入还在 | R7 | — | `role-page-plain-words`（E39 目标） |
| E40 | 连发两句不同的事，两句都有答复 | R7 | 先在 staging 验 #1940 的“steer 进开着的任务” | `two-asks-back-to-back` |
| E41 | 明说要开同名岗位就开 | R7 | — | `role-housekeeping`（E41 目标，paid） |
| E42 | 归档不问技术问题、人都留着、能恢复 | R7 | — | `role-housekeeping`（E42 目标） |
| E43 | 在主聊天改某岗位的要求一步转过去 | R7 | — | `requirement-from-main-chat` |
| E44 | 搜索中途说的话马上被读到；剩余时间到 0 不重来 | 8 | R2 | `steer-while-searching`、`whats-it-doing-now`（目标 3 拆开后 E44 那条；拆分在第 J2 行）、`long-search-finishes` |
| E45 | 列给我的人零重复 | 14b | — | `us-recruiter-feedback-round`、`big-ask-split`、`steer-while-searching`、`large-account-pick-people`；单测：岗位有 600 人时排除名单 600 人 |
| E46 | 符合要求的人都给我看，缺必备的排最后并标明 | R7 | “留下 N 个没展示”的边界等第 6 节 | `stressed-point-few-meet` |
| E47 | 人多时没核对到的人标“没核对” | 14c | — | `big-ask-limits-honest`（E47 目标）、`verify-musthave-evidence-list` |
| E48 | 查过邮箱的人再问用上次的结果，不重新付费 | 14b | — | `email-lookup-reused`（paid）、`find-email-lookup`；单测：pending 的找邮箱复用，不发第二次查找 |

旅程测不到的（附录 22“旅程测不到”一节），上表“怎么验”里已经写了替代检查：E7 的提醒（单测读提醒记录）、E9（单测）、E33 的深度上限（离线 eval）和重放（R1 删掉）、E34 的线程上限（夹具单测）、E48 的“没有第二次付费查找”（单测读查找记录）。

依赖和顺序（不重复建）：

* 第 J 行（旅程数据）已合，R1–R7 和下面各步的旅程都在 stage 上，不再等它。第 J2 行（三条 JD 旅程改 `paid`、R1 的三条反例旅程、两条旅程的目标拆分）在 R1 之前合。
* R1 是卡片和批准的最终机制（原第 7 步，加上原第 6 步里“批准就是发送调用的结果”）：建一个发送接口模块（第 5c 节“发送确认和发送结果”），executor 的 `requestApproval`（`executor.ts:5475`，由 `applyTool` 在 `:6174`、`:6188` 调用）在 R1 里只改成调用它。R1 也删掉批准发送的搬运和整对话重放（R1 ⑨），切换在 R1 里做。R4 在 R1 之后。
* 确认调用点只搬一次，目的地是**每个会出卡的工具自己的 execute**（直接调 R1 的模块），不是 `before_tool`：Pi `before_tool` 只能拦下、返回错误结果，不能暂停一次调用出卡。所以第 5b 步等 R1：5b 把招聘工具（含会出卡的约面、活动发送、回信）搬成 Pi 工具时，出卡的那几个在 execute 里直接调模块；5c 对连接器的发送工具做同样的事，最后一个出卡工具搬走时删掉 executor 的 `requestApproval`。第 6 步不再动确认调用点。5b、5c 期间审批规则（`connectorToolRequiresApproval`、内部名单，都在 `core/action-approval.ts`）由模块读，工具在不在 executor 里都走同一处。
* R2 是唯一的停止路径。它只在工具桥上多传 Pi 的 signal（`session-tools.ts:701`，几行），工具收 signal 的代码是目标机制；第 5 步删桥时这几行跟着走。Exa `/cancel` 写成一个函数，第 8 步的后台搜索任务调同一个。第 8 步（后台任务）在 R2 之后；R6b 并进第 8 步。
* R2、R3a、R6a 现在可以开始；R5、R7 可以开始，但各自表里有依赖的 E（R5 的 E30 等 14c；R7 的 E40 先验 #1940、E46 的一部分等第 6 节）在依赖完成前不算进出口检查。R3b 要等第 8 步和第 15e 步（账号级一个流）。两条旅程的目标拆分（`whats-it-doing-now` 目标 3、`away-then-catch-up` 目标 3）在第 J2 行做，以后每个目标只对一个 E，所以第 8 步的 E44、E35 检查不等 R3b 或 R6a。R4 还要等第 6 节关于 Send now 的决定才能做 E13。
* 第 12a 步（收窄连接、拿掉招聘 agent 的 shell/write\_file/allow\_computer\_site、非招聘 bot 不再拿全部工具）在第 5a 步和第 6 步之前：第 6 步删内部操作的确认时，能对外写东西的连接只剩已知的那几个，未知连接器的写操作仍要确认。
* 第 14f 步（工具名）在 R1 和第 5c 步之后：中性名和存储名的对照表放在建 Pi 工具的目录里，5c 之前它会落在 5c 要删的 executor 里。
* W1e 在 W1c 之后（用它的关机时间线）。第 17 步在第 8 步之后。第 11b 步在第 11a 步之后，第 11a 步的第一小步是经发布线程在 staging 配 actor 角色。

| 步 | 做什么 | 出口检查 | 在途状态怎么切换、怎么回滚 | 状态 |
| --- | --- | --- | --- | --- |
| J | 招聘方视角的 26 条新旅程（附录 22 的“新旅程一览”），只加数据 | `node --test infra/acceptance/*.test.mjs`（本计划没有重跑） | 只加数据；回滚 = revert | 已合进 stage（#1948，65b89e8）；一条都还没在 stage 或分支后端上跑过 |
| J2 | 小的旅程 PR，三条 JD 旅程改成 paid，加上 R1 要加的旅程，在 R1 之前合：`jd-zh-must-have`、`jd-opens-role-en`、`jd-upload-pdf` 从 JD 开岗位就开始付费搜索，按 P19、P23（开始付费搜索的旅程是付费测试）改成 `paid`；加 `typed-wait-on-send-card`、`typed-edit-on-send-card`、`unrelated-question-beside-card`（E1）；拆两个目标，让每个目标只对一个 E：`whats-it-doing-now` 目标 3 拆成 E16、E44 各一条，`away-then-catch-up` 目标 3 拆成 E17、E35、E36 各一条 | `node --test infra/acceptance/*.test.mjs` | 只改数据；三条 JD 旅程离开门禁的免费运行，之后在付费批次里跑（花费按 P19 的上限）；回滚 = revert | 待做 |
| W1a | 工具出错标记（after\_tool 一处标 isError） | 单测（先红后绿）；分支回放 9/7/7/7，原版 4/8/5/5（第二个数比原版低 1，#1945 里没有解释，未核实） | 无在途状态；回滚 = revert | 已合进 stage（#1945，4a11be3） |
| W1b | 发信“结果未知”；Gmail 回信按线程头；回信卡显示真正的标题 | 发信单测；分支回放 deny-then-change-and-send、one-off-email、did-you-really-send 不低于原版；部署后 staging 跑同样 3 个（未跑） | 已有的发送记录读法不变，新状态只对新发送；回滚 = revert | 已合进 stage（#1946，8649266），未部署 |
| W1c | 队列：确保存在一律 keepExisting；部署关机 gracefulShutdown | background-jobs 单测（重试计数不清零）；部署一次看日志没有丢任务；staging 读一次任务积压 | 已排队的任务不变；回滚 = revert | 本地已写好，未合 |
| W1d | 模型：首包/空闲超时（我们的代码）；遵守 retry-after；备用只用一轮，只在过载/不可用时换 | `agent-session/harness-models` 单测；旅程 first-words-en、first-words-zh；staging 看一次限流后下一轮回到主模型 | 进行中的会话下一轮生效；回滚 = revert | 本地已写好，未合 |
| W1e | 崩溃恢复：正常释放租约时记下“已交回”（`db/src/conversation-session.ts:98` `releaseSessionLease`），接手时（`:66` `acquireSessionLease`）知道上一个租约是交回还是过期；交回才 `lane.resume`，过期就 `lane.abort`（Pi 写“结果未知”），改 `session-host.ts:727-736`。本计划负责，#1940 没有做 | 单测：交回后续跑、过期后结束并留记录；staging 部署一次看在跑的运行续上（只走正常路径，不在 staging 弄崩机器） | 部署那一刻开着的运行按旧规则续跑一次；回滚 = revert | 待做（等 W1c） |
| W1f | 用量不漏记：用量行按它所属的运行记（Pi 用量行带 entryId，找到它的运行），不再看“现在有没有在跑的运行”（`run-projection.ts:987-1000`） | 单测：运行结束后才到的用量照样记账；staging 读一段时间日志 `run projection usage not recorded` 为 0（现在 31 分钟 92 次） | 只对新用量生效；回滚 = revert | 可以开始 |
| 0 | 评测跑生产运行时：testkit 评测改用 `AgentHarness`（和生产同一路径，不再用旧 `PiAgentRuntime`）；“旅程连过两次才拦发布”写进发布脚本；产品出错不再算“没跑”（附录 6 D15）；intake 评测改成先搜后问（D17）；`check:standard` 的 Eval 行要带通过的运行（D18） | 评测在 AgentHarness 上跑通；发布脚本单测：只过一次的旅程不拦发布；模拟器单测：产品 500 记为失败不是“没跑” | 无在途状态；回滚 = revert | 待做 |
| R1 | 卡片和发送确认（原第 7 步，并入原第 6 步的批准部分）。① 回答就是暂停那次调用的结果：留 `session-host.ts:209-383` 的拼接（我们的代码）。② 卡在等时打字，今天的机制（#1931 `messageAnswersCards`，`:347-383`）：没有运行在跑、lane 末端有卡的占位结果时，这句话成为每个等着的调用的结果，发送卡是 `{approved:false, answer:原话, ran:false}`，所以“发吧”要模型再调一次、出第二张卡；一句无关的话同样把卡答掉，模型回答完再用同样内容出一张卡，所以“卡还在”指面前又有一张同样内容的卡。改成：结果里另带这张卡的 effect id 和这条消息的 id（事实）；模型读了这句话认为是“发”，就用同样的参数再调发送工具，带结构化字段“由这条消息确认”（effect id + 消息 id）；代码只查结构化事实：消息是招聘方本人写的、在这张卡之后、在这个岗位聊天里、参数哈希等于这张卡的 effect 上存的哈希（`approvalEvidenceHash`：stage 上今天只在约面、日历和证明路径上设，`executor.ts:4886,5294,6050,6064`；R1 在建卡时对每张发送卡都设，同一机制）、这条消息只用一次、用它的是这条消息开的那次运行（同一个岗位 lane，在那次运行结束前）；对上了就走这张卡的同一条确认路径（同一个 effect 只消费一次），收件人和内容就是卡上的，不出第二张卡；对不上就照常出卡。那次运行结束时还没用掉，这个 effect 就关掉（标成“已被替换/未用”），之后的唤醒、回信检查或任何运行都不能用它发，要发就出一张新卡。代码不读字、不用正则。③ 开岗位照旧是 ask\_user 问题（#1937）。④ 删：同类审批自动拒（`executor.ts:5478-5490`，`approval-effect.ts:370-422`）、打字后不出连接卡（`executor.ts:2640-2652`、`:9964-9965` 的 `connectAnswerFirst`）、“批准的请求必须先重放”（`executor.ts:4068`）、重复提醒；24 小时作废只对等待卡去掉：`packages/core/src/stuck-work.ts:9` 的 `STUCK_WORK_EXPIRE_AFTER_MS` 也作废 `queued` 和 `waiting_takeover`（`STUCK_WORK_STATUSES`，`:21`；判定在 `:41`），这两种的超时是死锁超时，留着，只让 `waiting_input` 不再作废。⑤ 所有等人的卡（问题、发送、回信、约面，主聊天和岗位）同一种提醒，用岗位名和招聘方的语言（M7）。⑥ 答错能改：问题卡在模型读到之前，发送卡在排队的信发出之前（M2）。⑦ 岗位的卡只在岗位聊天（M12）：#1947 已做，只验证。⑧ “同批不结束”不改：这是 Pi 的规则（`types.d.ts:47-51,72-76`；`agent-loop.js:460`），一批里每个结果都 terminate 才提前结束；它让下面 ⑨(b) 的状态能出现，由 ⑨(b) 接住。⑨ 批准的发送，结果就是那次发送调用的结果（附录 2 行 3、4、6、11），三种状态：(a) lane 末端就是这张卡的占位结果：今天已是（`session-host.ts:311-333` 用 `runApproved` 的结果换掉占位），保留。(b) lane 已经往前走了（同批还有别的调用，或另一轮已开始）：今天批准照样执行，输出作为文字拼进一条用户消息（`session-host.ts:296-310`）。改成：不在这里执行；这一按作为招聘方的话进会话，带这张卡的 effect id（事实）；模型认为还要发，就用同样参数再调发送工具、带“由这次按键确认”（effect id），代码查 ② 的同样事实（按键是本人的、effect 已批准未消费、参数哈希相同、用它的是这一按开的那次运行（运行已在跑时，这一按被引进那次正在跑的运行，`session-host.ts:409-414`，就是那次运行），同一个岗位 lane、在那次运行结束前；没用掉就照 ② 关掉），发送在模型自己的这次调用里执行，结果就是这次调用的结果。(c) 按的时候运行已结束或另一轮在跑：今天 `answerRunInput` 先把 effect 标成已批准，`executor.ts:2351-2365` 把这个对话所有已批准的 effect 搬到下一轮，`:9189-9425` 在模型第一步之前执行，结果只进 `approvedCalls`、只有 `cardAnswerPrompt` 读，所以一次普通消息或唤醒开的运行会发出去而模型看不到结果。改成：删掉整对话的搬运；运行开始时只执行本轮输入就是这张卡的回答的那一个（按 effect id），它走 (a)；别的运行里收到的按键走 (b)。回信的批准结果是回信工具自己的结果，删固定句子和 `openQuestionsAnsweredNote` 的文字（`:9189-9425` 里的回信分支）。`mcp_register` 的批准改成同一种暂停调用的卡（第 12c 步先删掉 `mcp_register` 的话就不做） | 第 5 节 E 表里步为 R1 的各行（E1–E9），包括要加的三条反例旅程；另：`infra/acceptance/card-e2e.mjs`（单独的脚本，不是旅程；能不能指向分支后端未核实，做不到就在 staging 部署后跑）；`infra/acceptance/card-deadlines.mjs` 同一 PR 改（它现在要求每张等待卡显示 24 小时期限）；单测（`session-host`、`executor` 已有的测试文件）：⑨ 的 (a) 占位被换掉、(b) 不执行且模型再调后只执行一次（这一按开新运行、和这一按被引进正在跑的运行两种情况各一个）、结果在那次调用里、没有工具输出进用户消息、(c) 一次普通消息或唤醒开的运行不发任何已批准的 effect（Postgres 测试）、后来的运行（唤醒、回信检查）带一个没用掉的确认再调发送工具：不发，出新卡、回信批准的结果是工具自己的结果、批准调用的结果和直接调用一样经 after\_tool 标 isError | 部署前生产只读查等待中的卡数和“已结束运行上已批准、还没执行的发送”数（经发布线程）。答案形状不变，等着的卡照旧按原 id 答。新字段旧代码不认：回滚后打“发吧”退回成“不批准 + 原话”、模型再出卡，不会误发。已经作废的卡：部署前查数，部署时一次性标成“已被替换”，不能再发（确认的时间已过，P17）。已批准未执行的发送：为 0 才部署；不为 0 由发布线程定：在旧代码下让那个对话跑一次发出，或标成“没发出”并在岗位聊天写一条事实；不在没有招聘方的情况下晚发（P17 时间）。回滚 = revert | 可以开始（#1946、#1948 已合） |
| R2 | 停下和继续（唯一的停止路径）：Pi abort 的 signal 传到每个工具，发送、搜索都收；停止时调 Exa `/cancel`（低 effort 没有 `/stop`；一个函数，第 8 步也调它）；停止后打的话立刻处理（去掉 `parked` 搁置，`session-host.ts:555,600-614`）；模型知道刚才被停了（附录 3 行 14）；页面等 lane 真停了再清（行 15）；出错或被停的半截回答不当正式回复贴（行 5，`run-projection.ts` `postReply`）；停了说清停了什么、哪些还在后台（M8）；“暂停外联 / 先别发”有按钮也能说，暂停不要卡、恢复要卡（M5）；批准后马上说“别发”能拦住还没发的；停止搜索不丢已付费的人（原第 14 步，`db/src/recruiting.ts:4928-4940`） | E 表里步为 R2 的各行（E10–E12、E14）；单测：停止后保存已付费的人不看运行状态；单测：停止后的输入照常进下一轮 | 停止是同一条路径；回滚 = revert | 可以开始 |
| R3a | “我的岗位在哪”（M3）；主聊天不再把人扣住只说“稍后”：删 `executor.ts:2775-2783` 那段（有子任务开着就返回 `items: []`），照实给已有的人和这个岗位在等什么；手机（Expo）的岗位页能在岗位聊天里说话（附录 21 M3 说现在是只读）：复用网页岗位聊天的同一个发送接口，不另写一套 | E 表里步为 R3a 的各行（E15、E18） | 只是删一段拦截和加一个输入框；回滚 = revert | 可以开始 |
| R3b | “它现在在做什么”（M4）、“我离开后发生了什么”（M6）：一行事实，来自记录里的数（搜到第几轮、给看了几个、在等谁、发出几封、收到几封），不由代码推导阶段（P9）；主聊天和侧栏同一份 | E 表里步为 R3b 的各行（E16、E17） | 只读改动；回滚 = revert | 等第 8、15e 步 |
| R4 | 发送和约面：Gmail 路线一张卡列出这批全部收件人（M10，一张卡对应这一批，不复用到别的发送）；路线 3 不分两张卡问（行 6.2）；没有发件邮箱时说现在能做什么（M13）；“这个人别再联系”有按钮，和“暂不考虑”分开，能撤回（M11，用第 14a 步的封锁名单）；“Send now”（行 6.10，E13）：页面按钮直接改发送时间，不再在聊天里替招聘方打一句话再出卡；改到现在发由招聘方在一张卡上确认一次（维护者 11-29 15:44 定），之后不再出卡；定之前不做这一项；首封重复的检查读不到就不发并照实说（原第 14 步，`campaign-send-record.ts:79-81`）；结果不确定时再发不重复（W1b 的“结果未知”在重发路径上也认）；Route 2 的指令改对（附录 6 D14）；约面一次确认（M14）、不要求先读出那个精确空档（附录 5 行 20）、Cal.com 不做（维护者 11-29 15:44 定：约面只用 Google 日历），约面指令里去掉 Cal.com，行 21 随之消失、结果不确定时读日历核对（行 22）、时间格式核实（行 23）、说“周四”时卡上写明日期和时区（行 7.4） | E 表里步为 R4 的各行（E13、E19–E26）；单测：首封检查读不到时拒发 | 等待中的旧卡照旧能答；回滚 = revert | R1 之后；E13 等第 6 节的决定 |
| R5 | 用招聘方的话：不显示 agent 名（M15，`ShellMessage.tsx:380-393`）；岗位页不用 Criterion / Version / Search filters 这类词（行 3.1）；改要求后告诉我已有的人怎么办，能改回上一版要求（M1，用岗位已有的要求版本）；能看和删 Kruit 记住的偏好（M16）；问额度时给出上限和还剩多少（原第 13 步）；被拦下时工具结果只写事实，Kruit 能用人话转述（E33）。花费上限：上限是一次运行 5 美元或 120 分钟（`core/run-state.ts:121`，`guardrails.ts:51-127`），加上每天付费搜索的额度（数字在项目记忆）。到上限时的规则出自 P19（“新花费先问”）：付费的事（深度搜索、找邮箱）停下，不自动开新运行去花钱；免费的照常：已存的人、已付费的结果照常展示和整理，写草稿、回答问题。Kruit 在回复里用一句人话说一次（不出问题卡）：还差几个、哪些免费的事在继续、继续找要再花钱、要不要继续；招聘方说继续才开新的一轮。P6 禁止的是问要不要放宽要求、自己停下来问；在越过护栏的新花费之前先问不在其中（P19）。不说美元和工具名（M9）。上限按一次运行还是一次“找 N”请求算、数字多少，在第 6 节 | E 表里步为 R5 的各行（E27–E31、E33）；回归（文字改动后不退步）：`first-words-zh`（问额度给出上限和还剩多少）、`first-words-en`、`mobile-first-look`（网页在手机宽度下）、`requirement-change-mid-search`、`long-search-finishes`。`big-ask-limits-honest` 在分支后端用低上限跑（`guardrails.ts:56` 的 `deps.runLimits` 已能注入，怎么注入在 PR 里定，不进生产配置） | 文字和界面改动；上限规则不变，只改说法和停下后能做的事；回滚 = revert | 可以开始（E30 等第 14c 步） |
| R6a | 回信不漏：超出线程上限（`recruiting-checkin-mail.ts:30-31`）的回信也读到，读不到要在岗位聊天标出来（`complete:false` 现在只进日志）；退信和自动回复不用标题正则（`core/recruiting-reply-sorting.ts:24-35`），交给模型读，代码只认结构化的退信信号；别的地址来的回信和退信也收（附录 6 D8）。分工：R6a 只管读全和标出；第 8 步加 Gmail `historyId` 增量读、负责送达，R6a 的检查留作兜底扫描 | E 表里步为 R6a 的各行（E34、E36）；回归：`candidate-conversation` | 只对新一次检查生效；回滚 = revert | 可以开始 |
| R6b | 回信马上进岗位会话（Pi `followUp`），并入第 8 步 | 见第 8 步 | 同第 8 步 | 并入第 8 步 |
| R7 | 第 7 节里归到 R7 的附录 21 各行：每行一个小 PR 或几行同一原因一个 PR；还有第 0 节的“一次性邮件” | E 表里步为 R7 的各行（E39–E43、E46）；`one-off-email`（一次性邮件） | 按行 | 可以开始（按行；E40 先在 staging 验 #1940；E46 的边界等第 6 节） |
| 1 | 删死代码：tool-loop、runtime-stream、reply-suggestion；`core/recruiting-candidates.ts:17-43` 两个没人用的常量（原“候选人语言”）；旧运行路径的遗留（附录 1 行 10）；退役任务和信号（附录 4 行 10）；队列指标查已不存在的任务名（附录 4 行 9） | grep 证明没有调用者；tsc；全部单测 | 无；回滚 = revert | 本地已写好（其余几项加进同一 PR 前先 grep） |
| 2a | 删群聊评判、自动复查（staging 上没有数据）；自动复查升级成“要问人”的那条分支一起删（附录 15） | 生产只读查询（经发布线程）结果为 0 才删；全部单测 | 有数据就先停写、再删；回滚 = revert | 待做 |
| 2b | 删 `PiAgentRuntime`、`pi-session`、`pi-image-context`（依赖 0 和 2a） | grep 没有构造点；评测仍跑通 | 无；回滚 = revert | 待做 |
| 3 | 模型只一套：删备用链设置和快模型路由；不在价格表里的模型拒绝或按最高价计；花费上限和记账读同一个数（附录 3 行 16）；定时任务选的模型生效（行 9）；设置里换模型下一次请求就生效（`lane.setModel`，行 10） | 单测：未知模型的价格；单测：定时任务的模型被用上；staging 用量记录和 Pi 账本对一次 | 生产只读查询备用模型设置；有数据就一次性转成单一设置；回滚 = revert | 待做 |
| 4a | 招聘上下文只建一次（岗位上下文、历史窗口缓存） | 单测：同一会话第二次运行不再加岗位上下文消息；旅程 five-asks-one-role、requirement-change-mid-search | `seedSession` 保留（staging 14 万线程还没有会话）；只对新一轮生效；回滚 = revert | 待做 |
| 4b | 通用上下文只建一次：记忆索引（`MEMORY.md` 头部）和运行类型走 `before_run`；每轮的“有变化”通知删掉；会话拿着时配置也按运行更新（附录 1 行 6）；压缩只给一套格式（行 7）；代码写给模型的文字只写事实（26 处，含清掉的工具结果占位，行 12；附录 6 D13；附录 2 行 10 批准路径上的几处） | E 表里步为 4b 的行（E37）；单测：`before_run` 把记忆头部放进运行输入；旅程 memory-signature（运行一开始就用到记忆）、what-happened-since-yesterday、switch-language-midway | 同上 | 前半已做（`run-facts.ts`：`before_run` 带运行类型和 `MEMORY.md` 头部，招聘方另带屏幕语言和等待中的确认卡）；其余待做 |
| 12a | 收窄（在 5a 和 6 之前）：“Connect an app”只留 Gmail、Google 日历，去掉公共目录搜索和安装（`IntegrationSetup.tsx:280-360`，`router.ts:4993,5012`）；`request_connection` 只接受 Gmail、Google 日历（`builtin-tools.ts:427-429` 现在是自由文本）；招聘 agent 去掉 `shell`、`write_file`、`allow_computer_site` 和技能“Work with data using code”（`recruiting-defaults.ts:25-51`）；“Write or improve a skill”、定时任务编辑器、审批规则编辑器只给部署所有者（维护者之前的选择）；根因：招聘方账号里的非招聘 bot 拿到全部内置工具（`recruitingAgentScope` 在 `recruiting-defaults.ts:349-361` 返回 undefined），改成拿招聘基础工具；API 路由加所有者门（附录 20 §4 第 1 条） | 单测：非招聘 bot 的工具清单里没有 delete\_bot、shell、add\_mcp\_server；单测：非所有者调这些路由被拒；单测：`request_connection` 拒绝别的服务；旅程 every-page-tour（只看到 Gmail、Google 日历）；要加旅程 `import-candidates-csv`（导入一个 CSV 候选人名单：没有 shell 也能导入）；生产只读查询非所有者建的 bot/空间数 | 已有的非招聘 bot 不删，只是工具收窄、招聘方看不到；已连的别的服务怎么办见第 6 节；回滚 = revert | 待做，已同意（Cal.com 不做，维护者 11-29 15:44 定：从 `FEATURED_APPS` 和约面指令里去掉） |
| 5a | 保留的内置工具（`read_file`、`list_files`、`attach_file`、`memory`、`web_*`、`ask_user` 等）直接作为 Pi 工具；shell / write\_file 不搬（第 12a 步已拿掉） | tsc + 单测；旅程 jd-upload-pdf | 工具名不变，开着的卡和排队输入照旧对上；回滚 = revert | 等第 12a 步 |
| 5b | 招聘工具直接作为 Pi 工具；会出卡的（约面、活动发送、回信）在 execute 里直接调 R1 的发送接口模块（确认调用点只搬这一次）；同时引入带账号范围的数据句柄，但这一步还开在特权连接上（切角色在第 11b 步）。参数形状：`recruiting_role` 的 criteria、`recruiting_scheduling` 的 open\_questions、`recruiting_candidates` 的 operation 反复校验失败，搬的时候先读 staging 上这三个工具的校验失败原文，按原因改 schema 和字段说明（让模型一次写对），不在 executor 里二次校验 | 单测；旅程 five-asks-one-role、feedback-on-some-people；testkit 离线 eval（`packages/testkit/src/evals/`）每个工具一例：典型请求下第一次调用就过校验；staging 读每个工具的校验失败数，部署前一周和部署后一周对比（经发布线程），写进 PR | 工具名不变，开着的卡和排队输入照旧对上；回滚 = revert | 等 R1 |
| 5c | 连接器工具直接作为 Pi 工具；对外发送的在 execute 里直接调 R1 的模块，最后一个出卡工具搬走后删 executor 的 `requestApproval`；`reply_to_email` 的 body / reply\_to\_uuid 校验失败按 5b 同样的做法改 | 单测；旅程 send-through-blip、calendar-not-connected；`reply_to_email` 的离线 eval 一例和 staging 前后对比（同 5b） | 批准发送的搬运和整对话重放已在 R1 删掉、切换在 R1 做过，这一步只搬调用点；工具名不变，开着的卡照旧对上；回滚 = revert | 等 R1、5b |
| 6 | 护栏进 `before_tool`：花费、隔离（发送确认不在这里，它在发送接口模块里、由工具的 execute 调用，见上面的顺序）；“不提供应商名”在源头（第 14e、14f 步），不在 `before_tool`；内部操作不再要卡（`action-approval.ts:29-40` 名单，P17：内部操作不要批准）；“对外发送”是发送接口里的一个结构化名单，任何不在内部名单里的连接器写操作都算对外发送、照旧出卡（`connectorToolRequiresApproval` 的保守默认留给它）；附录 7 判为 CHECKPOINT、R1 / R4 / 第 2a 步没处理的在这里删：R6（岗位只能改自己的活动，附录判为可留可删，PR 里写理由）、R11（内部内置工具的批准）、R13 / C10（内部记录的卡片变体）、R17 的 CRM 部分（改 CRM 前要先读）、R23（`firstRoundPending` 由代码推导阶段） | guardrails 单测；单测：一个未知连接器的写操作仍出卡；单测：memory 写入、保存候选人不出卡；旅程 deny-then-change-and-send、stop-after-approve、batch-send-own-roles；R1、R4 删掉的拦截各有 E 表里的旅程守着 | 部署前生产只读查询等待中的审批卡数；这些卡在新代码下照旧能答；回滚 = revert | 等第 12a、5c 步和 R1 |
| 8 | 后台活（搜索、回信、定时）都是 graphile 任务，结束时 followUp 一次（wakeKey 去重）；回信进会话（R6b）；用 Gmail `historyId` 增量读；会话不再占着任务槽等长工具（附录 4 行 7）；停止搜索调 R2 写的同一个 Exa cancel 函数；剩余时间来自任务本身，不因重新等待而倒回。先读 Pi 的实验内核 `./experimental/pico3`（`harness/pico3/kinds/job.d.ts`：进程任务，带 `every` / `notBefore`）再写我们的后台任务代码，用不用写进 PR | E 表里步为 8 的各行（E35、E44）；旅程 candidate-conversation；单测：任务结束只送一次；staging 读任务积压 | 在跑的搜索让它跑完，旧等待路径保留到积压为 0 再删。任务自己把找到的人存进岗位表，存储和代码版本无关，所以回滚不丢已付费的结果；回滚后新名字的任务留在队列里（graphile 只跑注册过的任务），重新部署后再跑；回滚 = revert | 等 R2 |
| 9 | 一个记忆工具（`memory-tools.ts` 现 415 行：删只为审批服务的 `memoryCallReadsOnly`、`describeMemoryWrite` 和旧语义记忆的选择，目标 ≤300）；待办随会话走（附录 11 D4）；skill 是文件，名字改成 `[a-z0-9-]+` 并和文件夹同名（附录 1 行 11）；强制的 `/Name` 用 Pi `lane.skill`（行 4）；压缩后重附读过的 skill 正文（行 8）；每个 agent 自己的工具列表，系统提示只写自己的工具；工具搜索先量每个 agent 的定义大小，需要再做 | 单测：每个 agent 的工具清单（四个招聘 agent 和主聊天各一份），系统提示只出现自己的工具；单测：skill 名合 Pi 规范且和文件夹同名（名 ≤64、描述 ≤1024）；testkit 离线评测：一个会压缩的长对话，压缩后 skill 正文还在；旅程 candidate-question-memory、template-then-send（Outreach）、schedule-interview（Scheduling） | 记忆文件不动；教会的 skill 在 staging 为空，生产只读查询后再删；回滚 = revert | 待做 |
| 10 | 删迁移遗留：两个记忆库只留一个、死列和死表（附录 11 类 F：D13、D14）。`seedSession` 要等房间补读替换后才能删；bootstrap 回填游标非空，保留；`browser_profiles` 先停写再删 | 每张表生产只读查询行数；“没有会话的线程数”降到 0 前不删 `seedSession` | 迁移前备份；不删就没有切换 | 待做 |
| 11a | RLS：第一小步经发布线程在 staging 配 actor 角色和 `ACTOR_DATABASE_URL`（现在没设，附录 19；`apps/api/src/env.ts:140-147` 读它），这是配置改动（P25）；然后每张用户表加策略（附录 11 D5 列的表），前后对比延迟（现在连接池等待 11% / 30%，附录 4 行 8 的池大小一起看） | account-isolation-checks 扩到新表；staging 延迟对比 | 策略可一键关；回滚 = 关策略 | 待做，已同意（第一小步等发布线程） |
| 11b | worker 跑工具时切到账号角色（用第 5b 步的句柄） | 隔离单测：别的账号读到 0 行；全部旅程照常 | 角色可切回；回滚 = 切回特权连接 | 待做，已同意 |
| 11c | 去掉特权连接；合法保留特权的只有：迁移、对账器的跨账号扫描、开户 bootstrap、计费汇总 | 生产只读查询没有跨账号行 | 保留清单之外的特权调用会报错，可临时加回；回滚 = revert | 待做，已同意 |
| 12b | 手机端（Expo）的开发者入口按所有者隐藏（Integrations 搜索、新建 bot/group/space、bot 设置、Computer、Archived bots，附录 20 §0.3）；Models、Voice 在第 6 节定之前不动，只做已定的部分 | Expo 应用现在没有自动检查：`mobile-first-look` 是网页在手机宽度下（`simulated-ui.mjs:52-58`，390×844），不是 Expo。保证靠第 12a 步的 API 所有者门（单测）；入口隐藏在 PR 里写明用 Expo 手动看过（CI 拍不到原生界面） | 回滚 = revert | 待做，已同意（Models、Voice 等第 6 节） |
| 12c | 删开发者功能的代码（约 13,800 行，附录 20 §3） | grep 没有调用者；tsc；全部单测；旅程 every-page-tour | 生产只读查询后再删表；回滚 = revert | 待做，已同意 |
| 13 | 单岗位体验：约面重复问、约错人、回信不汇报、一次性邮件变成搜人、额度没数字。并入第 J 行：要用的五条旅程（schedule-interview、candidate-conversation、role-books-interview、one-off-email、first-words-zh）都已在 stage 上，不再加数据，没有自己的 PR；每条在 stage 上的首次失败记录和原因（模型、指令还是代码）贴在修它的那一步的 PR 里：R4（约面两项）、R1 ⑨ 和 R6a（回信）、R7（一次性邮件）、R5（额度） | 见 R1、R4、R5、R6a、R7 | 无 | 并入第 J 行 |
| 14a | 发送（一个 PR）：按收件人查发送记录，不设 500 条（`own-mailbox-sends.ts:76`）；回信地址小写比较（`mail-reply.ts:302,321`）；不再联系用 Instantly 封锁名单（`outreach-stops.ts:228` 现在是删人）；新建活动带退订头（附录 6 D11） | 单测各一个（先红后绿）；旅程 batch-send-own-roles、candidate-conversation、mailbox-one-off-sends | 已有记录读法不变；回滚 = revert | 待做 |
| 14b | 搜索（一个 PR）：完整排除名单（`recruiting-research.ts:310,428`）；“轮前列过谁”不再用正则抠聊天文字（`recruiting-round-check.ts:281`），改用已展示记录；续搜带 `previousRunId`；创建时带 `metadata`；结果里带 `stopReason` 和花费；自动保存失败要写进结果（附录 5 行 6）；删快搜残留（`mcp-connector.ts:714,799`，`recruiting-bootstrap.ts:50-60`）；skill 不教搜索怎么搜（`recruiting-defaults.ts:369,388,404-409`，P1）；页面读取走 MCP 客户端（附录 5 行 18）；LinkedIn 不换路读（`web-provider-factory.ts:31-33`）；超时的找邮箱记下 enrichment id、下次不再付费（附录 6 D12） | E 表里步为 14b 的各行（E45、E48）；旅程 feedback-on-some-people、market-runs-dry | 只对新搜索生效；回滚 = revert | 待做 |
| 14c | Jev 判断（一个 PR）：全文判断（`recruiting-criteria-check.ts:17`）；没判到的人标“未检查”（`:19` 等）；四级、不写固定距离（`judge.ts:64,79`）；Jev 的语言检测保留，照旧单独请求（附录 5 行 12；维护者 11-29 15:45 定，是 P3“一人一个请求”的明确例外，任何一步都不删、不并）；保存要求后不自动重判，招聘方要求才重判（P3，行 3.2）；同时保存不丢判断（`:270-282`，和第 16 步类 E 一起） | E 表里步为 14c 的行（E47）；单测各一个；旅程 language-must-have、recheck-on-new-requirements、stressed-point-few-meet | 已有判断不改；回滚 = revert | 待做 |
| 14d | 一个数（一个 PR）：工具结果和服务器写的那行只留一个数（`recruiting-round-check.ts:132-149`，含 `fitNotShownYet` `:146`）；分数只显示原分（`match-score.ts:33-45`）；`countRecruitingPeopleFoundSince`（`recruiting-search-quality.ts:259`）第二个数删掉；界面的“N 人已加入”删掉（附录 16 行 27） | E 表里步为 14d 的行（E38）；单测：同一人第二次出现不改分数；旅程 feedback-on-some-people | 回滚 = revert | 待做 |
| 14e | 供应商名从源头去掉，文字和字段部分（维护者 11-29 14:34 定），来源：`contact-lookup.ts:28,35,39` 的 `provider` 字段（fullenrich / contactout / leadmagic）和 `:123-127` 的错误文字；`db/src/recruiting-bootstrap.ts:43,66` 的服务名（FullEnrich、Instantly）和 `:53` 的地址；`core/recruiting-defaults.ts:140` 的“不提供应商名”指令本身列了供应商名，`:489`、`:499` 写了 Cal.com；`builtin-tools.ts:429` 的 `request_connection` 说明举了 HubSpot、Instantly、Cal.com；供应商错误原文经工具结果和 `run.failed` 带过来（附录 3 行 6、附录 15）；网页上活动名、来源名这类记录字段改用服务记录的中性标签 | 单测：逐个招聘 agent 读结构化工具目录（说明、参数 schema）和固定的结果、错误文字，里面没有供应商名单里的词（读目录和结果，不读 Kruit 的回复）；判题目标：像 `first-words-zh` 那样，在 `first-words-zh`、`find-email-lookup` 的 goals 里加一条“回复里没有供应商名”，由判题读，不在代码里读 Kruit 的字（P9） | 回滚 = revert | 待做 |
| 14f | 供应商名从源头去掉，工具名部分，再删回复改写。工具名：模型看到的名字在建 Pi 工具的目录里换成中性名（名字在 PR 里定），存储的名字不变：`ExternalEffect.kind`（`own-mailbox-sends.ts:73`、`:100` 按 `__send_message` 等结尾匹配）、`approvalReplayEffectToolName`（`executor.ts:1262`，R1 之后还在的话）、等着的卡和已批准的 effect 都按存储名记，所以不受影响；目录里一张对照表（中性名 ↔ `mcp__<slug>__<tool>`，`mcp-connector.ts:474,552,1139`；`web_search_exa` 这类名字），Pi 工具用中性名注册，执行时用存储名写 effect；指令里的工具组名 “instantly”（`recruiting-defaults.ts:477,493`）同一 PR 改。然后删 `core/src/vendor-names.ts` 里改写文字的部分：`hideVendorNames`、`createVendorNameStream`、`hideVendorBlocks` 和它们在 `run-projection.ts:430,560`、`executor.ts:1609`、`live-work.ts:216,621`、`api/thread-message-pages.ts:72` 和网页的调用。留：`isVendorUrl`（按链接主机过滤资料里的链接）、`vendorNeutralServiceName`、`isVendorService`、`recruiterConnectBlock`（连接卡的标签和页面上不显示平台服务，按服务记录判断） | 单测：逐个招聘 agent 读工具目录里的名字，没有供应商名；单测：旧名的工具调用解析到同一个工具、写的 effect 用存储名；14e 的判题目标照旧 | Pi 会话历史里有旧名的工具调用：过渡期目录同时接受旧名（解析到同一个工具）；生产只读查询还在用旧名的开着的会话数，为 0（或这些会话都已压缩）后在同一步的后续 PR 里删旧名，不留两套（P10）；回滚 = revert | 等 R1、第 5c 步 |
| 15a | 轮询（自己一个 PR，不和 W1c 混）：抽屉 3 秒、估时 30 秒、定时任务历史、电脑文件、额度提示、手机端自己的订阅和轮询（附录 4 行 12–13，附录 16 行 21、23）；重连只按游标续收（附录 4 行 11） | web e2e 截图；旅程 mobile-first-look | 回滚 = revert | 待做 |
| 15b | 卡片状态只由服务端写（附录 16 行 16）；校准投票跟着那次调用，不按位置猜（行 17）；看人和投票的按钮用人话（行 4.4） | E 表里步为 15b 的行（E32）；web e2e 截图 | 回滚 = revert | 等 R1 |
| 15c | 一个发送函数，路由归服务端（附录 16 行 18、19、22）；删没人读的 `interrupt`（行 20） | web e2e 截图；旅程 change-mind-mid-run、agent-mentions | 回滚 = revert | 待做 |
| 15e | 账号级一个流，由数据层发（附录 16 行 24–26）；断线不丢进度（附录 4 行 14） | web e2e 截图；旅程 progress-and-where | 回滚 = revert | 等第 8 步 |
| 15f | 界面表改成 Pi 记录的单向投影（附录 16 行 15，附录 11 类 A：D1、D2） | web e2e 截图；单测：投影可重放 | 投影可重建；回滚 = revert | 最后 |
| 16 | 数据：一件事只存一处（附录 11 类 D）；判断列和只写一次的分数（类 E，会改行为，方案等维护者定，见第 6 节）；缓存回到客户端（类 G：D15、D16） | 迁移先在 staging 跑；类 E：一个岗位的名单在 staging 上改前改后对比，贴进 PR；生产只读查询行数对得上 | 一次性迁移，迁移前备份；回滚 = 反向迁移 | 待做（E 等第 6 节） |
| 17 | 第一批十个人一分钟内：`recruiting-latency.mjs` / `first10-suite.mjs` 加 60 秒断言 | 连过两次才拦发布 | 无 | 等第 8 步 |

预计删掉约 2.9 万行（按列出的行号加总，没有实际删一遍验证），另有第 12c 步约 13,800 行。交接线程的 PR A（#1940）和 PR B（#1947）已合进 stage（未部署），第 5–8 步不再等它们。

## 5b 每个能力只有一个接口

维护者 11-29 14:11：每个操作做完都要可靠，不能反复出问题。做法：每个能力只留一个接口，所有调用都过它，规则写在接口里；修一次，所有地方都生效。每个接口配一个回归测试，接口一改就会跑。上面每一步的做法都是：把这个能力收到它的接口后面，删掉旁路，加上或扩展它的回归测试。

| 能力 | 唯一接口 | 现在有几条路 | 接口保证什么 | 回归测试 | 照抄的参考设计 |
| --- | --- | --- | --- | --- | --- |
| 数据读写 | 一个按账号限定的数据访问层（`db/src/actor-db.ts` 扩成唯一入口）+ 每张用户表 RLS | API 有时走（staging 上没配，等于没走）、worker 从不走；39 张表有 RLS | 所有查询都带当前账号；没有特权连接给工具用 | `account-isolation-checks.mjs`（已有）扩到新表；单测：别的账号读到 0 行 | Supabase RLS + Prisma 官方 RLS 示例（按事务设身份）；我们的 `withDatabaseActor`/`createActorDb` 已更严，只是 worker 没用 |
| 对外发送 | 一个发送接口：收件人+内容+时间 → 确认卡（或招聘方在这张卡下打字、由模型带“由这条消息确认”；或 lane 已往前走时的按键，由模型带“由这次按键确认”）→ 幂等键 → 结果（已发/排队/未知），结果就是那次发送调用的结果；由每个对外发送工具的 execute 调用（R1 建，5b/5c 搬一次）；Gmail、Instantly、日历邀请都是它下面的实现；“对外发送”是一个结构化名单，不在内部名单里的连接器写操作都算 | `own-mailbox-sends.ts`、`product-sends.ts`、`mcp-connector.ts` 各有一套 | 没有本人确认不发；一次确认只用一次，只在那条消息或那一按开的运行（或它被引进的那次正在跑的运行）里有效；同一键不发第二次；结果未知时照实说；批准的发送不在别的运行里悄悄执行 | E 表 R1、R4 各行的旅程（含 deny-then-change-and-send、did-you-really-send、send-through-blip 和 R1 要加的三条反例）；单测：未知连接器写操作出卡；R1 ⑨ 的三种状态单测 | Nylas/Stripe `Idempotency-Key`；落在现有 `ExternalEffect`：建卡 → 一次批准只消费一次 → 已发/失败/未知；不抄 OpenAI `alwaysApprove`（P17） |
| 外部事件进会话 | 只有 Pi `steer`/`followUp`（经 `db/src/session-inputs.ts`）：候选人回信、搜索完成、定时都走它；卡片回答走下一行 | 唤醒提示、伴随消息、轮询各自送 | 每个事件只送一次、送进对应岗位的会话 | 旅程 candidate-conversation、steer-while-searching、change-mind-mid-run | Pi `steer`/`followUp` + Workloop 收件箱（附录 17） |
| 工具结果 | 一种形状 `{content, details, isError}`，错误由 `after_tool` 钩子统一标（#1945） | 有的错误当成功结果返回、有的在 executor 里另拦 | 失败一定以错误结果到模型；结果只写事实 | `agent-session/guardrails` 单测（#1945 已加） | MCP `CallToolResult.isError`、Anthropic `tool_result.is_error`、Pi `AgentToolResult` |
| 提问和卡片 | 一个提问工具：调用后 `terminate: true` 结束这一轮；回答（点或打字）就是暂停那次调用的结果：`session-host.ts:209-383` 把 lane 退回那次调用、换掉占位结果（我们的代码，Pi 没有这个接口）；打字由模型读，需要时给这张卡结构化的回答；对话已经往前走了才当一条普通消息 | 前端自己算哪张能点、服务端多处拒答 | 每个回答都被接收；卡片状态只由服务端写 | `card-e2e.mjs`（单独脚本）+ E 表 R1 各行的旅程；单测：`session-host` 的答案拼接 | 问题照 Claude Code `AskUserQuestion`（1–4 问、2–4 选项、标题 ≤12 字），回答就是那次调用的结果；回答形状照 MCP `ElicitResult`（accept/decline/cancel） |
| 后台任务 | Graphile 任务 + `jobKey`，结束时一次 followUp；等待只有一种 `wait{job_ids}` | 4 种等待、多套卡住检测 | 任务不重复、不丢；关机等完或交还；结果先存再通知 | worker 单测（`adapter-kit/background-jobs`）+ 旅程 long-search-finishes、stop-while-searching | graphile `JobHelpers`（`abortSignal`，至少一次执行，不幂等的事靠幂等键）；Workloop `wait{job_ids}`；Pi pico3 job 先读（第 8 步） |
| 模型调用 | Pi `setModel` + 每轮备用模型 | 备用链、快模型路由、额度重试各一套 | 一个地方决定用哪个模型、怎么重试 | `agent-session/harness-models` 单测 | Claude Code 备用规则：只在过载/不可用/不可重试的服务端错误时换，最多 3 个、只管这一轮；Pi `Models` 即提供方注册表（同 Vercel `createProviderRegistry`） |
| 找人 | 一次 Exa 深度搜索调用：招聘方的话 + 完整排除名单 → 带分数的人 | 固定角度、快搜索、两套搜索工具 | 每轮都带完整排除名单；第一个分数不变 | 旅程 feedback-on-some-people、requirement-change-mid-search、market-runs-dry | Exa agent API：create / get / cancel / `previousRunId`（附录 17） |
| 人选和计数 | 候选人表是唯一来源：一个人一行、一个分数、一个判断；计数只从这里算 | 判断要从三处拼；多条出现记录各带分数；前端另算“新增 N 人” | 一个数（P5）；列表零重复（按 LinkedIn） | 单测：同一人第二次出现不改分数 + 旅程 five-asks-one-role | Greenhouse 的拆法（人 和 人×岗位 分开）；出现记录是投影；唯一的数 = 已展示 − 被拒；不抄 Scorecard 的总推荐（P2） |
| 前端读 | 一个投影（从 Pi 记录单向生成，带序号）+ 一个订阅（`core/src/thread-subscription.ts`）+ 一个账号级流 | 三个输入框三种发法、手机端每 1.5 秒重读、侧栏 15 秒轮询 | 页面和模型看到同一份记录；发送按 nonce 去重 | web e2e 截图 + 旅程 mobile-first-look、every-page-tour | oRPC 事件流带 `lastEventId`（比 Supabase Postgres Changes 强，后者没有补发保证） |
| 记忆 | 一个记忆工具（读/写/删），文件就是记忆 | 一个 memory 工具但说明不实（说每次加载、其实没有）+ 模型看不到的待办 + 旧语义记忆 | 写进去下次就读得到 | 旅程 candidate-question-memory、memory-signature | Anthropic memory 工具命令集；保留 `expectedRevision`（多 bot 同写）；`search` 由评测决定；`MEMORY.md` 头部经 `before_run` 放入 |
| skill 和指令 | Pi `loadSkills`，SKILL.md 文件，按 Agent Skills 规范（名 `[a-z0-9-]+` 且和文件夹同名，≤64；描述 ≤1024）；正文由模型用 `read_file` 打开 `<location>` | 自建解析器、两套 skill 系统、正则选 skill | 一个 skill 在这里能用，在 Pi 也能用 | Pi 加载单测（规范） | Agent Skills 规范（agentskills.io）+ Pi `loadSkills`/`formatSkillsForSystemPrompt` |
| 不提供应商名 | 工具目录和工具结果里本来就没有供应商名（第 14e、14f 步）；存储的工具名不变，只换模型看到的名字 | 源头有名字，回复再用正则改写 | 招聘 agent 收到的工具名、说明、结果和错误里没有供应商名 | 单测：读结构化工具目录和固定结果；判题目标（`first-words-zh`、`find-email-lookup`） | Claude Code / MCP：工具说明就是模型看到的全部，所以从说明里去掉 |

参考设计的原文、接口形状和对应关系见附录 18（§5 的卡片部分已被本节取代，见附录开头的更正）。回归测试里列的旅程都在 `infra/acceptance/simulated-journeys.mjs`（stage 65b89e8）里已有，第 5 节标“要加”的除外；`card-e2e` 是单独的脚本 `infra/acceptance/card-e2e.mjs`，不是旅程；单测写在对应包里已有的测试文件中。

## 5c 我们自己写、照抄参考的部分

Workloop 只是一份产品需求文档（`docs/handoff/2026-10-23/workloop-prd-zh.md`），不是我们装的依赖。Pi 0.87.1 自带：循环、钩子、会话和恢复、压缩（`harness/compaction`）、skill 加载（`loadSkills`）、会话搜索（`dist/search`）、bash/read/write/edit 四个工具，还有一个实验内核 `./experimental/pico3`（`harness/pico3`，含 job、task 和定时）。写下面的后台任务和交接代码前先读 pico3，用不用写进那一步的 PR（P8）。下面这些都是我们自己的代码，只是照抄参考做法。每项归一个包，有行数上限，超了就说明在自建。

| 我们的代码 | 照抄 | 归哪个包 | 行数上限 |
| --- | --- | --- | --- |
| 卡片回答拼接：回答就是暂停那次调用的结果（`session-host.ts:209-383`，现约 175 行） | Claude Code `AskUserQuestion` / 权限提示；OpenAI Agents SDK approve 后恢复 | adapters/agent-session/session-host.ts | ≤200 |
| 提问卡（ask\_user） | Claude Code `AskUserQuestion` | adapters/agent-session | ≤150 |
| 交接、等待、停止、子任务（delegate\_work / wait\_for\_work / stop\_work / child jobs） | Workloop PRD 的 agent / wait / job\_cancel；Claude Code Agent；先读 Pi pico3 task | adapters（交接线程负责） | ≤400 |
| 定时任务（schedule\_\*） | Claude Code 定时任务；cron | adapters/schedule-tools.ts（现 771） | ≤300（招聘 agent 留不留待定，见第 6 节；定之前不动） |
| 记忆工具 | Anthropic memory 工具 `memory_20250818` | adapters/memory-tools.ts（现 415，第 9 步删审批辅助和旧记忆选择） | ≤300 |
| 工具搜索 | Claude Code MCP 工具搜索 | adapters/agent-session/tool-search.ts | ≤250（第 9 步先量每个 agent 的定义大小，需要才做） |
| 后台任务和结束时 followUp | graphile-worker + Workloop PRD §1.6；先读 Pi pico3 job | adapter-kit/background-jobs.ts | ≤300 |
| 崩溃恢复：交回和过期分开 | Workloop §1.11 RecoveryHandoff / RecoveryLoad；Pi `lane.resume` / `lane.abort` | adapters/agent-session + db/conversation-session.ts | ≤80 |
| 压缩后重新附上 skill 正文 | Claude Code（压缩后重附已读的 skill） | adapters/agent-session | ≤80 |
| 模型流首包/空闲超时 | Anthropic SDK / Claude Code 流超时 | adapters/agent-session/harness-models.ts | ≤120 |
| 每轮备用模型 | Claude Code `fallbackModel` 规则 | adapters/agent-session/harness-models.ts | ≤80 |
| 发送确认和发送结果（含“由这条消息 / 这次按键确认”的检查；R1 建，每个对外发送工具的 execute 调用） | OpenAI Agents SDK `needsApproval`；Stripe/Nylas 幂等键 | adapters（发送接口） | ≤300 |

## 6 还没定的

独立审阅五轮：第 1 轮 17 处必改，第 2 轮 9 处，第 3 轮 4 处，第 4 轮 1 处，第 5 轮就绪、0 处必改（[2026-11-29-pi-only-harness/reviews/](2026-11-29-pi-only-harness/reviews/)）。下面是只能由维护者定的事，其余每一步都能照着做。

审计全部收进来了（0–5c 节和 0–22 号附录）。staging 只读查询已跑（附录 19）。staging 主要是压测数据，所以“staging 上没人用”不等于生产上没人用：

* 每个删表或删功能的 PR 合并前，先在生产上做同样的只读查询（经发布线程），查不到就不删
* staging 上仍在用、不能删：`seedSession`（14 万个线程还没有会话）、bootstrap 回填（游标非空）
* staging 上为空：自动复查、团队聊天/Slack、教会的 skill、备用模型、第二套记忆、`agent_homes`
* `browser_profiles` 每个 bot 都写、没人读：先停写再删（第 10 步）
* 用量没记账（D3）在 staging 上确实发生：31 分钟 92 次，修在 W1f
* staging 没设 `ACTOR_DATABASE_URL`，RLS 在 staging 上根本没生效；第 11a 步的第一小步要发布线程配置

开发者功能（附录 20 §5）：

* 已定（维护者之前的选择）：write\_file 和“Write or improve a skill”、定时任务编辑器（Webhook/cron）、审批规则编辑器只给部署所有者（第 12a 步）
* 已定（维护者 11-29）：招聘 agent 的 shell / 沙箱 / allow\_computer\_site 拿掉，技能“Work with data using code”跟着走；CSV 导入要有新旅程证明不靠 shell（第 12a 步，`import-candidates-csv`）
* 待定：招聘方能不能自带模型和语音（附录 20 倾向只给所有者；现在手机端人人可用；定之前第 12b 步不动 Models、Voice）
* 待定：招聘 agent 的 `schedule_*` 工具留不留（编辑器已定只给所有者；“每天找人/提醒”这类岗位定时是否保留）
* 已定（维护者 11-29 15:44）：Cal.com 不做，约面只用 Google 日历；第 12a 步从连接列表、`FEATURED_APPS` 和约面指令里去掉 Cal.com
* 已定（维护者 11-29 15:45）：Jev 的语言检测保留（`judge.ts` 的 `language`，`recruiting-criteria-check.ts:185-207`），照旧单独请求，是 P3 的明确例外；第 14c 步和其他任何一步都不删、不并。第 14c 步去掉截断时，语言检测的输入也用完整资料
* 待定：招聘方已经连上的别的服务（第 12a 步收窄后）怎么办：先经发布线程查生产上的数量，再由维护者定保留、隐藏还是断开

旅程（附录 22）：

* 按规则定（不用再问）：`infra/acceptance/card-deadlines.mjs` 现在要求每张等待中的卡显示 24 小时期限；R1 去掉等待卡的作废，所以这个检查在 R1 的 PR 里一起改
* 按规则定（不用再问）：现有门禁旅程 `jd-zh-must-have`、`jd-opens-role-en`、`jd-upload-pdf` 从 JD 开岗位，开岗位现在会直接开始付费搜索，所以改成 `paid`（开始付费搜索的旅程是付费测试，P19、P23），在第 J2 行的 PR 里改：它们离开门禁的免费运行，之后在付费批次里跑

发送和花费（P17、P19）：

* 已定（维护者 11-29 15:44）：“Send now”把一封已确认、排队的信改到现在发，招聘方在一张卡上确认一次（P17），之后不再出卡；R4 照此做
* 花费上限的规则有出处：P19（“新花费先问”：到上限时付费的事停下，免费的照常继续），写在 R5；P6 禁止的是问要不要放宽要求、自己停下来问，不是越过护栏的新花费前先问。待定的是维护者的数：上限按一次运行算还是按一次“找 N”请求算、数字多少（P19，记在项目记忆）
* 花费上限现在的事实（stage 65b89e8）：代码里只有按一次运行的上限，5 美元或 120 分钟（`core/run-state.ts:121`），钱只从模型用量事件累计（`guardrails.ts` 的 `usage`）；Exa 搜索和找邮箱的费用看来不在里面（未在 staging 核实）；没有按岗位、按天、按账号的上限，“付费搜索每天 10 美元”只是测试规矩。R5 要定的数包括 Exa 和找邮箱算不算进上限

其他：

* “Kruit 自己挑谁展示、留下 N 个没展示”（附录 21 A2.3，E46）是 P2/P3 的边界，维护者定（P12）
* 第 16 步类 E（判断列和只写一次的分数）会改行为，方案先给维护者看、等同意（P12）
* 附录 5 行 19：companion 仓库 headhunter-agent 里有自己的打分公式，rakazo 不调用它；不在本计划，要不要删由那个仓库定
* 附录 21 有 33 处“未核实”。没核实的主要是：手机端的卡和停止、站内推送的岗位名、邮件语言、停止后供应商侧搜索和已确认的发送是否取消、记忆页、Routines 页里的夜间整理、版本冲突后的按钮、归档时模型的反问。处理：每条在它所在步的旅程里核实，旅程跑过就在 `22-recruiter-expectations.md` 那一行写“已核实”；手机端（Expo）的卡和停止没有自动检查，在第 12b 步的手动检查里一起看并写明

## 7 每条发现归到哪一步

附录 21 里标 OK 的行不用改，不列。附录 21 那张表的 E、步和旅程都取自第 5 节的 E 表，这里只是按附录的行排一遍；两处不一样时以第 5 节为准。

### 第 0 节的缺口

| 缺口 | 步 |
| --- | --- |
| 模型调用 | W1d、3 |
| 工具出错 | W1a（已合） |
| 发信结果、回信串线 | W1b（已合） |
| 约面试 | R4（旅程已在 stage） |
| 回信汇报 | R1 ⑨、R6a |
| 一次性邮件 | R7 |
| 工具参数形状 | 5b、5c |
| 额度问题 | R5 |
| 批准后重放 | R1 ⑨（含切换） |
| 花费计数 | 3 |
| 用量漏记 | W1f |
| 首封邮件重复 | R4 |
| 已发过邮件的检查、回信地址大小写、不再联系 | 14a（按钮在 R4） |
| 分数换算、一个数 | 14d |
| 候选人语言 | 1（死代码） |
| 打开 LinkedIn 页面、排除名单 | 14b |
| 内部操作要批准 | 12a，然后 6 |
| 停止搜索、停止 | R2 |
| 回信送达、搜索时插话 | 8 |
| 上下文 | 4a、4b、9 |
| 文字指挥模型 | 4b、9 |
| 信息被卡住 | R1、R4、6 |
| 队列重试、部署关机 | W1c |
| 崩溃恢复 | W1e |
| 交接 | 交接线程（#1940、#1947 已合，部署后验证） |
| 前端同步 | 15a–15f |
| Jev 判断 | 14c |
| 供应商名 | 14e、14f |
| 开发者功能 | 12a、12b、12c |
| 数据隔离没生效 | 11a–11c |
| 评测 | 0 |
| 自建 harness | 1–10 |

### 附录 1 上下文、记忆、skill

| 行 | 一句 | 步 |
| --- | --- | --- |
| 1 | 运行开始时没有记忆 | 4b |
| 2 | 没有日期 | 已由 #1941 做完 |
| 3 | 不知道是哪种运行 | 4b |
| 4 | 强制的 `/Name` skill 没展开 | 9（用 Pi `lane.skill`） |
| 5 | 运行开始时没有岗位上下文 | 4a |
| 6 | 会话拿着时提示、工具、skill 冻住 | 4b |
| 7 | 压缩给了两套格式 | 4b |
| 8 | 压缩后 skill 正文丢失 | 9 |
| 9 | 岗位负责人看不到队友贴的名单 | 交接线程 #1940（结果送回交给它的人），部署后用 feedback-on-some-people 验；没好就进 4a |
| 10 | 旧运行路径遗留 | 1 |
| 11 | skill 名不合规范 | 9 |
| 12 | 清掉的工具结果占位在指挥模型 | 4b |

### 附录 2 工具和批准

| 行 | 一句 | 步 |
| --- | --- | --- |
| 1 | 返回的错误没标 isError | W1a（#1945 已合） |
| 2 | 一次拒绝两个错误标记 | W1a（#1945 删了 executor 里第二处所有者拦截，`BLOCKED_TOOL_REFUSAL` 在 65b89e8 上已不在 executor.ts；`core/action-approval.ts:449` 定义、`agent-session/tool-gate.ts:83` 用的那一处是该留的拒绝）；批准调用的结果同样经 after\_tool 标，R1 的单测确认 |
| 3 | lane 往前走了，批准的发送照样执行、输出拼进用户消息 | R1 ⑨(b) |
| 4 | 另一轮在跑时按批准，结果模型看不到 | R1 ⑨(c) |
| 5 | 混合批次里的卡不结束运行 | R1 ⑧（不改 Pi 规则），后果由 ⑨(b) 接住 |
| 6 | `mcp_approval` 卡的决定不回到 agent | R1 ⑨（第 12c 步先删掉 `mcp_register` 就不做） |
| 7 | 打字后连接卡被拦 | R1 ④（E3） |
| 8 | 同类审批自动拒 | R1 ④（E2） |
| 9 | 重放队列拒绝 | R1 ④ |
| 10 | 批准路径上的工具结果在指挥模型 | 4b |
| 11 | 回信批准的结果是固定句子 | R1 ⑨ |
| 12 | 外发以外的动作也要批准 | 12a，然后 6（P17：内部操作不要批准） |

### 附录 3 模型和停止

| 行 | 一句 | 步 |
| --- | --- | --- |
| 1 | 生产路径没有流超时 | W1d |
| 2 | 同模型重试太少 | W1d |
| 3 | 第一次错误就换备用 | W1d |
| 4 | 备用一直用到会话结束 | W1d |
| 5 | 半截或出错的回答当正式回复贴 | R2 |
| 6 | 运行失败的原文带供应商错误 | 14e（附录 15：界面已显示通用文字，原文仍在记录里） |
| 7 | 花费和时长上限 | R5 |
| 8 | 没有轮次上限 | 1 删死的 tool-loop；不另加上限：Pi 没有，循环由花费上限挡住（R5），评测里看到重复调用再加 |
| 9 | 定时任务选的模型被忽略 | 3 |
| 10 | 会话中途换模型不生效 | 3 |
| 11 | 停止时工具拿不到信号 | R2 |
| 12 | 被放弃的工具，模型读到的是普通失败 | R2 |
| 13 | 停止前后的消息被搁住 | R2 |
| 14 | 停止后模型不知道被停过 | R2 |
| 15 | 界面在 lane 停下前就清 | R2 |
| 16 | 两个花费来源 | 3 |

### 附录 4 队列和前端同步

| 行 | 一句 | 步 |
| --- | --- | --- |
| 1 | 扫描用 replace 清零重试 | W1c |
| 2 | 崩溃后续跑不防毒丸 | W1e |
| 3 | 收尾 20 秒，4 秒断连接 | W1c |
| 4 | graphile 关机信号没用上 | W1c |
| 5 | keepExisting 先读后写有竞态 | W1c |
| 6 | 唤醒让正在跑的驱动失去重试 | W1c |
| 7 | 会话占着任务槽等长工具 | 8 |
| 8 | 会话连接池比并发小 | 11a（和 RLS 延迟一起量） |
| 9 | 队列指标查已退役的任务 | 1 |
| 10 | 退役任务和信号的遗留 | 1 |
| 11 | 重连既补收又整页重读 | 15a |
| 12 | 抽屉对话轮询 | 15a |
| 13 | 估时轮询 | 15a |
| 14 | 重连丢掉进度 | 15e |

### 附录 5 搜索和约面

| 行 | 一句 | 步 |
| --- | --- | --- |
| 1 | 搜索阻塞工具调用最长 14 分钟 | 8 |
| 2 | 每分钟唤醒模型去轮询 | 8 |
| 3 | 停止不调 Exa stop / cancel | R2 |
| 4 | 创建时没带 metadata，掉线后找不回 | 14b |
| 5 | 结束原因和花费被丢掉 | 14b |
| 6 | 自动保存失败不写进结果 | 14b |
| 7 | 排除名单不完整 | 14b |
| 8 | 判断读截断的资料 | 14c |
| 9 | 有人没被判断也没标 | 14c |
| 10 | 同时保存丢判断 | 14c、16 |
| 11 | 五级和固定两小时距离 | 14c |
| 12 | 语言要求另发一个请求 | 保留（维护者 11-29 15:45：Jev 的语言检测保留；不归任何一步） |
| 13 | 工具结果里多个数 | 14d |
| 14 | 快搜残留 | 14b |
| 15 | 正则读 agent 自己的回复 | 14b |
| 16 | 反馈轮不带 previousRunId | 14b |
| 17 | skill 教搜索怎么搜 | 14b |
| 18 | 页面读取绕过 MCP 客户端 | 14b |
| 19 | companion 仓库自己的打分 | 不在本计划：rakazo 不调用，见第 6 节 |
| 20 | 约面要先读出那个空档 | R4 |
| 21 | Cal.com 批准后再拦 | R4 |
| 22 | 不确定的预约不核对 | R4 |
| 23 | 事件时间格式 | R4（先核实） |

### 附录 6 邮件和评测

| 行 | 一句 | 步 |
| --- | --- | --- |
| D1 | Gmail 发出后出错报“没发” | W1b（已合） |
| D2 | Instantly 发出后出错报“失败” | W1b（已合） |
| D3 | Gmail 回信标题 | W1b（已合） |
| D4 | Gmail References | W1b（已合） |
| D5 | 回信靠 5 分钟轮询 | 8 |
| D6 | 读回信的上限不报 | R6a |
| D7 | 正则判自动回复和退信 | R6a |
| D8 | 退信和别的地址来的回信被丢 | R6a |
| D9 | 运行中回信要等 | 8（R6b） |
| D10 | 不再联系是删人 | 14a |
| D11 | 没有退订头 | 14a |
| D12 | 超时的找邮箱再付一次钱 | 14b |
| D13 | 代码文字告诉模型怎么做 | 4b |
| D14 | 指令和 Route 2 矛盾 | R4 |
| D15 | 模拟器把产品错误算“没跑” | 0 |
| D16 | “过两次才挡”没有机制 | 0 |
| D17 | 离线评测不测 Kruit，intake 和 P14 相反 | 0 |
| D18 | check:standard 放过已有的正则、Eval 行不要结果 | 0 |

### 附录 11 数据存储

| 行 | 一句 | 步 |
| --- | --- | --- |
| D1 | 投影不能重放 | 15f |
| D2 | runs / tasks / attempts 记同一件事 | 15f |
| D3 | 用量悄悄漏记 | W1f |
| D4 | 待办模型写了看不到 | 9 |
| D5 | RLS 覆盖不全 | 11a–11c |
| D6 | 岗位要求存三份 | 16（类 D） |
| D7 | 事件表当证据台账 | 16（类 D） |
| D8 | 判断三个来源 | 16（类 E） |
| D9 | 一个人多个分数取最新 | 16（类 E） |
| D10 | 评审结果写进投影，评审表是死的 | 16（类 E） |
| D11 | 搜索原始数据两份 | 16（类 D） |
| D12 | 发信归属只在回执 JSON | 16（类 D） |
| D13 | 两个长期记忆库 | 10（类 F） |
| D14 | 没人写的列和表 | 10（类 F） |
| D15 | 进程内缓存和锁 | 16（类 G；`judgingRoles` 随 14c 和类 E） |
| D16 | 首页快照存在服务器 | 16（类 G） |

### 附录 16 前端连接

| 行 | 一句 | 步 |
| --- | --- | --- |
| 15 | 界面和模型读两份记录 | 15f |
| 16 | 卡能不能按由前端算 | 15b |
| 17 | 校准投票绑在最新一张卡 | 15b |
| 18 | 三个输入框三种路由 | 15c |
| 19 | 停靠的 Kruit 发消息不幂等 | 15c |
| 20 | `interrupt: true` 没人读 | 15c |
| 21 | 手机端自己一套订阅还轮询 | 15a |
| 22 | 本地回显按文字配对 | 15c |
| 23 | 其他轮询 | 15a |
| 24 | 侧栏轮询 | 15e |
| 25 | 账户页借主对话的流 | 15e |
| 26 | 刷新面板靠工具名清单 | 15e |
| 27 | 界面上的第二个人数 | 14d |

### 附录 21 招聘方视角

| 行 | 一句 | E | 步 | 旅程（第 5 节 E 表） |
| --- | --- | --- | --- | --- |
| 0.1、6.17 | 卡旁打“发吧”又来一张卡 | E1 | R1 | typed-yes-on-send-card；要加 typed-wait-on-send-card、typed-edit-on-send-card、unrelated-question-beside-card |
| 0.2、8.6、4.5、M9 | 碰到花费上限就停，报美元和 tool calls | E28 | R5 | big-ask-limits-honest |
| 0.5 | 隔离拒绝的话是内部话 | E33 | R5（工具结果只写事实在 4b） | plain-refusals |
| 2.2、A1.1 | 主聊天问进展只给“稍后” | E15 | R3a | whats-it-doing-now、progress-and-where |
| 2.3、6.16、6.20、M7 | 主聊天的卡、确认卡离开后没人叫我；提醒是英文 | E7 | R1 | card-waits-while-away；单测 |
| 2.6、9.1 | 连发两句，前一句悄悄被取消 | E40 | R7（先在 staging 验 #1940 的“steer 进开着的任务”） | two-asks-back-to-back |
| 2.6（等待部分） | 交出去以后不知道要等多久 | E16 | R3b | whats-it-doing-now |
| 2.7、M12 | 同一个问题两张卡 | E5 | R1（#1947 已合，验证） | role-card-once、two-asks-one-message |
| 2.8、8.8、岗位→主聊天交接 | 结果在主聊天再讲一遍 | E5 | R1（#1939、#1940 已合，验证） | role-card-once |
| 2.9 | 同名岗位第一次被拒 | E41 | R7 | role-housekeeping |
| 3.1 | 岗位页是系统词 | E29 | R5 | role-page-plain-words、every-page-tour |
| 3.2、M1 | 改要求后不说旧人重判没有 | E30 | R5（等 14c 的不自动重判） | requirement-change-old-people、recheck-on-new-requirements |
| 3.3 | 版本冲突只说保存不了 | E39 | R7 | role-page-plain-words |
| 3.4 | 归档要 force | E42 | R7 | role-housekeeping |
| 3.6 | 在主聊天改要求要绕一步 | E43 | R7 | requirement-from-main-chat |
| 4.1、8.2、A7.1 | 中途说话要等 14 分钟 | E44 | 8 | steer-while-searching |
| 4.1 | 倒计时到 0 又重来 | E44 | 8 | whats-it-doing-now、long-search-finishes |
| 4.2、4.6 | 多个数 | E38 | 14d | plain-round-one-count、five-asks-one-role |
| 4.4、A2.2 | “calibration”这个词；投票绑在最新一张卡 | E32 | 15b | plain-round-one-count、us-recruiter-feedback-round |
| 4.10、9.9 | 偶尔重复列出同一人 | E45 | 14b | us-recruiter-feedback-round、big-ask-split、steer-while-searching、large-account-pick-people |
| 5.3、M11 | 没有“别再联系”按钮 | E25 | R4 | do-not-contact-button |
| 6.2 | 路线 3 两张卡 | E24 | R4 | no-sender-next-step、team-has-no-email |
| 6.3、M13 | 缺发件人没有下一步（卡住） | E23 | R4 | no-sender-next-step、email-no-mailbox-zh、email-onboarded-no-mailbox |
| 6.4 | 打字后连接卡被拦（卡住） | E3 | R1 | connect-card-after-typing、first-timer-no-gmail |
| 6.5、A4.3、M10 | 发 20 人要点 20 次 | E19 | R4 | gmail-batch-one-card、batch-send-own-roles |
| 6.6、A4.1 | 超时后找邮箱再付钱 | E48 | 14b | email-lookup-reused、find-email-lookup |
| 6.7、9.3 | 批准后说别发可能照发 | E14 | R2 | stop-after-approve |
| 6.9、M6 | 晚上确认，第二天不知道发没发 | E17 | R3b | away-then-catch-up、what-happened-since-yesterday |
| 6.10（Send now） | Send now 又出卡 | E13 | R4 | pause-outreach、send-at-night |
| 6.10、A4.3、M5 | 停发要打字，没有暂停按钮 | E12 | R2 | pause-outreach |
| 6.11 | 说没发其实可能发了 | E26 | R4（代码在 W1b，已合） | send-during-blip-honest、did-you-really-send |
| 6.13、A6.1 | 不知道多久查一次回信 | E35 | 8（R6b） | away-then-catch-up、candidate-conversation |
| 6.14 | 真人回信被当自动回复 | E36 | R6a | away-then-catch-up |
| 6.15 | 回信漏读没提示（卡住） | E34 | R6a | candidate-long-conversation；夹具单测 |
| 6.18 | 答过的问题又来问 | E37 | 4b | candidate-question-memory |
| 7.4 | 说“周四”可能订错一天 | E21 | R4 | book-interview-one-confirm |
| 7.5、7.6 | 批准后 Cal.com 又拒；不知道订上没有 | E22 | R4 | book-interview-one-confirm、role-books-interview |
| 7.7、A5.2、M14 | 订一次面试要点两次 | E20 | R4 | book-interview-one-confirm、schedule-interview |
| 8.3 | 隔天按卡按钮死了 | E8 | R1（卡片状态由服务端写在 15b） | card-waits-while-away |
| 8.4 | 停止后打字不处理（卡住） | E10 | R2 | stop-button-then-type |
| 8.5、M8 | 停了不知道还有什么在跑 | E11 | R2 | stop-button-then-type、stop-while-searching |
| 9.4 | 卡过期后批准仍发 | E9 | R1 | 无旅程；单测 |
| 9.6 | 24 小时作废，提醒写 bot 名 | E7、E8 | R1 | card-waits-while-away |
| 9.7 | 同类审批自动拒（卡住） | E2 | R1 | typed-yes-on-send-card、deny-then-change-and-send |
| 9.8 | “必须先重放”的内部错 | E33 | R5（拒绝本身在 R1 ④ 删掉） | 无旅程（意图造不出来）；R1 单测证明不再出现 |
| 9.10、跳数上限交接行 | 只看到“没做”不说原因 | E33 | R5（交接线程 #1940 已改成按深度，部署后验证） | 无旅程；离线 eval（深度上限的结果） |
| 主聊天→岗位交接 | 交过去就没话，不知道等多久 | E16 | R3b（#1947 的岗位链接已说岗位在等什么，部署后验证） | whats-it-doing-now、progress-and-where |
| 交接行、Sourcer→Outreach、回信→Scheduling、A3.1、A3.2、A6.2、M15 | 看到 Sourcer、Main 这些名字 | E27 | R5 | no-helper-names、agent-mentions、every-page-tour |
| A1.2、A5.3 | 主聊天里说“写封邮件 / 约面 / 连 Gmail”要点进岗位 | E6 | R1 | role-card-once、calendar-not-connected |
| A2.1 | 开场和第一轮慢、数多 | E38、E44 | 14d（数）、8（等待）；首十人一分钟在 17 | plain-round-one-count、whats-it-doing-now；first-words-zh（回归） |
| A2.3 | “留下 N 个没展示”是 Kruit 自己挑 | E46（数的部分是 E38） | R7（边界等第 6 节）；数在 14d | stressed-point-few-meet |
| A2.5、M16 | 不知道记住了什么、怎么删 | E31 | R5 | what-you-remember |
| A4.4 | 回信卡离开后没提醒 | E7 | R1 | card-waits-while-away；单测 |
| A7.2 | 人多时有人没判也不标 | E47 | 14c | big-ask-limits-honest、verify-musthave-evidence-list |
| M2 | 撤销刚才在卡上的回答 | E4 | R1 | change-card-answer |
| M3 | 我的岗位在哪 | E18 | R3a | where-is-my-role、mobile-open-role-chat；Expo 手动 |
| M4 | 它现在在干什么 | E16 | R3b | whats-it-doing-now |
| M5 | 暂停外联 / 先别发 | E12 | R2 | pause-outreach |
