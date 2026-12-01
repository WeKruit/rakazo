# 招聘产品看板

招聘者目标是从一句交代到搜人、外联、候选人来信、客户提交和面试，始终能看到对的人、原件和实际结果。此板跟进产品需求和发布证据，原交接清单保留逐条历史。[状态机与分工](handoff-2026-11-30/bakeoff/recruiting-skills-router-plan.md) · [原交接清单](handoff-2026-11-30/row-owners.md) · [状态机逐项记录](handoff-2026-11-30/bakeoff/state-machine-checklist.csv)

| 进行中 | 待整链验收 | 等待外部条件 | 整模块通过 |
|---|---|---|---|
| [M4 候选人资料与下游流程](#m4) | [M1 主聊、岗位与 SDK 路由](#m1) | [M3 外联和候选人通信](#m3) · 私有 Modal 复测授权 | |
| [M2 岗位需求、校准和寻访](#m2) | [M7 招聘数据与前端视图](#m7) | | |
| [M6 个人记忆和技能](#m6) | | | |
| | [M5 长任务和受控外部动作](#m5) | [M8 测试、证据与发布](#m8) · 当前版本的备份副本演练 | |

一张卡负责一项可复用的产品能力。新增要求先按输入、负责人和招聘者要看到的结果对照已有模块，更新该模块的验收情景。下表的 K 编号延续最初的需求记录，供追溯。单个用例通过只更新证据。模块的既有验收出现回归时重新打开同一张卡。每张卡写清输入来自谁、由哪个模块执行、交给下游的是哪一条可读回的原始记录。单个页面、连接器或故障可以作为卡内工作项。卡的完成条件覆盖业务入口、所依赖的服务和招聘者能打开的结果。相同输入重放、暂时失败后恢复、岗位或收件人改变，是这条业务链需要时复用的回归条件；每个条件保留源记录与可重跑入口。

| 模块及需求 | 稳定的业务接口 | 模块验收与主要依赖 |
|---|---|---|
| M1 主聊与 SDK 路由 · K01、K18 | Kruit 收原话和附件，交到目标岗位；岗位回原卡、原请求、证据和链接。 | 多岗、无歧义单岗、真实歧义、直接在岗、运行中改口和两项交错均能正确交还。依赖 M5/M7。 |
| M2 需求与寻访 · K04、K05、K20 | 岗位简报、已确认的范围、目标和排除集进 Exa。经来源核实的人选存入该岗 Results，待核单列。 | 从首轮十人到批准扩搜。Exa 返回有效人员后无需 agent 再发名单，已打开的 UI 刷新，新打开 UI 可读回；聊天摘要与 CSV 有独立回执。搜索成功、继续或停止以当前请求与已存合格人选为据。依赖 M5/M7。 |
| M3 外联与候选人通信 · K07、K08、K09 | 选定人员与批准范围产生首邀。后续按原信和人岗处理兴趣、共问、个例及逐封回复。 | 从首封到回复一条线，含十人三问、部分发出后重启、邮件转发和一人多岗。核对实际邮箱。依赖 M4/M5。 |
| M4 候选人资料与下游 · K10、K11、K14 | 人与岗位名下保留材料、偏好渠道、私下条款、目标 ATS/Drive、日历事件及批准范围。 | 预筛、权限变化、谈判、客户提交、面前私信、面后决定各按服务原件核对。同一人另一个岗位不串。依赖 M3/M7。 |
| M5 长任务和受控外部动作 · K06 | 一次请求跨 SDK 回合、关页和 worker 重启仍有原始身份、预算、工作记录与恢复条件。 | 比较可重试错误、已受理但响应丢失、被用户叫停和已完成。排队、SDK 回合结束、好评文案都不能单独判成功。按原操作查服务商再决定是否重试。现有队列复用作业键与退避。[Graphile 作业键](https://worker.graphile.org/docs/job-key) · [Graphile 重试](https://worker.graphile.org/docs/exponential-backoff) |
| M6 个人记忆与技能 · K13、K16 | 每个用户自己管理偏好及技能的范围和版本，SDK 按需发现、读取和调用。 | 默认、个人范围、跨本人岗位、两用户隔离、版本变更及撤回。第三方有维护来源，用户自己的技能由本人管理。依赖 M1/M7。 |
| M7 招聘数据与前端视图 · K12、K15 | 账号受限查询、原始人岗标识、事务通知和重新读取供主聊、Results、候选人卡和 CRM 共用。 | 无手动刷新就看到已保存的 Exa 人选，无需聊天发名单。查重、同角色授权、断网重连、双标签、手机及打开正确原件和客户侧写回各有独立证据。依赖 M2/M3 确认来源。 |
| M8 测试、证据和发布 · K02、K03、K17、K19 | 招聘者、候选人、独立 reviewer 分离。原始要求有用例和负责人，回归复用已有夹具和旅程。 | 模块记录首个失败、修复版本、复跑结果与证据类型，发布依据当前版本端到端结果。 |

## 当前验收进展

跨模块验收跟同一份业务记录走完全程。M2 把原寻访请求、岗位、人选和 Exa 回执交给 M7，招聘者打开的人与停搜计入的人必须相同。M3 把邮箱来源、原信、人选和岗位交给 M4，M7 从招聘者的档案读回同一份材料。M5 的批准与恢复要核对原工具调用和服务商最后实际接受的动作。任何一段丢失或错配，就重开第一个失守环节所属的卡，重跑从上一步原件到下游界面的整段；原有通过记录保留作对照。M8 用原始旅程与期望表检查遗漏、重复和无主项，招聘行为由独立 agent 对原件判断。[可复跑的看板校验](../../infra/release/test_recruiting_coverage.py)

| 模块 | 已经核对 | 仍需取得的产品证据 |
|---|---|---|
| M1 主聊与路由 | <a id="m1"></a>同一普通账号两岗各有待批邮件和独立 PDF。招聘者在 Chromium 主聊指定 Analytics 并打开原卡，受控 SDK 只向该岗交接原话，招聘者点击批准后 Alex 收一封、Riley 收零封；两岗审批状态、原附件与 MIME 已独立核对。[双岗位原卡与投递](handoff-2026-11-30/bakeoff/launch-main-role-approval.md) · [岗位专员回传](handoff-2026-11-30/bakeoff/launch-native-role-specialists.md) | 自然语言模型在两个待办间自主选岗、主聊改稿后再批准，以及另一台设备重开原卡的组合场景仍需同轮复验。 |
| M2 需求与寻访 | <a id="m2"></a>原 R10 回执保留 Strong、96 分。1,001 人合成回执精确排除来源提及者。连续两次“再找一人”交付不同人，原有资料可以在零搜索预算下复用。服务并发、完整中断和部分回答均已重跑。最新中文请求中桌面与手机都先显示三人，达标数从 0/3 自动更新到 1/3。独立 reviewer 用原件核对六张详情，只有 89 分者的长履历末尾有达标引文。搜索和已完成的判断均未重复。[双端及恢复验收](handoff-2026-11-30/bakeoff/launch-profile-evidence.md#中文请求长履历和语言服务恢复) · [原生回执](../../packages/adapters/src/recruiting-people-search.test.ts) · [请求与人选归属](../../packages/db/src/role-activity.postgres.test.ts) | 同一候选发布版本下，真实模型从首十到批准扩搜、用户离开、补齐目标后停搜的完整招聘旅程，含线上语言服务。此前没有方法分类的旧简报，真实模型主动补标的效果仍须验收。 |
| M3 外联与通信 | <a id="m3"></a>独立模型前两轮得 7/10、4/10。第三轮完成两次人审、三封同线程原信，岗位读得到候选人的简历链接和首选渠道，归档却为零。修后在 PostgreSQL 调换定时查信与实时通知次序，同一原件只唤醒原岗位一次，不同来源的同号来信分别处理。多人受控回放中，十位收件人里三位同问，一次共用答复；重启后 16 封原信逐封一致。[真实模型与修后回归](handoff-2026-11-30/bakeoff/launch-candidate-correspondence.md) · [多人及重启](handoff-2026-11-30/bakeoff/launch-multicandidate-conversation.md) | 修后由真实岗位 agent 自主选技能、归档并读回，再展示待批回复。独立招聘者要能从该人的档案重新打开材料。第四轮云端启动状态见邮件实测。 |
| M4 候选人资料与下游 | <a id="m4"></a>合成 Drive 与真实 PostgreSQL 验过同名多版、撤权、恢复后更新，以及另一岗位不可读。普通招聘者通过正式 API 和 Chromium 打开三封合成原信，先后刷新、换人、返回、换岗。五次下载同名 PDF 的字节都匹配本人该岗的原附件，作品集和首选渠道也一致。同一候选人在两岗分别用 Matrix 和 Telegram；另一候选人用 Signal。[收件与 Drive 材料](handoff-2026-11-30/bakeoff/launch-candidate-attachments.md) · [浏览器复跑](../../infra/acceptance/product-candidate-material-profile.mjs) | 本机档案测试由夹具给出归档参数；真实模型自主归档随 M3 复验。真实授权测试 Drive 的权限变化、客户目录或 ATS 写回、私人谈判与面后下一步，逐项按同一人岗核对原件。 |
| M5 长任务与外部动作 | <a id="m5"></a>隔离库复现并修复临时故障超过 12 小时后丢失唤醒，以及 Exa 空名单仍占着当前搜索。测试时钟到 13 小时仍能恢复原请求，重复唤醒只有一条；空名单后无须招聘者再发话，保留新的继续任务。同岗客户提交和约面各有审批卡，岗位 SDK 选停提交后，网页原卡已失效，约面原卡仍可批，既有回执保留。单项 Exa 仅停止跟踪，返回已知服务商终态或状态未确认；全停向仍在跟踪的各任务发原生取消请求，响应按任务核对。若两位候选人都有原文、语言判断正在处理且可填齐差额，公开达标数仍为零，付费寻访等待。若其中一人核查结束仍待核，恢复后只补一人。重复投递不会再次唤醒，42 项数据库回归通过。[指定任务停止回放](../../apps/api/src/thread-selective-stop.postgres.test.ts) · [续搜与重试回归](../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) | 独立验证招聘者从主聊只停同岗一项，经 Kruit 转达、worker 重启后，逐项查客户邮箱、ATS 和原约面日历。真实服务暂时失败后恢复的整链，随 M2/M3 在同版复验。 |
| M6 个人记忆与技能 | <a id="m6"></a>普通招聘者在 Settings 或岗位聊天创建个人技能。两份独立库中，SDK 和普通账号 Chromium 各完成同一套 16 项。指定岗位、日后新增岗位、两用户、旧会话、已排队再停用、恢复版本与删除均核对正文。第二位普通用户无法按 ID 读改删第一人的技能。普通 Pi bot 的定时任务也能读取本人技能。[复跑入口](../../infra/acceptance/README.md#m6-personal-skill-scope) · [技能分工](handoff-2026-11-30/bakeoff/recruiting-skills-router-plan.md) | 真实模型对陌生招聘请求自主发现适用技能、提出可复用方法，经用户决定后启用，并在后续招聘任务中正确召回偏好。 |
| M7 数据与前端 | <a id="m7"></a>人员与对应证据同事务保存。在 390px 和 1440px 的真实 Chromium 上，本机合成 RPC 通过持续账户事件流更新页面。来源和待核人保持 0/1，核实后 Results 与侧栏自动到 1/1。重放、重开和切岗后人数正确。离线期间保存的人在同页归网后由岗位候选人查询补读，聊天暂停也可见。另在干净的本机 PostgreSQL 用合成原生 Exa 回执贯通正式 worker 收集、数据库通知和 API，普通招聘者同时打开的两个 Chromium 标签各收到一帧本岗变更，原页读回同一已核人，尚无已发布名单。[双标签数据库旅程](../../infra/acceptance/product-search-results-tabs.mjs) · [浏览器回归](../../apps/web/e2e/recruiting-navigation.spec.ts) 岗位原本会把先手动外联、后来仅在 FullEnrich 可投递回执中核实为同一邮箱的人列两次。现在联系人显示一人，原信材料仍能重开，搜索目标读数保持 0/10。遇到另一个人也使用同一地址时，两人的资料都不会被错误关联。[人岗与查址回归](../../packages/adapters/src/candidate-mail-arrival.postgres.test.ts) | 绑定 CRM 的实际原件与写回，以及同版本新增外部 Exa 任务的线上结果各自取证。 |
| M8 测试与发布 | <a id="m8"></a>97 个历史旅程、107 条原期望、63 个组合情景和 20 项需求均有唯一主责模块。历史记录里 64 条与现行情景共用判据，另外 140 条保留原判据和入口。独立复核核对四个底座的 388 个原评审结果。发布检查检测遗漏、重复、无主项与看板断链。正式 SDK 的 5 个身份和 10 项业务技能已逐段核对。真实备份在旧版成功补齐 45 项迁移。[历史归属](handoff-2026-11-30/bakeoff/recruiting-historical-coverage.csv) · [覆盖检查](../../infra/release/test_recruiting_coverage.py) · [备份与恢复](handoff-2026-11-30/bakeoff/launch-database-privileges.md) | 在同一发布候选版本完成招聘者全流程和原件核对。同一备份到当前版本须补齐 48 项迁移，本轮私有 Modal 演练在创建进程前被自动审批拦下。 |

## 原始要求与证据

[63 个招聘情景、技能与验收](handoff-2026-11-30/bakeoff/recruiting-scenario-matrix.md) · [原 97 个旅程和 107 条期望](handoff-2026-11-30/bakeoff/recruiting-historical-coverage.csv)

| 验收项 | 负责人 | 招聘者要得到的结果与证据 |
|---|---|---|
| K01 | 底座评测 | 四个 harness 各 97 个原型场景及逐项目标独立复核已存档。Pi 是原产品对照，Managed Agents 是额外试验；生产状态独立记录。[四组实测](handoff-2026-11-30/bakeoff/modal-results.md) · [评审](handoff-2026-11-30/bakeoff/agentic-review.md) · [选型](handoff-2026-11-30/bakeoff/verdict.md) |
| K02 | 验收 | 按用户情景查对应的岗位负责人、skill、测试入口、可观察结果和未验处，覆盖原 107 条期望及后来追加的组合。[原期望](handoff-2026-11-30/expectations-journeys.md) |
| K03 | 测试执行器 | 招聘者与每个候选人为独立 LLM，分别只看自己的界面、收件和私有目标。第三位 reviewer 查原件。模拟候选人要在本人的测试邮箱实际收到信后作答，保持原线程和身份。[招聘者入口](../../infra/acceptance/simulated-customer.mjs) · [原型入口](../../apps/sdk-proto/src/play.ts) |
| K04 | 岗位 Main / Sourcer | 用已有 JD 和反馈了解需求，实质歧义才问。首批十人校准、画像批准再扩搜。已有结果先交，额度在下次可能超出前讲清，用户可提高额度。[校准](handoff-2026-11-30/bakeoff/launch-calibration-order.md) · [额度](handoff-2026-11-30/bakeoff/launch-search-overrun.md) |
| K05 | Sourcer / Exa 连接器 | 把目标差额和完整排除名单交给 Exa 自行拆大任务，流式展示原服务进度、恢复读原 run；同一人只计一次。查请求、排重、费用以及有源的最终结果。[寻访验收](handoff-2026-11-30/bakeoff/launch-acceptance.md) |
| K06 | worker / 岗位 Main | 关页、SDK 回合结束、模型超时后按原请求恢复。Exa 已归档的人员立即进入 Results，统计与搜索目标直接核对。聊天答复和文件各自报告真实交付状态，明确用户叫停和真实限制。[交付恢复](../../packages/db/src/recruiting-terminal-delivery.ts) · [长任务证据](handoff-2026-11-30/bakeoff/launch-acceptance.md) |
| K07 | Outreach / 岗位 Main | 找到可用的联系地址、尊重停联，第一封询问兴趣。招聘者能编辑模板、单封或批量确认，打开每位发件和退信记录。[外联实证](handoff-2026-11-30/bakeoff/launch-first-email-partial-restart.md) |
| K08 | Outreach / 岗位 Main | 直接回、转发或另起主题都恢复正确人岗。感兴趣后只补缺失且未问过的简历和首选联系方式；两岗不明确时先问清。对照实际来信和实际回复。[来信](handoff-2026-11-30/bakeoff/launch-candidate-correspondence.md) |
| K09 | Outreach / 邮件连接器 | 十位首邀，三人问同一薪资只问招聘者一次。个人例外留给本人，批准绑定逐人原信、草稿和收件人。逐封核对部分失败、响应丢失、临发改址及恢复。[多人往来](handoff-2026-11-30/bakeoff/launch-multicandidate-conversation.md) |
| K10 | 候选人资料 / Drive | 正文、PDF、DOCX、TXT、相同文件名多版、Drive/Docs/链接均保留归属、用途、当前版本和权限。微信、其他邮箱、GitHub、X 与 LinkedIn 按本人原话解释。验下载字节、撤权恢复和客户可见归档。[候选人材料](handoff-2026-11-30/bakeoff/launch-candidate-attachments.md) |
| K11 | Scheduling / 岗位 Main | 预筛答案、内部整理、经准许的客户接收分开；双方空闲、邀请、改期、取消、面前资料、面后决定分别有证据。[面试](handoff-2026-11-30/bakeoff/launch-calendar.md) · [下游实证](handoff-2026-11-30/bakeoff/launch-acceptance.md) |
| K12 | Kruit / SDK / 数据服务 | Kruit 只路由并呈现来源结果。一岗一会话，steer 修改原任务，跨设备答原卡，多项任务不会互相误停。偏好能更正撤回，私下事实限人限岗，查库按授权，重复动作受锁和回执约束。[交接](handoff-2026-11-30/bakeoff/launch-native-role-specialists.md) · [数据库](handoff-2026-11-30/bakeoff/launch-database-privileges.md) |
| K13 | 用户技能 / 岗位 Main | 每位用户自管偏好和个人 skill。可对本人选定岗位或所有现有与新岗位生效，自主发现、起草、启停、撤回。验同工作区第二个用户、显式点名、旧会话里新版本和技能所需权限。[设计与当前接口](handoff-2026-11-30/bakeoff/recruiting-skills-router-plan.md) |
| K14 | 岗位 Main / Outreach | 普通询价、条件是否可谈、反要约、部分接受分别处理；一人的私人条件不会流给其他人，外发版本回到本人原信。[谈判设计](handoff-2026-11-30/bakeoff/recruiting-skills-router-plan.md) |
| K15 | Web / 数据查询 | 主聊、岗位 Results、候选人卡及已绑定 CRM 的人数与身份一致。源信、简历、名单链接能在正确岗位打开；断网重连、切标签、重登和手机均可见最新动作且没有重复卡。[卡片缓存测试](../../apps/web/src/pages/recruiting/MailReplyCards.test.tsx) · [浏览器旅程](../../apps/web/e2e/recruiting-navigation.spec.ts) |
| K16 | 产品技能维护 / 独立验收 | 引入有维护者的 Exa、招聘 intake、Gmail、Drive、排期和谈判方法。Agent 动态选技能，独立盲测遗漏和误选，技术故障修对应工具。[技能来源与路由](handoff-2026-11-30/bakeoff/recruiting-skills-router-plan.md) |
| K17 | 发布 | 原审批、备份恢复演练、内部实寄、同一岗位全程 agentic 验收及生产发布检查全部取证后才发布和清理旧实现。生产 DB 受限身份单列，账号管理按用户优先级后置。[发布证据](handoff-2026-11-30/bakeoff/launch-acceptance.md) |
| K18 | 产品设计 | 主聊/岗位分工、附件 playbook 的 11 阶段、5 项业务批准和 14 条约束已完成设计与独立走查，实装和产品证据跟相应卡。[设计](handoff-2026-11-30/bakeoff/recruiting-skills-router-plan.md) |
| K19 | 当前工作线程 | 所有新增需求、纠正、缺口与验收结果可在这张看板追溯。每个模块完成就在对话里报结果、在原卡附证据。相同要求补原卡，范围变化保留原意与新决定。[仓库协作规则](../../AGENTS.md) |
| K20 | Exa / Jev / 专用语言服务 | 保留 Exa 原等级、分数、解释和各硬要求证据，语言要求用专用 Cloudflare 判断。待核可见且不计数，用户不答可选反馈继续工作，三个展示/停搜入口复用同一达标事实。[证据与读数](handoff-2026-11-30/bakeoff/launch-profile-evidence.md) |

私有 Modal test 使用已有授权额度，实发只限内部测试收件人。真实模型、受控模型、供应商回放、浏览器回归与设计复核的结果分别记录。生产发布状态仅依据 K17 的实际结果。
