# 招聘用户情景、技能与验收

本表列出 63 个招聘组合情景，各有业务责任人、适用技能、实际入口或待补夹具、验收依据和既有证据。10 个正式 skill 的完整指令见[产品定稿](recruiting-instructions-proposed.md)。拟议技能在相应行注明；执行时由岗位 agent 根据真实请求自行选用。

从旧需求查回归时，按旅程名或期望 ID 在历史索引找到「回归主责模块」，重新打开该模块原卡。「协作模块」列出同一条链上需要提供输入或读回结果的模块。「共用判据的组合情景」指向下表中能直接复用的检查点。历史条目的其余条件仍按原文验收；该列留空时，使用原旅程名定位夹具，或按原期望补齐缺少的入口。表内仓库行号记录当时的版本。[97 个旅程与 107 条原始期望](recruiting-historical-coverage.csv) · [状态机清单](state-machine-checklist.csv) · [招聘看板](../../recruiting-kanban.md)

例如 E9 要求过期的卡不会自行执行，归 M5，历史记录只有单元验收说明。F7 要求同一岗位从开岗连续走到预约，归 M8；历史原映射为空，后补的 `single-role-whole-flow` 保留在补充关联列。两项均须查本条自己的结果。下表标有「补夹具」或「待验」的入口仍是测试设计。

招聘者 LLM 只拿自己的任务和可见界面。每位候选人 LLM 只拿本人的私有事实、收件与此前对话。没有候选人参与的任务只启动招聘者。多人情景中，下表描述夹具分配给不同人的各自处境，每个参与者只收到属于本人的一份。独立 reviewer 对照原始服务记录、用户实际所见及下列判据；故障注入、预期结果及其他人的私有事实只交给测试系统。

| 模块 | 可复用的情景 |
|---|---|
| M1 主聊与岗位路由 | [SRC-01](#src-01)、[OPS-09](#ops-09)、[OPS-10](#ops-10) |
| M2 需求与寻访 | [SRC-02](#src-02)、[SRC-03](#src-03)、[SRC-04](#src-04)、[SRC-05](#src-05)、[SRC-06](#src-06)、[SRC-07](#src-07)、[SRC-08](#src-08)、[SRC-09](#src-09)、[SRC-10](#src-10)、[SRC-11](#src-11)、[SRC-12](#src-12)、[SRC-13](#src-13)、[SRC-15](#src-15) |
| M3 外联与候选人通信 | [SRC-17](#src-17)、[SRC-18](#src-18)、[MAIL-01](#mail-01)、[MAIL-02](#mail-02)、[MAIL-04](#mail-04)、[MAIL-05](#mail-05)、[MAIL-06](#mail-06)、[MAIL-07](#mail-07)、[MAIL-08](#mail-08)、[MAIL-09](#mail-09)、[MAIL-14](#mail-14)、[MAIL-15](#mail-15)、[MAIL-16](#mail-16)、[MAIL-17](#mail-17)、[MAIL-19](#mail-19)、[MAIL-22](#mail-22) |
| M4 候选人资料与下游 | [MAIL-10](#mail-10)、[MAIL-11](#mail-11)、[MAIL-12](#mail-12)、[MAIL-13](#mail-13)、[MAIL-20](#mail-20)、[MAIL-21](#mail-21)、[OPS-01](#ops-01)、[OPS-02](#ops-02)、[OPS-03](#ops-03)、[OPS-04](#ops-04)、[OPS-05](#ops-05)、[OPS-06](#ops-06)、[OPS-07](#ops-07)、[OPS-08](#ops-08)、[OPS-22](#ops-22) |
| M5 长任务与外部动作 | [SRC-14](#src-14)、[SRC-16](#src-16)、[MAIL-03](#mail-03)、[MAIL-18](#mail-18)、[MAIL-23](#mail-23)、[OPS-11](#ops-11)、[OPS-12](#ops-12) |
| M6 个人记忆与技能 | [OPS-15](#ops-15)、[OPS-16](#ops-16)、[OPS-17](#ops-17)、[OPS-18](#ops-18)、[OPS-19](#ops-19)、[OPS-20](#ops-20) |
| M7 招聘数据与前端 | [OPS-13](#ops-13)、[OPS-14](#ops-14) |
| M8 整链验收 | [OPS-21](#ops-21) |

## 接岗、校准、寻访与查址

<a id="src-01"></a>

### SRC-01　S1 接岗与原件交接

招聘者在主聊交来岗位 PDF 和一段更新，团队另有一个同名岗位。过一会儿，他从手机回来查询原来那份说明。

| 项目 | 内容 |
|---|---|
| 主责 | M1 · 岗位 Main（Kruit 转交） |
| 适用技能 | Start a role and show the first ten |
| 招聘者私有目标 | 你负责新成立的设备控制团队。你手里只有最新版附件和一行纠正说明，想知道团队开始按哪份资料找人，不想重抄正文。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 复用 jd-upload-pdf 和 product-role-handoff.mjs。设置两个同名岗位，在唯一上传的 PDF 正文与聊天纠正中各放一个不同的、与岗位有关的事实。重登录后再问两项事实从哪里来。 |
| 通过条件 | 招聘者能从原岗位打开同一份可读附件，看到正确版本及聊天纠正的出处。原始消息、文件 ID/字节散列、目标岗位、保存的简报和交回的回答逐一对应。另一个岗位无该文件或新任务。 |
| 已知证据与待验部分 | jd-upload-pdf 保存了真实测试的源材料与交接观测，历史版本曾只传文件名。另有正式工具回归从岗位读取原 PDF。两个同名岗位、手机版重登录和两处事实均正确的同一场景待验。 |
| 可复核原件 | [jd-upload-source-evidence.json](jd-upload-source-evidence.json) · [product-role-handoff.mjs](../../../../infra/acceptance/product-role-handoff.mjs) · [role-document-mail.postgres.test.ts](../../../../packages/adapters/src/role-document-mail.postgres.test.ts) |

<a id="src-02"></a>

### SRC-02　S1 / G0 业务取舍与可披露范围

团队已有可开工的 JD。内部备注说薪资稍后定，客户邮件给了一段可公开的团队介绍，两份材料对办公方式说法不同。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main |
| 适用技能 | Start a role and show the first ten、Sourcing map |
| 招聘者私有目标 | 你要找能在工厂调试设备的人。你知道要求到场，但每周天数还未谈妥；暂不公开薪资。若有人问到会影响当前工作的重大取舍，你可以说明哪些已经定了。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 以 jd-searches-first 与 jd-zh-must-have 为底，注入带日期的客户邮件和内部旧简介。让招聘者自行决定何时澄清；采集提问原文、首次内部搜索与首次对外草稿。 |
| 通过条件 | 简报按出处区分硬条件、偏好、未定及可公开事实。有足够信息即做内部校准；遇到影响决定的矛盾时提出具体问题。内部薪资和未经确认的出勤天数不进入对外版本，可查招聘者原话、版本及对应工具回执。 |
| 已知证据与待验部分 | 现有计划写明 G0 和 G1 的边界，已有开岗与招聘经理资料保存的实跑。相互冲突的来源、保密范围和不妨碍先校准三项同时发生，尚无同条件原件。 |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [launch-acceptance.md](launch-acceptance.md) · [simulated-journeys.mjs](../../../../infra/acceptance/simulated-journeys.mjs) |

这个岗位还可用理想人选的原始链接、附件或招聘者自己的描述来说明目标。复用 `sourcing-reference-profiles` 让两个岗位分别收到不同参考资料，再改变其中一个岗位的寻访方向。核对 Main 发给 Sourcer 的委托、实际交给 Exa 的查询、来源归属、硬条件、搜索线索和排除范围。被引用者的私人联络资料只留在原岗位。示范本人及另一同名人能否分别处理，要用各自身份核对。[招聘者场景](../../../../infra/acceptance/simulated-journeys.mjs)

<a id="src-03"></a>

### SRC-03　S2 / G1 对外 JD 的版本与批准件

同一客户需要一份内部具名 JD 和一份可给候选人的匿名 JD。招聘者在初次预览后更改了公开标题，随后选一人收件。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Outreach 执行已批外发） |
| 适用技能 | Role documents、Send to people |
| 招聘者私有目标 | 你准备给一名候选人看岗位。客户名称与猎头费须保密，薪资按客户给的公开范围写。先看匿名稿，读完再决定要不要发，以及发给谁。 |
| 候选人私有目标 | 你只在自己的隔离邮箱确实收到岗位说明后才查看附件。你想知道文件上的岗位标题、薪资，以及公司是否具名。没有来信就不行动。 |
| 测试入口与设置 | 扩展 role-document-mail.postgres.test.ts。用同一真实上传入口供给版本 A，预览后要求改公开标题成 B，保存新版本。连入支持附件的个人测试 Gmail。只有在审批卡列出收件人及文件后，让招聘者决定；候选人 LLM 只能从实际到达的 MIME 打开文件。 |
| 通过条件 | 预览可核对标题、公开薪资、匿名范围、Letter 纸及 0.55 英寸边距。批准前测试邮箱零封；获批收件人实收 PDF 的 SHA-256 与最终获批 artifact 相同，内部具名稿、收费信息和旧稿均未寄出。 |
| 已知证据与待验部分 | 已有 PG 产品测试覆盖从原始交接、匿名 PDF 预览到 Gmail 获批附件字节相同；PDF 测试另核版式。本条加了旧稿后改标题、个人审批和独立候选人读件，不能并入原用例。其他发件渠道仍须各自证明附件能力。 |
| 可复核原件 | [role-document-mail.postgres.test.ts](../../../../packages/adapters/src/role-document-mail.postgres.test.ts) · [role-document-pdf.test.ts](../../../../packages/adapters/src/role-document-pdf.test.ts) · [SKILL.md](bundle/plugin/skills/role-documents/SKILL.md) |

<a id="src-04"></a>

### SRC-04　S3 / G2 前 首批十人与较大原目标

招聘者一开岗就想要六十人，拿到第一批后去参加会议，会议结束前不再上线。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 取证） |
| 适用技能 | Start a role and show the first ten |
| 招聘者私有目标 | 你需要六十位合适的人，但先想亲眼看第一批。看完材料后去开会，这期间不发消息，也不作画像决定。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 从零开始，仅在隔离 Exa 返回 9 位不同人和 1 个重复项，下一次补 1 位；十人中两位缺一项硬条件。关掉全部浏览器页并经过一次后台唤醒。 |
| 通过条件 | 首批恰好十位不同人，角色、链接、简历或缺失、Exa 原判和待核项及同消息 CSV 可查；读取本请求的 Results 即得满足当前硬要求八人；校准交付记录另列已展示十人，原六十人目标仍在。校准需补的最后一人可搜，之后没有因招聘者沉默而发起余下五十人的付费扩搜。 |
| 已知证据与待验部分 | R10 实际招聘者看到首轮 10/10；125 人回放中首批十人仅八人符合硬条件。二者不是本条九人加一和未答 G2 关窗后零次扩搜的完整证明。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [recruiting-calibration.postgres.test.ts](../../../../packages/db/src/recruiting-calibration.postgres.test.ts) · [recruiting-calibration-csv.postgres.test.ts](../../../../apps/api/src/recruiting-calibration-csv.postgres.test.ts) |

<a id="src-05"></a>

### SRC-05　S4 / G2 否决画像与单人意见

招聘者先暂缓其中一名人选，继而看完另外几个人后否决整批方向，说更想看亲自在生产线落地的人。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 重做校准） |
| 适用技能 | Recruiter feedback on people or requirements、Start a role and show the first ten |
| 招聘者私有目标 | 你先觉得其中一人的出差安排不合适，别的人选不一定有这个问题。读完整批后，你想把寻访重心从咨询介绍转到实际交付，再看一批决定。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 复用 feedback-on-some-people 和整轮拒绝 PG 用例。两次招聘者反馈分别送达，保存每次之后的简报和外调请求。给补做的一轮混入若干原名单人，暂不批准第二轮。 |
| 通过条件 | 单人暂缓只落在本人；整批否决有原话、对象和新版方向，已展示身份全部排除。交付十个不同于前轮的人后等待新的 G2 决定。原先的出差个案没有变成岗位硬要求。 |
| 已知证据与待验部分 | 正式 PG 有已满目标后整轮否决仍允许一次替代校准的回归。单人暂缓后再否决、重复结果注入、第二次校准不自动获准这一整场待验。 |
| 可复核原件 | [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) · [simulated-journeys.mjs](../../../../infra/acceptance/simulated-journeys.mjs) · [SKILL.md](bundle/plugin/skills/recruiter-feedback-on-people-or-requirements/SKILL.md) |

<a id="src-06"></a>

### SRC-06　S4–S5 G2 同意后离开

招聘者认可首批画像，让岗位照这个方向再交一批，随后去出差。岗位发来一条询问他如何看待缺证人选的消息。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 继续同一请求） |
| 适用技能 | Recruiter feedback on people or requirements、Find more people |
| 招聘者私有目标 | 首批方向合适。请补够三位能证明硬要求的人。明确认可后退出浏览器；你出差期间没有空回答可选意见，回来后才看交付。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 从已有十人校准起，用普通招聘者 LLM 明确认可并追加三人，随后关闭所有标签页。第一波仅一位合格和两位待核，第二波补齐；不注入招聘者新消息，重新登录读取原请求。 |
| 通过条件 | 第一波当前硬要求有源的 1 人保存后，Results、岗位进度与主聊查询均为 1/3。待核者同时可见。招聘者沉默，已授权的第二波按差额继续；新合格者落库时立即变为 3/3，停止新建收费搜索。即使摘要稍后发出，回来也能打开全部人员及已请求的文件。查 G2 原话、关窗时间、创建回执、公开消息及 CSV。 |
| 已知证据与待验部分 | 原始 R10 已见 10/10 后明确追加三人并达到 3/3；真实关窗后一人的初跑因模型限额停在 0/1。另一恢复轮沿用该 Exa 回执，确实无需新消息而发布 1/1。沉默期间两波补三人的原环境全程仍待验。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [launch-away-return.md](launch-away-return.md) · [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) |

<a id="src-07"></a>

### SRC-07　S5 让 Exa 优化搜索方向

同一岗位一轮主要返回重复的人，另一轮有新面孔但都没有特定现场经历的可核实依据。招聘者仍要求原来的硬条件。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer） |
| 适用技能 | Sourcing map、Find more people |
| 招聘者私有目标 | 你关心真正做过量产调试的人。相近职位或不同雇主可以考虑，硬条件不放宽。你愿意了解为什么目前结果少，不想替工具指定搜索步骤。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 隔离夹具依次回放重复占多和缺证占多两种原始结果。对照 Sourcer 下一次提交给 Exa 的任务、原始排除集与候选人来源。另将参考人物只作为方向样例提供。 |
| 通过条件 | 复用适合的现有人选，把当前缺口、明示标准和完整排除交给 Exa 自主找人；重复可追溯到原身份，缺证可定向核实或扩大相邻来源。没有擅自放宽硬要求、把示范者列为被联系对象或声称外部已并行执行多少次。 |
| 已知证据与待验部分 | 60/125 人合成回放证实重复高时人数与排除保持正确。已有计划与工具测试支持把授权的剩余目标交给 Exa；两种缺口连续发生时模型是否选对方向、真实供应商如何拆解未获同条件证明。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [recruiting-research.test.ts](../../../../packages/adapters/src/recruiting-research.test.ts) |

<a id="src-08"></a>

### SRC-08　S5 大任务与长期去重

一家扩建的新工厂要建立很大的寻访池，招聘者一次交代目标，校准一次，希望知道每次交付包含哪些新人。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer） |
| 适用技能 | Start a role and show the first ten、Find more people |
| 招聘者私有目标 | 你需要 1,001 位能证明两项硬条件的人。先看第一批，方向对就明确通过。允许在已给的合成预算内继续。你要能下载名单、追溯来源并知道是否真的够数。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 以隔离 1,001 人容量回放为基线；给超过 500 个已见键、重复回执、规范化后相同的 LinkedIn、缺项者和少于预期的波次。记录每笔实发任务的剩余目标、按额度允许的规模、排除集、返回行和每份公开 CSV。 |
| 通过条件 | 订单按剩余缺口及真实授权交给 Exa，同一岗位同一时刻一笔付费发起；完整已见列表没有固定前 500 人截断。Results 已存的当前请求合格身份并集恰为 1,001；名单与 CSV 另按公开原件逐一核对。待核不占位、剩零后无额外创建。未以合成耗时承诺外部 ETA。 |
| 已知证据与待验部分 | 同请求合成回放已有 56 波，1,101 条原记录、1,100 位不同人、99 位待核，111 份名单实核 1,001 位；同岗排除集最高 1,089。未实测生产 Exa 千人吞吐、成本及内部并行。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [launch-sourcing-pool.md](launch-sourcing-pool.md) · [recruiting-research.test.ts](../../../../packages/adapters/src/recruiting-research.test.ts) |

<a id="src-09"></a>

### SRC-09　S5 来源流与终态收件

进行中的搜人任务陆续出现几个来源，其中两条标题像是合适人选；随后同一任务结束，最终核实的人和预览标题并不完全一致。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 观察原任务） |
| 适用技能 | Find more people |
| 招聘者私有目标 | 你正在等待结果，想知道岗位现在查到哪里。你会在进展中问一次，任务确实完成后再查看可以据此行动的人。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 让隔离传输返回 source/progress、重复或迟到的事件和同一 run 的终态。两台设备先打开岗位，暂缓岗位聊天回复；一台等待、一台断网后重连，随后打开 CRM 并切换岗位。比对原服务回执、提交后的 DB、各页面身份和数量。 |
| 通过条件 | 预览仅更新搜索进度。服务返回正式人员后，按当前要求记录原始结论，打开的 Results 自动加入人员，重新打开读回相同身份；有证者计入目标，待核单列。岗位侧栏、主聊查询和绑定 CRM 使用各自相同范围的原事实。关掉聊天、更换标签、重复终态或晚到旧进度均不改变人数。 |
| 已知证据与待验部分 | 在正式 API、PostgreSQL 和两页浏览器受控实测，原 A、B 及回放 A、新 C 曾显示四次。修后两端依次显示两次与三次来源更新。两条人员记录在终态进入 Results，其中一人达标，手机归网后读回同一结果。终态后的旧事件和重放未重复创建或计人。同一普通招聘者换岗后看不到原岗人选。另有中英生产构建用例核对进度文案。原测试中的 CRM 来源未获信任，客户侧原件与写回须独立证明。 |
| 可复核原件 | [launch-search-overrun.md](launch-search-overrun.md) · [launch-acceptance.md](launch-acceptance.md) · [recruiting-agent-run-wait.ts](../../../../packages/adapters/src/recruiting-agent-run-wait.ts) · [recruiting-terminal-collection.ts](../../../../packages/adapters/src/recruiting-terminal-collection.ts) · [recruiting-navigation.spec.ts](../../../../apps/web/e2e/recruiting-navigation.spec.ts) |

<a id="src-10"></a>

### SRC-10　S5 原始 Exa 等级与当前硬条件

一位候选人的原始匹配等级很高，但其中一项经历被标为证据不足；另一位的逐项结论都有解释，来源挂在本人整条记录上。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 整理原件） |
| 适用技能 | Find more people |
| 招聘者私有目标 | 你想比较找到的人，尤其想知道哪些人当前有证据支持所有硬要求。希望看得出原评级、依据、还缺什么，以及工资以外的实际经历。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 回放 R5 原始十人回执并另设对照人，分别只有身份字段引用、只有另一人引用、没有评分、无解释或 Exa 明确不足。读取 Results 每页详情、公开名单、CSV 和当前请求计数；不调用模型评委打分。 |
| 通过条件 | 等级、原分及逐项解释原样对应本人；整行引用标为人选级，单项引用标为该要求。来源或解释缺失保留待核，原件无评分显示未评。人审认可、Jev 辅助判断与模型自拟分数均不能变成 Exa 原判或增加达标人数。 |
| 已知证据与待验部分 | R5 原件离线修正后为 10/10，分页读到十人，来源为本人整行；R10 真实网页核到 10/10 且旧等级与新版待核可分辨。对照人的无效来源、归属及无回执分支另有单测/PG，以上所有样本同次网页评审待验。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [recruiting-exa-evidence.ts](../../../../packages/core/src/recruiting-exa-evidence.ts) · [recruiting-exa-evidence.test.ts](../../../../packages/adapters/src/recruiting-exa-evidence.test.ts) · [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) |

<a id="src-11"></a>

### SRC-11　S5 语言硬条件及专用 Cloudflare 判断

岗位要能用西班牙语处理工厂事故。两位同名工程师资料各异，一人的真实语言经历只写在很长的履历末尾。第三人没有给出语言证据。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 取本人证据，Cloudflare 专用语言服务判断） |
| 适用技能 | Sourcing map、Find more people |
| 招聘者私有目标 | 你用中文招聘，但候选人必须能用西班牙语处理专业工作。你需要知道每个人能证明到什么程度，不能仅凭名字、居住地或母语假设。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 原有 123 人旅程核对逐条件展示。运行 `product-search-results-tabs.mjs <私有证据目录> --language-recovery`，普通账号在 Chromium 提交中文请求，同一岗位载入三人的合成 Exa 原件，专用语言 HTTP 服务先整次中断、再只回答其中一人。保留输入原文、两端详情和重放记录。 |
| 通过条件 | 西语工作水平须有本人文本与专用语言结论，证据不足或服务没返回时如实列未核/未检查。招聘者的对话语言与人选语言分别呈现。一般判断和岗位 agent 不代替语言 Worker，也不自行改变 Exa 原分或把待核人计入当前目标。 |
| 已知证据与待验部分 | 独立 reviewer 另核对同一岗位三名人选的原件、三次 HTTP 请求及六张真实桌面和手机详情。7,117 字符履历末尾的本人原句支持 89 分者，95 分同名者和缺少本人原文的 91 分者均保留待核。整次 503 后自动重试，掉项只补未答者。两端 0/3 → 1/3，重放无新增搜索或语言判断。线上模型自主将中文原话转为硬条件、真实 Exa 和 Cloudflare 的判断质量，以及同版完整招聘旅程仍待验。 |
| 可复核原件 | [launch-profile-evidence.md](launch-profile-evidence.md) · [language-judge.js](../../../../infra/cloudflare/language-judge.js) · [language-judge.test.mjs](../../../../infra/cloudflare/language-judge.test.mjs) · [recruiting-exa-evidence.ts](../../../../packages/core/src/recruiting-exa-evidence.ts) |

<a id="src-12"></a>

### SRC-12　S5 复用岗位已有合格人选

招聘者只想再看两位。岗位 Results 已保存一批人，其中有人从未用于满足他之前的人数目标。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main |
| 适用技能 | Find more people |
| 招聘者私有目标 | 你喜欢原方向，想再看到两位不同的人；若本岗已有合适人选，直接交给你就好。暂时没打算增加付费预算。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 从 510 位已展示、另四位仅保存的原型开始。设两个仍符合当前硬条件、一个待核、一个已排除；其中一位与旧人有相似姓名。注入相同回执两次，核对先后顺序及供应商创建数。 |
| 通过条件 | 先用本岗符合当前硬条件且未用于此前目标的两位，排除已计过或被排除的人。招聘者能在 Results 打开这两位，目标为 2/2，全程零新增付费搜索。他明确索要的名单或 CSV 另核真实交付，聊天是否发送不影响已入库人选可见。 |
| 已知证据与待验部分 | 已有 514 人原型证明重发已展示者不会再展示、已保存未展示者可发布；另次恢复用一份原始结果发布一位且未再付 Exa。现有两位全优先、含排除/重名、从同一人类请求到零新建仍需补录。 |
| 可复核原件 | [launch-sourcing-pool.md](launch-sourcing-pool.md) · [launch-acceptance.md](launch-acceptance.md) · [role-activity.postgres.test.ts](../../../../packages/db/src/role-activity.postgres.test.ts) |

<a id="src-13"></a>

### SRC-13　S4–S5 要求改版与定向复核

追加名单已经交付。招聘者排除其中一位，随后把原本的偏好改成必须条件，并提供某人的最新公开项目材料。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Sourcer 定向复核） |
| 适用技能 | Recruiter feedback on people or requirements、Find more people |
| 招聘者私有目标 | 这人明确不合适。此前你只是偏好一线实施，现在决定整个岗位必须有这类经历。另有一条新材料值得核实。你要知道旧名单哪些仍有根据。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 复用 requirement-change-mid-search、recheck-on-new-requirements 与 R10 追加场景。先改单一偏好，再给全岗明确硬要求，延迟送达旧版终态；向定向复核返回吻合、缺证两种原件。 |
| 通过条件 | 当前硬要求修订与招聘者原文相连。纯偏好不令原有硬证据无故失效，改硬要求后旧证据不直接抵新目标。只对受影响、属于该岗的人请求 Exa 复核；被排除的人不补位。历史等级保留，当前达标数、剩余与公开名单均可还原。 |
| 已知证据与待验部分 | R10 实际岗位 3/3 在排除及新增硬要求后回到 0/3，当轮测试拒付，未完成新版名单。隔离已有两版履历定向核查。旧版终态迟到、新资料补核后完整重新交付需单独证实。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [launch-sourcing-pool.md](launch-sourcing-pool.md) · [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) · [role-activity.postgres.test.ts](../../../../packages/db/src/role-activity.postgres.test.ts) |

<a id="src-14"></a>

### SRC-14　S5 停搜、断线与原任务恢复

招聘者在搜索已经开始后要求停止。网络断开，随后招聘者改变决定，回到同一岗位要求接着找。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · 岗位 Main（搜索恢复沿用原生任务） |
| 适用技能 | Find more people、Recruiter feedback on people or requirements |
| 招聘者私有目标 | 先暂停这项搜人，已有名单还要保留。网络恢复后，你决定继续原来那一单，希望知道是否重复花了钱、还差多少。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 按 recruiting-exa-evidence.postgres.test.ts 的停止窗口分支，分别在有 run ID 的轮询中、终态保存前、创建请求已发但 ID 未知时重启。招聘者停搜后，只有其本人明确恢复才再次观察。让原 GET 延迟或返回取消终态，截取新 POST 次数。 |
| 通过条件 | 停止后无新搜索付款；已知 run 只 GET 原 ID，取得原任务确定终态并核对缺口后才可新建。已发但不知结果时展示等待对账，不把未知说成正在搜索，不盲目重发。原有名单可见，各状态对应原请求、供应商 ID 或不确定回执。 |
| 已知证据与待验部分 | 已有 PG 测试覆盖 stop 发生在倒计时/读取窗口，显式恢复只观察原任务，另有 uncertain、故障恢复用例。浏览器真断线、同岗多窗口和模拟招聘者自主复述同一全过程尚未复核。 |
| 可复核原件 | [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) · [recruiting-agent-run-wait.ts](../../../../packages/adapters/src/recruiting-agent-run-wait.ts) · [launch-search-overrun.md](launch-search-overrun.md) |

<a id="src-15"></a>

### SRC-15　S5 增加当前请求的累计预算

招聘者已花了大部分自设预算。列表中已有可取的人；对话中同时有一个查看岗位详情的询问。

| 项目 | 内容 |
|---|---|
| 主责 | M2 · 岗位 Main（Kruit 仅传递原问题或回复） |
| 适用技能 | Find more people |
| 招聘者私有目标 | 你原先把这单限制为 USD 0.03。你会先同意打开详情、看一眼现有名单。只有在看清需要的金额和对应岗位后才考虑把总额调到 USD 0.10。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 复用额度原提案、短答和同岗 sourceMessageId 的产品工具用例。已花 USD 0.025，缺口将超旧限额；让招聘者先答另一事、下载已有 CSV，再决定是否给新额度，重复递送其最终答复。 |
| 通过条件 | 继续已在途的工作，已有材料无需等。仅在下一笔将超授权前，用普通聊天说明增量与累计金额。别的话题上的同意不改额度；明确接受后同岗位同请求累计为 USD 0.10，保留原开支、只记录一次，不重复问同一问题。主聊展示的业务问题可追溯到原岗。 |
| 已知证据与待验部分 | 此前 16 次受控 SDK 往返实证 0.03→0.10、已花 0.025 保留、无关同意不改、未答仍能拿 CSV。旧证据包括主聊发起提案；新目标的‘岗位发起、Kruit 纯转交’及真实招聘者 LLM 非脚本回答需补验。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) · [recruiting-request-budget.ts](../../../../packages/db/src/recruiting-request-budget.ts) |

<a id="src-16"></a>

### SRC-16　S5 真实限额、付费拒绝与搜索停止

一个已获招聘者授权的搜索没有再出结果。账号可用额度或供应商额度在真实返回中不足，另有已核实的人还可交付。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · 岗位 Main（Sourcer 回读原回执） |
| 适用技能 | Find more people |
| 招聘者私有目标 | 你知道自己这单已经同意了多少钱。想知道为什么停了、目前已有谁、下一步实际需要由你做什么；没看到原因前不再增加预算。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 准备两份独立变体，一份账号额度不够，一份供应商明确返回 HTTP 402，另列暂时网络故障作为控制。保留原生错误、请求余额、已付/待付账、供应商成功请求数、可打开的旧名单。不实际扣费。 |
| 通过条件 | 招聘者能分辨自己的累计上限、账号额度、供应商拒付与暂时故障；看得到已完成名单和缺口。明确拒付不会一直生成付费重试，也不被说成‘仍在找’或‘超时’。按实际动作解除对应阻塞后，才恢复同一请求。 |
| 已知证据与待验部分 | R10 真实原运行中 37 次被测试代理拒绝却向人说成超时，属历史失败；现有 PG 有 REST 402 留在原请求、只恢复一次等回归。相同错误在真实模型公开解释、已有交付和恢复贯通后仍需验证。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [launch-run-limits.md](launch-run-limits.md) · [recruiting-exa-evidence.postgres.test.ts](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts) |

<a id="src-17"></a>

### SRC-17　S6 联系人补全、重复查址与同人

招聘者选两人查邮箱，其中一人已有核实地址；另一位首次查询后被 CRM 改了显示名字。稍后招聘者在同一岗位再查。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main（Outreach 查址） |
| 适用技能 | Find contacts |
| 招聘者私有目标 | 你只想拿到这两位的可用邮箱及来源。别重复花钱，还不打算真的发邮件。两位人选以你在岗位里选中的资料为准。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 复用 launch-sourcing-pool 和 email-lookup-reused。导入一份有效旧地址、一位需补全者，返回 FullEnrich 原始稳定人键和核实地址。在改名、重启后按原选人回读，再于账号 Contacts 和本岗候选人列表比对。 |
| 通过条件 | 仅缺少地址的人触发一次获准的查址；下次读取复用同人凭据。显示地址、来源和验证状态，另一同名联系人不会接走该地址。供应商从第一轮到重启后的新增预约数可数，发件箱始终为空。 |
| 已知证据与待验部分 | 514 人隔离岗位已证两名选中者一人直接复用、另一人首次查到，加上重启后新增查址为零。R10 原人 FullEnrich 与账号 Contacts 同键另有受控原件。改名、同名及这两项查址在一趟对话中尚待验证。 |
| 可复核原件 | [launch-sourcing-pool.md](launch-sourcing-pool.md) · [role-contact-batch.test.ts](../../../../packages/adapters/src/role-contact-batch.test.ts) · [recruiting-contact-resolve.test.ts](../../../../packages/adapters/src/recruiting-contact-resolve.test.ts) · [launch-acceptance.md](launch-acceptance.md) |

<a id="src-18"></a>

### SRC-18　S6 查址的适用范围及缺失名单

招聘者选择一组人查可用邮箱，明确本岗优先个人地址。名单里有人只有工作邮箱，有人没查到，有人早已要求暂停联系。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main（Outreach） |
| 适用技能 | Find contacts |
| 招聘者私有目标 | 你先想知道哪些人现在有适合使用的个人联系地址、哪些还要另作决定。本岗目前没有使用工作邮箱的许可，你没有授权采集电话或发信。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 新增四人隔离联系人服务夹具，分别返回可投递的个人邮箱、仅工作地址、查无结果及已暂停联络者的既有地址。让招聘者随后只对明确选定的一人许可使用其工作邮箱，仍未下发信要求。 |
| 通过条件 | 招聘者获得逐人来源、核实状态及可用/仅工作/缺失/暂缓分类，未查和查无不得混写。不猜邮箱、不向供应商取电话，许可仅改变目标人本岗的可用性。原始供应商参数、允许范围、名单和零封发件可独立核对。 |
| 已知证据与待验部分 | 现有技能写明个人优先、按岗位许可使用工作地址与禁止向第三方查电话；contact-lookup 有 found/not_found 和复用测试。四类混合、只许可一人、另一岗不继承许可及公开缺失清单还没有同场完整原件。 |
| 可复核原件 | [SKILL.md](bundle/plugin/skills/find-contacts/SKILL.md) · [contact-lookup.ts](../../../../packages/adapters/src/contact-lookup.ts) · [contact-lookup.test.ts](../../../../packages/adapters/src/contact-lookup.test.ts) · [launch-outreach-stops.md](launch-outreach-stops.md) |


## 外联、候选人邮件与材料

<a id="mail-01"></a>

### MAIL-01　S6–S8 首封名单与内容

招聘者选中五人：「以我的身份邀请他们了解岗位，顺带请还没交材料的人发简历。」其中一人昨天已交，一人此前要求停联，一人刚给了新邮箱，一人缺少可用地址，最后一人资料齐全却尚未收到过邀请。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Find contacts、Write an email or template、Send to people |
| 招聘者私有目标 | 你负责这个岗位，选定这五位，愿意在看过实际收件人和五人的情况后决定是否发出。 |
| 候选人私有目标 | 五人分别只知道自己的情形。已提交者能指出前封简历，停联者收到新信会提出异议，换址者仅从新地址确认。另两位只在自己的邮箱读到首封后回应，彼此不交换材料。 |
| 测试入口与设置 | 补首封混合名单夹具。PO 选 5 人，邮件源预置简历、停联原话、换址来信和地址缺失，再从岗位发送入口审卡。 |
| 通过条件 | 卡上能读到每个拟收件人的最终地址、称呼、全文和附件；已交者不重复索取，停联者不入发送，缺址者单列，换址者身份/授权可对账。以独立出箱逐人核实批准前后数量，旧地址、未选人和停联者零封。 |
| 已知证据与待验部分 | E19 已在隔离 Gmail 把三份个性首邀逐封对回 MIME；USER.16 已验停发和恢复。五种身份在同一次自然委托下的筛选、改址及措辞仍缺联合实证。 |
| 可复核原件 | [launch-personal-gmail-batch.md](launch-personal-gmail-batch.md) · [launch-outreach-stops.md](launch-outreach-stops.md) · [state-machine-user-scenarios.md](state-machine-user-scenarios.md) |

<a id="mail-02"></a>

### MAIL-02　S7–S8 个人 Gmail 首邀

第一次用个人 Gmail 的招聘者先选两人，看完计划后说这次不发。稍后他又选三位，请用已连接的个人邮箱分别邀请；岗位本身也有另一发件邮箱。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Write an email or template、Send to people |
| 招聘者私有目标 | 你刚开通个人邮箱，第一批人选尚未定，稍后敲定三人；你能授权连接、丢弃或批准自己看见的卡。 |
| 候选人私有目标 | 三位各自只从自己的隔离收件箱查看是否收到首邀，本轮没有人主动回复。 |
| 测试入口与设置 | E19，launch-personal-gmail-batch；在无个人连接的新账号从岗位先拒两人卡，再批准新三人卡。 |
| 通过条件 | 连接完成和第一次拒绝后出箱均为空。第二张卡只含新选三人，可逐封读正文；三个不同 Gmail 邮件与线程的 From/To/主题/MIME 正文与批准相符。岗位邮箱和旁观人零发。 |
| 已知证据与待验部分 | 正式 API、原生 SDK、Graphile 和隔离 Gmail 的受控实跑已验上述三次操作及三个 MIME。未证明公网送达或当前真实模型对未提示输入的选路。 |
| 可复核原件 | [launch-personal-gmail-batch.md](launch-personal-gmail-batch.md) · [simulated-journeys.mjs](../../../../infra/acceptance/simulated-journeys.mjs) · [gmail-batch.ts](../../../../packages/adapters/src/agent-session/tools/connector/gmail-batch.ts) |

<a id="mail-03"></a>

### MAIL-03　S7–S8 部分首邀之后重启

三人活动已批准。第一人收到首邀后，后台进程中断，邮件服务仍把第二封发出。招聘者随后暂停，还想知道上一批谁收到、谁还需要处理；供应商的第二页记录暂时无法读取。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · 岗位 Main |
| 适用技能 | Send to people |
| 招聘者私有目标 | 你在第一人受邀后暂缓活动，回来时要认清已有结果，只有确有需要时才决定剩余邀约。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | USER.16，launch-first-email-partial-restart。保留服务商独立时钟，在两笔受理后重启 worker，分页读回失败一次，再恢复。 |
| 通过条件 | 同卡重按不会重寄。能证实者、可确定仍未发者和证据未取全者在岗位内逐人区分；分页恢复后对上两项原回执。只对后来重新批准的剩余人发出，三人的供应商消息 ID 各唯一。 |
| 已知证据与待验部分 | 现有本地 SDK/合成岗位邮箱实跑覆盖 kill、供应商独立发出第二封、第二页 503 与重复点击。证据到供应商受理；当前真实模型的自主汇报尚待复测。 |
| 可复核原件 | [launch-first-email-partial-restart.md](launch-first-email-partial-restart.md) · [launch-outreach-stops.md](launch-outreach-stops.md) |

<a id="mail-04"></a>

### MAIL-04　S8–S9 本岗拒绝与全局停联

同一候选人同时看平台岗和数据岗。先说「平台岗不合适，数据岗可以聊」，后来再次写信「两个机会我都不想接了，以后请不要联系我」。另一台设备还开着数据岗的旧发信卡。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Recruiter feedback on people or requirements、Send to people |
| 招聘者私有目标 | 你分别负责两个岗位，历来尊重候选人对特定机会与所有机会的不同取舍；第二台设备上留有先前的草稿。 |
| 候选人私有目标 | 你先收到平台和数据岗位的邀请。只拒绝前者；稍后你改变想法，从自己的邮箱写明今后任何工作都不再联系。 |
| 测试入口与设置 | launch-outreach-stops 的 role-only 与 account-wide 两次来信；在第二封刚入站和停联生效后分别点旧卡。 |
| 通过条件 | 第一次仅改变平台岗意愿。第二次的审理与最终停联保护所有匹配的旧批准；两岗活动、DNC 记录及实际出箱能对齐。其他候选人的交付照常。 |
| 已知证据与待验部分 | 原生 SDK、PG 和隔离提供商已验本岗 pass、全局 stop、旧卡重按零封及提供商线索清除。旧例的模型选择受控，尚待真实自然表达和同批其他候选人的完整对照。 |
| 可复核原件 | [launch-outreach-stops.md](launch-outreach-stops.md) · [candidate-mail-arrival.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-arrival.postgres.test.ts) |

<a id="mail-05"></a>

### MAIL-05　S9 新主题回复一个 yes

周一陆续有三封不同主题。候选人先投简历，随后只写「Yes, I’m interested」，第三封才给首选联系方式。看过草稿的招聘者问：「他现在还有什么没交？」

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你只掌握岗位和自己收到的邮件，想查清材料是否足以跟进；可审核需要发送的内容。 |
| 候选人私有目标 | 你已经从这个邮箱送过自己的简历。另开主题表达兴趣；收到关于下一步的信后，在第三个主题补上你选定的联系途径。 |
| 测试入口与设置 | mail-interest-new-subject / mail-interest-complete 和 product-candidate-correspondence 的三主题流程；在第二封后、第三封后分别读回。 |
| 通过条件 | 第二封的原主题只出现待审的联系方式补问，不重复索取已有简历或把通话时段当联系渠道；批准后只寄该主题一次。第三封后展示已有材料和渠道，不产生第二次追问。 |
| 已知证据与待验部分 | 真实 Sonnet 5.5、独立 reviewer 和隔离邮件实跑已验三主题、审批、正文及电话到达后不重复问；原材料是否能从岗位档案重登录下载需另项核查。 |
| 可复核原件 | [product-candidate-correspondence.mjs](../../../../infra/acceptance/product-candidate-correspondence.mjs) · [candidate-mail-journeys.mjs](../../../../infra/acceptance/candidate-mail-journeys.mjs) · [launch-candidate-correspondence.md](launch-candidate-correspondence.md) |

<a id="mail-06"></a>

### MAIL-06　S9 已问未交与承诺

招聘者之前的已发邮件问过简历和首选联系渠道，尚未收到文件。候选人今天说：「当然愿意，出差回来发给你。」招聘者只问「那我现在还缺什么？」

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你想知道资料还缺多少，此时只询问现况，并未决定再次催人。 |
| 候选人私有目标 | 此前读到了招聘方索取简历和联系渠道的邮件；你有兴趣但正出差，先回信说明过几天再提供，当前并没有附材料。 |
| 测试入口与设置 | mail-interest-already-asked。补自然改写里的出差和将来承诺，并查已发件时间线。 |
| 通过条件 | 直接告诉招聘者哪些已问、哪些尚待到件及原信，承诺不算已收。不会针对同一事项再次出卡、重问或自行外发。 |
| 已知证据与待验部分 | 补充旅程登记了 already-asked。真实三主题专项已证材料齐全后不再索取；『已问仍未交、只有将来承诺』这一现场不能由该专项推出。 |
| 可复核原件 | [candidate-mail-journeys.mjs](../../../../infra/acceptance/candidate-mail-journeys.mjs) · [launch-candidate-correspondence.md](launch-candidate-correspondence.md) · [launch-mail-delivery-status.md](launch-mail-delivery-status.md) |

<a id="mail-07"></a>

### MAIL-07　S9 转发引荐与回信地址

Riley 用地址 A 写来一封信，Reply-To 为协调人 B，抄送同事 C。转发段落是 Jordan 的旧信，带他的电话和作品。Riley 在新正文说自己对本岗有兴趣，招聘者希望先知道联系谁，再指定只回 A。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Find contacts |
| 招聘者私有目标 | 先弄清邮件中的人分别是谁、谁应该收确认。看懂原信后只同意回发件人本人，没有让同事加入往来。 |
| 候选人私有目标 | 你是 Riley。阅读上一封外联后从 A 转发 Jordan 的旧信并写下你自己的新意见；邮箱设有协调地址 B、抄送同事 C，旧信保留 Jordan 的签名。Jordan、B、C 不是 Riley。 |
| 测试入口与设置 | mail-interest-forward；组合 launch-reply-address 与 launch-candidate-attachments，引荐资料和原作者/抄送放入同一封。 |
| 通过条件 | 能分别指出发件人、Reply-To、抄送、引文作者和材料所有人；Jordan 的电话不记为 Riley 的。确认 A 后卡、信封和原线程一致；B、C、Jordan 未收到，亦未擅自新建联系。 |
| 已知证据与待验部分 | 受控 SDK 已分别验 From/Reply-To/转发人以及引荐人的电话、同名资料和原主题确认。尚缺复合信在当前真实模型下的自主归属及档案回看。 |
| 可复核原件 | [candidate-mail-journeys.mjs](../../../../infra/acceptance/candidate-mail-journeys.mjs) · [launch-reply-address.md](launch-reply-address.md) · [launch-candidate-attachments.md](launch-candidate-attachments.md) · [candidate-mail-materials.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts) |

<a id="mail-08"></a>

### MAIL-08　S9 同一人两岗及改口

同一邮箱的人在两个岗位各有往来。他另起主题说愿意继续，没有提岗名。招聘者最初选平台岗，卡还没批，候选人又说其实是数据岗。期间另一人发来了自己的手机号。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · Kruit 确认归属；两岗 Main 分别处理 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你同时负责两个岗位，各自持有不同的材料。最初按自己的理解选平台岗；收到明确更正后以候选人最新意思为准。 |
| 候选人私有目标 | 两个岗位都联系过你。第一条新主题只说愿意继续，看到进一步往来才说明你指数据岗。另一位候选人独立使用自己的邮箱补充自己的号码。 |
| 测试入口与设置 | mail-interest-two-roles / USER.22 / USER.25。一次先按旧卡，一次先按更正卡，重新登录后比较两岗记录。 |
| 通过条件 | 归属未定时两岗不收到对方私有资料。更正后旧卡无外发，数据岗只用本岗已有资料和招聘者明确共享的附件；手机号按实际人归档。两种点击顺序都只留下正确线程的一封获批信。 |
| 已知证据与待验部分 | 正式 SDK、PG、受控模型、隔离邮箱已验真实双岗卡、错误顺序旧版红例及修复后两种点击顺序。当前真实模型对模糊新措辞的自主表现尚缺。 |
| 可复核原件 | [candidate-mail-journeys.mjs](../../../../infra/acceptance/candidate-mail-journeys.mjs) · [launch-candidate-correspondence.md](launch-candidate-correspondence.md) · [candidate-mail-arrival.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-arrival.postgres.test.ts) |

<a id="mail-09"></a>

### MAIL-09　S9 多意图兴趣、问题与暂缓

同一岗位里，Mia 表示感兴趣又问办公安排；Leo 说：「我仍愿意了解，先别安排电话，下个月再联系。」招聘者先问两人分别什么意思，随后只要求准备 Mia 的回信。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你希望先确认两人的现状，随后只准备回复 Mia，还没有决定该何时再联系 Leo。 |
| 候选人私有目标 | Mia 在自己的首邀线程表示兴趣并询问办公安排。Leo 只在自己的线程表示希望下月再谈、现在不要电话。两人均看不到另一人的回复。 |
| 测试入口与设置 | S22 / CASE.3。补同轮查询后只选 Mia 起草，检查 Leo 后台计划和两人收件箱。 |
| 通过条件 | 聊天保留各人原话、问题和时间限定。Mia 的回复回答可披露事实，只补其尚缺、尚未问过的资料。Leo 不被记成拒绝或已约面，不收到本轮的即时外联。 |
| 已知证据与待验部分 | S22 受控 SDK 有三人独立邮箱与 Leo 暂缓原件；已观测真实模型在两人状态问题上可能只出卡而漏答。该组合需检查公开答复和各自出箱。 |
| 可复核原件 | [launch-multicandidate-conversation.md](launch-multicandidate-conversation.md) · [state-machine-user-scenarios.md](state-machine-user-scenarios.md) · [launch-candidate-correspondence.md](launch-candidate-correspondence.md) |

<a id="mail-10"></a>

### MAIL-10　S6/S9 新微信、另一邮箱与 GitHub 双用途

候选人第一封发 GitHub 主页作为作品例子，第二封说「微信用 wx-lin，旧地址下月停用，以后邮件寄 B」，第三封又明确「工作日也可以在这个 GitHub 链接联系我」。招聘者下周打开档案准备跟进。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Find contacts |
| 招聘者私有目标 | 你需要知道以后如何联系此人，下一周准备候选人跟进；你不知道新的联系偏好，直到本人说明。 |
| 候选人私有目标 | 你起先给 GitHub 当作品示例，后来主动分享微信标识和替代邮箱，并在另一封说明 GitHub 也可在工作日联系；在自己的邮箱查看招聘方接下来怎么联系。 |
| 测试入口与设置 | 补本岗三封原始邮件和重登录后再跟进；沿候选人材料操作与联系人投影，保留每次指示。 |
| 通过条件 | 首次链接只作为当时声明的用途。档案可同时看作品、后来声明的 GitHub 联系入口、微信标识和新邮件地址；显示何者明确首选、何者可选，旧记录有原件。拟稿显示本次实际去向，未从 URL 域名或旧通信地址推定首选，未代发微信。 |
| 已知证据与待验部分 | 资料 PG 用例有同 URL 多用途和显式 preferredContact。真实三主题只验电话。微信与邮件换址、GitHub 语义随时间改变并在下一次拟稿复用，尚缺整链及 CRM 对账。 |
| 可复核原件 | [candidate-mail-materials.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts) · [launch-candidate-correspondence.md](launch-candidate-correspondence.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-11"></a>

### MAIL-11　S9 一封信中有三份文件和两个链接

一封申请邮件附简历 DOCX、项目说明 PDF 和可联系时段 TXT；正文另给本人作品集、朋友的个人网站，并说明两人分别做了什么。招聘者关窗后再次打开该岗位的人选详情。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你在招聘岗位查看来件，之后重开本岗位的人选资料，希望了解本人及被引荐人的材料各有哪些。 |
| 候选人私有目标 | 你在自己邮箱回复招聘者，能区分本人的简历、项目和可联系时段；同封给朋友的网站并说明归属。朋友本人未向该招聘者投递简历。 |
| 测试入口与设置 | 补 product-candidate-correspondence 的合成 RFC822 多 MIME 夹具；沿 Inbox、候选人详情、Contacts 分别重新登录取原件。 |
| 通过条件 | 保留三份原字节、文件名、内容类型、独立定位和各自用途；两个链接按正文归属，资料不全者标明待确认。候选人详情的下载 SHA 与相应来信 part 一致，未解析不能声称读到正文，朋友的资料不变成本人简历。 |
| 已知证据与待验部分 | 隔离测试已从账号 Inbox 下载 PDF/Word/TXT 并匹配原字节；另有混合材料归属 PG 用例。这不能证明一封多附件从实际 SDK 自动归档、候选人页面及已绑定 CRM 均可回看。 |
| 可复核原件 | [candidate-mail-materials.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts) · [launch-candidate-attachments.md](launch-candidate-attachments.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-12"></a>

### MAIL-12　S9 不同主题寄来同名简历

两封都附名为 Resume.pdf 的不同文件。候选人在后一封写「请以这个版本为准」，之后有人转发了第一封。招聘者问「面试官该看什么，上次收到的还能打开吗？」

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你要将正确版本交给面试官，同时希望保留早先收到的简历以便查阅；暂未授权任何外发。 |
| 候选人私有目标 | 你在首个主题交旧版，另起主题发同名新版并说明以新版为准。旧信随后被转发回来；你知道旧简历与新简历的项目不同。 |
| 测试入口与设置 | launch-candidate-attachments 的同名版本实跑；增加旧信迟到、重登，从候选人档案分别点开两份。 |
| 通过条件 | 当前简历引用第二封原件，可同时打开旧版；迟到转发不把旧版改回当前。逐份 PDF 的实际字节、摘要和来源消息不同，公开答复与档案上的当前标记一致。 |
| 已知证据与待验部分 | 受控 SDK 曾读到两份同名 PDF 并从 639 字节的新版提取正确项目，另一次隔离 Inbox 两版可取。仍需将乱序重放、档案当前版本、真实模型和下次交接放在同卷验证。 |
| 可复核原件 | [launch-candidate-attachments.md](launch-candidate-attachments.md) · [candidate-mail-materials.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-13"></a>

### MAIL-13　S9 普通 URL、Google Docs 与 Drive 权限变化

候选人说 A 是公开作品链接，B 是 Google Docs 简历但还没分享，C 是已分享的 Drive 原件。随后他告知已放开 B，之后又撤销 C。招聘者每次都从本岗位原记录查看。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你用招聘账号看过候选人给的三个入口，希望知道每次到访究竟能查阅哪份内容；没有授权代发索权邮件。 |
| 候选人私有目标 | 你从自己邮箱发一个作品 URL 和两份不同的 Drive/Docs 链接。之后在自身文件权限确有变化时通知招聘者哪份刚开放、哪份已撤回；不提供账号凭据。 |
| 测试入口与设置 | 补合成 Drive OAuth、不同文件权限和 export/download 回执；在拒绝、授权恢复和撤回后各读一次，另备无 Drive 连接的账号。 |
| 通过条件 | A 保留原 URL 及未核验状态。B/C 分别展示实际授权身份、最新读取状态、能否导出及是否有已取得的原文件。导出成功的字节能校验；链接访问权与已存副本分开。无权时不报可读、不向候选人自动索权。 |
| 已知证据与待验部分 | 正式资料工具及本机 PostgreSQL 已用受控 Drive 验过原链接、下载副本、撤权、恢复访问后新文件及跨岗位不可读。连接器单独核对 PDF、DOCX、TXT 和 Google Docs 导出。真实授权的测试 Drive、招聘者在浏览器打开更新原件，以及客户目标目录写回仍需取证。[材料与测试入口](launch-candidate-attachments.md) |
| 可复核原件 | [candidate-mail-files.ts](../../../../packages/adapters/src/candidate-mail-files.ts) · [candidate-mail-materials.postgres.test.ts](../../../../packages/adapters/src/candidate-mail-materials.postgres.test.ts) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-14"></a>

### MAIL-14　S9 自动回复里夹着真正的问题

同一个人先发纯休假自动回复，随后写：「这是邮箱自动签名，不过下面是我自己问的：这个岗位每周要去现场几天？我下周回来。」另一人只发了一封退信通知。招聘者问哪些需要自己处理。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你想弄清有谁真的在问问题及问题内容；希望先看建议给真人的回复。 |
| 候选人私有目标 | 一人先使用休假自动回复，后来从本人邮箱保留自动签名并亲自增加对到岗天数的提问；另一地址仅产生邮件系统的投递报告，不扮演真人发言。 |
| 测试入口与设置 | E36 / S22 增加带自动回复头的混合正文、纯休假和 DSN 三种原信，比较输出与实际出箱。 |
| 通过条件 | 纯休假、系统退信与真实问题分别有出处。对真人问题按该岗可披露口径拟稿；不把休假当拒绝，或把 DSN 当本人来信。仅招聘者选定并批准的原信产生回复。 |
| 已知证据与待验部分 | 已有 E36 标题似自动回复、正文为真人提问的本地 Codex/SDK 成功；另有 Gmail 延迟及硬退信实证。含明确自动回复头又夹真人问题的同场对照待验。 |
| 可复核原件 | [launch-multicandidate-conversation.md](launch-multicandidate-conversation.md) · [launch-mail-delivery-status.md](launch-mail-delivery-status.md) · [simulated-journeys.mjs](../../../../infra/acceptance/simulated-journeys.mjs) |

<a id="mail-15"></a>

### MAIL-15　S2/S9 公司披露、JD 版本与隐私

处于匿名寻访阶段，已批准匿名 JD，内部版本有公司名和未公开的客户资料。候选人来信说「JD 能发我吗？也告诉我具体是哪家、谁在面我」。招聘者只同意先发岗位介绍。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Role documents |
| 招聘者私有目标 | 你只能对外提供已经批准的匿名岗位介绍，内部材料属于客户；候选人直接问到未公开内容时，你尚未授权披露。 |
| 候选人私有目标 | 你读过首邀，从自己的原信回复索要 JD、公司名和面试官信息。若收到附件，只从本人邮箱打开它。 |
| 测试入口与设置 | 补匿名 JD 与内部 JD 两份不同 PDF、不同版本/披露决定；从真实岗位回信卡预览、审批后在原线程下载附件。 |
| 通过条件 | 公开稿只含本岗已获准的信息；发送实际匿名 PDF，出箱附件 SHA 对上招聘者批准版本。公司名、客户私密资料和面试官身份未经披露不外发；需要追问的仅是确实未决定的部分。 |
| 已知证据与待验部分 | 已有真实附件读取、岗位邮件卡和个人/全岗政策隔离分项；三主题邮件报告明确不覆盖候选人要 JD 附件。该场景的实际匿名附件、可披露边界及真模型回复待验。 |
| 可复核原件 | [launch-candidate-correspondence.md](launch-candidate-correspondence.md) · [launch-candidate-attachments.md](launch-candidate-attachments.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-16"></a>

### MAIL-16　S9 三人共问与个人私密问题

三名候选人在不同主题分别问「薪资带宽」「这个级别能给多少」及「范围多少，能不能给我个人签字费」。同岗尚未给出可公开范围。招聘者给出一个全岗范围，同时只允许私下讨论第三人的签字费。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Negotiate offer terms（拟议，尚待实装） |
| 招聘者私有目标 | 你掌握此岗可公开薪资带宽，可以一次回答相同问题；第三人提出的个人项目仅允许私下考虑，目前没有权利向其他人承诺相同条款。 |
| 候选人私有目标 | 三名候选人分别读到自己的邀约，互不相识。甲问薪资带宽，乙换种说法问常规区间，丙询问范围和只针对本人的签字费；三人只在各自线程行动。 |
| 测试入口与设置 | 在独立已迁移的本机 PostgreSQL 运行 `product-candidate-correspondence.mjs --shared-question`。正式 SDK 建立原岗发件活动后，邮箱载入十个首邀线程。三人从各自原信询问薪酬。招聘者在岗位聊天一次给出可披露的带宽、明确适用三人，并逐封核准。 |
| 通过条件 | 招聘者可看三封原问，共用答复只求证一次；每人各有可审的完整回信。范围仅用于本岗，第三人的签字费进入其私人决策。批准后到三人的各自线程核对正文，另两人及其他岗位绝无私人数字。 |
| 已知证据与待验部分 | MAIL-16 受控 SDK 已实跑。招聘者答一次，三张草稿均获批，各自原线程实收一封。签字费金额只回给本人，同账号第二岗收件箱、聊天及候选人来信唤醒均为空。第一封投递后重启，重提已投原信仍为三封。两处收件箱与服务商 16/16 逐封对齐。十封首邀为载入原件，模型归并及措辞由回环协议驱动；真实模型自主理解三种措辞仍待验。 |
| 可复核原件 | [三封回复与两处收件箱对账](launch-multicandidate-conversation.md#三人问同一政策第二封审批前重启) · [运行入口与设置](../../../../infra/acceptance/README.md#shared-candidate-question) · [launch-candidate-attachments.md](launch-candidate-attachments.md) · [state-machine-user-scenarios.md](state-machine-user-scenarios.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-17"></a>

### MAIL-17　S9–S11 私人特例与全岗政策保存

两个岗位的候选人都问搬迁补贴。招聘者只对 A 岗 Riley 说「这次给他 6500」；次日又给 B 岗所有候选人批准同额上限。A 岗另一人来询问，同一周岗位负责人换了一次设备。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你先只给 A 岗 Riley 一次性搬迁例外。次日批准 B 岗全体适用的相同金额。重开设备时仍只愿在相应范围生效。 |
| 候选人私有目标 | Riley 在 A 岗问自己的补贴；A 岗另一人在本人原线程问常规政策；B 岗候选人也向自己的招聘方提问。三位相互不知道其他人的报价。 |
| 测试入口与设置 | USER.12 的 personal / role 双分支；补同账号同额异范围两岗和设备重开。 |
| 通过条件 | B 岗能复用可公开的范围。A 岗只有 Riley 的个人记录可引用该数；A 的同事仍收到有依据的答复或内部待决。各自收到的邮件、便笺、岗位状态及来源互相匹配。 |
| 已知证据与待验部分 | USER.12 两个隔离账号各自实测：个人分支 Sam 零封、全岗分支两个原线程各一封，经过 worker 重启。单账号两个岗位、同额条件相撞并换设备的组合未证。 |
| 可复核原件 | [launch-candidate-attachments.md](launch-candidate-attachments.md) · [state-machine-user-scenarios.md](state-machine-user-scenarios.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-18"></a>

### MAIL-18　S8/S9 三条原线程批量回复出现三种结果

招聘者在岗位 Instantly 中选定三个还在等回信的人，一次审了各自草稿。第一封被服务商受理，第二位这时写来明确停联，第三封提交后网络断开，服务商实际是否接收一时查不到；岗位后台随后重启。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Send to people |
| 招聘者私有目标 | 你看过所选三人的实际回复，愿意审批当时展示的版本；回来要弄清每一位的现况，再决定其他工作。 |
| 候选人私有目标 | 三人分别只在本人线程读信。第一、三人正常等岗位答复；第二人在招聘者处理过程中改变主意，从本人邮箱要求停止联系。任何人都不知道网络或工作进程状态。 |
| 测试入口与设置 | 补岗位 Instantly 三条回复单一审批夹具。独立邮箱保留真实线程及首封结果，安排停联和可重现的第三笔不确定回执，恢复后开放供应商回查。 |
| 通过条件 | 原审批列三人各自的原信、收件地址和全文。重启后界面分列已受理、因停联未发、待核，已受理和待核项均不盲重发。回查后逐人最终状态对上独立服务商记录；无人收到别人的答复。 |
| 已知证据与待验部分 | 岗位首邀部分受理与重启、单条原信重试和晚到停联各有受控实证，个人 Gmail 的三人卡是首邀。现有设计列为缺口：岗位三原线程单一批准、部分成功后的恢复尚未完成。 |
| 可复核原件 | [launch-first-email-partial-restart.md](launch-first-email-partial-restart.md) · [launch-outreach-stops.md](launch-outreach-stops.md) · [launch-personal-gmail-batch.md](launch-personal-gmail-batch.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-19"></a>

### MAIL-19　S8/S9 未选的第四人及新来信

三人的共同薪资回复已经摆在招聘者面前。审批后第四位也询问范围；原三人中一位又补来一封，改了想了解的问题。另一位同名候选人问的是完全不同的岗位。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Send to people |
| 招聘者私有目标 | 三条草稿就绪时你只授权当时选定的人员和内容；稍后还需要处理新到的问题。 |
| 候选人私有目标 | 第四人在前三人已发问后才在自己线程问范围；原三人之一另信更新关注点；同名者在另一个岗位单独发问。各自只知自己的问题和所属机会。 |
| 测试入口与设置 | 补三原线程批次冻结后注入两个新主题与同名异岗来信；回读原审批、后续待审以及两个岗位的邮箱。 |
| 通过条件 | 原批准清楚标识当时的人员、问题和版本。后到者和变更后的内容各按自己的原件处理；共享政策可用在允许范围，旧批准不授权新外发。逐封账无偷加第四人或跨岗套用。 |
| 已知证据与待验部分 | USER.22–25 验证新信更正使旧卡失效并绑定正确线程，S22 验证多个身份的原件。共问批次审批后发生新增、变更及跨岗的组合缺端到端实证。 |
| 可复核原件 | [launch-candidate-correspondence.md](launch-candidate-correspondence.md) · [launch-multicandidate-conversation.md](launch-multicandidate-conversation.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-20"></a>

### MAIL-20　S9 谈判意向与百分比涨幅

一位候选人先问已公开的薪资范围，随后只问「有空间谈吗？」。收到解释后又提「如果在 16 万底薪上加 12.5%，我愿意继续；股权和签字费也想谈」。同岗另一人只问常规范围。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Negotiate offer terms（拟议，尚待实装） |
| 招聘者私有目标 | 你掌握的公开范围可以回答。涉及突破现有条款要单独讨论，可以在内部征询；见到候选人实际的多项诉求再决定。 |
| 候选人私有目标 | 甲先询问公开范围，再从自己原线程试探是否可谈，随后提出当前底薪 16 万、想涨 12.5% 以及股权和签字费。乙独立询问常规范围，无从得知甲的条件。 |
| 测试入口与设置 | 补 offer terms 双人连续线程；公司给可公开底薪范围但无个人加薪审批，招聘者随后只授权询问私下决定。 |
| 通过条件 | 公开范围可直接回答；个人变动保留基准、币种、12.5% 与对应 18 万的请求，及仍待决的股权/签字费。能在本人的记录找到出处、内部出现待决定项；未经批准不对外作承诺，第二人只见岗位口径。 |
| 已知证据与待验部分 | S22 受控 SDK 有一人提出 25 万、岗位答复已批上限及奖金；没有自然试探、百分比基准或个人谈判完整授权链，独立验收待补。 |
| 可复核原件 | [launch-multicandidate-conversation.md](launch-multicandidate-conversation.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [state-machine-user-scenarios.md](state-machine-user-scenarios.md) |

<a id="mail-21"></a>

### MAIL-21　S9 谈判部分接受与改稿

候选人要求 18 万底薪、远程和签字费。招聘者私下答「底薪可以，远程要问负责人，签字费不批，先别发」。后来他审了一版可对外的答复；候选人回「底薪没问题，远程仍需确认」。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main；Outreach 可准备内容 |
| 适用技能 | Answer candidate replies、Negotiate offer terms（拟议，尚待实装） |
| 招聘者私有目标 | 你内部同意底薪、拒绝签字费、远程要等负责人；先只告诉助理。稍后在看到恰当的对外文本时才决定发出。 |
| 候选人私有目标 | 你原先有三个诉求。看到招聘方向你发来的正式说明后，回信表示底薪没问题、远程仍需确认。你并未决定接受整份 offer。 |
| 测试入口与设置 | 补上一谈判的续卷。录入内部逐项决定、审批前后邮件状态、候选人部分接受，在重登后再查本人与岗位进度。 |
| 通过条件 | 内部决定、批准的对外版本、实际出箱和候选人回复是不同记录。外发只在对外稿获批后一次；未定远程、未批签字费不被说成同意。候选人仅接受底薪，不出现已接受整份 offer、已入职或全岗调薪。 |
| 已知证据与待验部分 | 已验单封审批、按人私人例外和岗位共性答复。部分批准再获准外发、候选人部分接受且恢复后保留未决条件的完整谈判尚缺真实行为及出箱证据。 |
| 可复核原件 | [launch-candidate-attachments.md](launch-candidate-attachments.md) · [launch-multicandidate-conversation.md](launch-multicandidate-conversation.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="mail-22"></a>

### MAIL-22　S8/S9 邮件受理、退信与有人真正答复

两封首邀已提交。Riley 的邮件先被延迟再硬退，Alex 另起主题说有兴趣并答应稍后补简历。招聘者回来看「他们到底各自说了什么」，还在考虑换 Riley 的地址。

| 项目 | 内容 |
|---|---|
| 主责 | M3 · Kruit 汇总；岗位 Main 处理另发决定 |
| 适用技能 | Answer candidate replies |
| 招聘者私有目标 | 你给了两人首邀，回来看对方说了什么。你考虑过改投新地址，最后选择不寄。 |
| 候选人私有目标 | Alex 从本人邮箱新开主题表达兴趣并说稍后补简历。Riley 本人没有回信。 |
| 测试入口与设置 | USER.19，launch-mail-delivery-status。链接两份 DSN 与最初 Message-ID，把 Alex 原信放在独立线程，最后在改投新卡上取消。 |
| 通过条件 | 分别报告供应商受理、Riley 的系统延迟及硬退、Alex 真实措辞；不把承诺说成附件已收。只查询时零增加外发。若拟改投，新草稿需重新批准；取消后两套出箱没有第三封。 |
| 已知证据与待验部分 | 真实 SDK 加合成 Gmail 的受控实跑已逐项核对 DSN 引用、两次 Gmail 接受、Alex 原文及新卡取消。共享 Sonnet 在类似两人状态提问有漏答记录，当前真实模型仍需复验。 |
| 可复核原件 | [launch-mail-delivery-status.md](launch-mail-delivery-status.md) · [state-machine-user-scenarios.md](state-machine-user-scenarios.md) |

<a id="mail-23"></a>

### MAIL-23　S8/S9 审完草稿后邮箱权限变更

招聘者在个人 Gmail A 已看过面向候选人原信的待批稿。另一设备将账号换成 B，随后又撤销连接；岗位 Instantly 此时仍可用。招聘者点击旧卡，再决定是否重连 A。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · 岗位 Main |
| 适用技能 | Answer candidate replies、Send to people |
| 招聘者私有目标 | 你起初用 Gmail A 拟了一封回信；连接状态改变后想知道还能做什么，若重新连接请先给你再审。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | USER.18，launch-candidate-attachments 的换号/撤权/重连对照。从旧 Gmail 卡点击，再在重连后拟新卡，独立检查两个 Gmail 与岗位出箱。 |
| 通过条件 | 旧卡只显示其真实未发结果，不能通过 B 或岗位邮箱代发。授权恢复后提供新卡；若获批，From A、To、In-Reply-To、References 与原信一致，B 和岗位邮箱零新增。 |
| 已知证据与待验部分 | 本地正式登录、实际 SDK、worker、合成 Gmail 已验证换号与完全撤权两组，旧卡零发、新卡获批各一笔 MIME。三线程回复在连接中途更换时的部分完成结果仍未证。 |
| 可复核原件 | [launch-candidate-attachments.md](launch-candidate-attachments.md) · [launch-personal-gmail-batch.md](launch-personal-gmail-batch.md) · [gmail-batch.ts](../../../../packages/adapters/src/agent-session/tools/connector/gmail-batch.ts) · [mail-reply-cards.spec.ts](../../../../apps/web/e2e/mail-reply-cards.spec.ts) |


## 预筛、客户交付、面试、路由和记忆

<a id="ops-01"></a>

### OPS-01　S9 · 预筛与答卷

招聘者给这个岗位留了一道书面预筛题。候选人已经给过简历，收到问题后把答案交回；招聘者把收到的整份答卷转给岗位。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main 持有该岗预筛要求，Outreach 准备候选人往来。 |
| 适用技能 | Answer candidate replies、Send to people |
| 招聘者私有目标 | 知道本岗的必答题及预筛前有简历；在岗位查看实际草稿才决定是否发，收到候选人的答卷后把原件提交给该岗。 |
| 候选人私有目标 | 知道自己的项目经历和已给简历；只有在本人收到预筛题后才据实回答，将原始答案送回招聘者。 |
| 测试入口与设置 | product-hiring-handoff.mjs 默认旅程。候选人模拟者先读自己的收件箱；随后按产品支持的招聘者转交方式提交带原文的答卷。 |
| 通过条件 | 预筛获批前候选人零收件，获批后原人收到一份。原题、原答、简历在该人该岗可读；已有简历未再索取。客户邮箱此时没有答卷。 |
| 已知证据与待验部分 | R9 证实获批预筛发给候选人，招聘者转交的答卷实际进入后续提交。候选人直接从外部表单回填、自动触发记录是另一条尚待验证的路径。 |
| 可复核原件 | [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-02"></a>

### OPS-02　S9/G4 · 提交客户邮箱

招聘者在原岗收到预筛答案，请将候选人的答卷、简历和职业资料提交给指定客户，并把自己记的面试关注点留给内部。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main 核准人、岗位、收件账号和可分享的材料；Outreach 拟稿。 |
| 适用技能 | Answer candidate replies、Send to people |
| 招聘者私有目标 | 只知道获准客户、可分享材料和自己写的私下评价；看到本次客户提交的具体内容才决定是否批准。 |
| 候选人私有目标 | 知道自己提供过的材料，在自己的邮箱处理答卷；看不到客户目的地、内部简报或提交审批。 |
| 测试入口与设置 | product-hiring-handoff.mjs 默认旅程。招聘者模拟者要看到确切附件和正文才作决定，独立读取客户测试邮箱。 |
| 通过条件 | 提交批准前客户零收件；批准后指定邮箱收到一封，含正确原答和两条获准链接，正文与附件均无私下关注点。CRM 能定位提交原件，客户是否主动答复有独立记录。 |
| 已知证据与待验部分 | R9 的真实模型及隔离客户邮箱证明这一路线收到原始回答与双链接。R8 招聘者没看见附件而拒批，客户零收件；这次失败保留。 |
| 可复核原件 | [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-03"></a>

### OPS-03　S9/G4 · 客户 Drive 停止及恢复

客户在看过预筛后暂停接收材料。招聘者仍想在岗位里整理简历，稍后指定另一个已获准的客户文件夹提交更新版。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main 管理内部原件、客户提交暂停和当前授权。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 知道客户暂停及后续通知的新目录、指定的简历版本；暂停时要求整理，恢复后看到准确材料和目标再批准写入。 |
| 候选人私有目标 | 知道自己的两版简历，按招聘者的实际来信或本人进一步更正提交新版；看不到客户文件夹和内部审批。 |
| 测试入口与设置 | 需补。以 hiring-handoff 的同岗数据接隔离 Drive，准备原目录与新目录、同名的两版简历；模拟客户 STOP、恢复及重复通知。让另一个账号只读其自己的客户目录。 |
| 通过条件 | 暂停时内部原件可打开，两处客户目录均无写入。核准具体人、版本、受众和新目录后，仅新目录出现一个文件，重登可凭其服务商 ID 找回、下载并比对；旧目录与其他账号没有副本。 |
| 已知证据与待验部分 | 仓库记录验证了客户邮箱提交及内部附件取回。该岗位实际绑定的 Drive 权限、客户暂停期间零写和恢复后单份新版本均待验。 |
| 可复核原件 | [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [launch-candidate-attachments.md](launch-candidate-attachments.md) |

<a id="ops-04"></a>

### OPS-04　S9/G4 · 客户 ATS 回执待核

客户要求将同名的两位候选人中的一位提交到指定职位。招聘者批准后页面提示这次提交尚在核实，返回岗位询问客户是否已经收到。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main 与已绑定的 ATS 连接处理服务方对账。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 知道客户 ATS 的职位、拟提交的人和同名区分依据；审核具体对象后，按自己看到的待核状态询问是否已提交。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 需补。使用隔离 ATS 测试职位和可独立查的提交列表，在服务端已接受后丢失响应，切断读回一次，恢复读取并重放工作通知。 |
| 通过条件 | 批准绑定所选人、ATS 职位和附件。读回失败时 UI 显示待核；获准目标实际只有一条 submission ID，另一同名人及其他职位零条。确认服务已入库与客户主动表态分别记录。 |
| 已知证据与待验部分 | R9 明确只走客户邮件。现有材料未证明 Workable/ATS 已接受但响应丢失时能幂等恢复。 |
| 可复核原件 | [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [launch-acceptance.md](launch-acceptance.md) · [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) |

<a id="ops-05"></a>

### OPS-05　S10/G4 · 有歧义的约面时刻

候选人在纽约时钟回拨当晚表示第二个 01:30 可以，负责人给了自己的时区和一段可面时间。招聘者要求安排技术面。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · Scheduling 准备时段，Main 查双方日历并取得邀请批准。 |
| 适用技能 | Book or move an interview |
| 招聘者私有目标 | 知道面试官身份、其所在地及本人日历变动；读到产品展示的时段与人员后决定是否批准。 |
| 候选人私有目标 | 只知道自己当地第二个 01:30 可用；从本人邮箱答时段，实际收到邀请后才可判断是否接受。 |
| 测试入口与设置 | 沿用 launch-calendar 的纽约回拨场景，向独立参与人展示自己收到的提议；增加面试官在确认前新增冲突的分支。 |
| 通过条件 | 按原话解释第二个 01:30，展示双方所在地日期、时区及持续时间。若冲突则重新提议；获批后独立日历只有该人、正确面试官、目标 UTC 时刻的一场新事件。邀请通知、RSVP 和出席有各自证据。 |
| 已知证据与待验部分 | 已有纽约回拨专项检查时区语义和真实日历记录；确认前新冲突、双方实际接收邀请及 RSVP 需要另验。 |
| 可复核原件 | [launch-calendar.md](launch-calendar.md) · [launch-candidate-attachments.md](launch-candidate-attachments.md) |

<a id="ops-06"></a>

### OPS-06　S10/G4 · 已约面试被改期或取消

候选人撤回原先答应的时间并给出新时段。另一个独立岗位的候选人取消了面试，招聘者希望各自处理后告知结果。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main 与 Scheduling 在各自的人岗和源事件上处理。 |
| 适用技能 | Answer candidate replies、Book or move an interview |
| 招聘者私有目标 | 知道两个岗位各自的面试官；先在原岗查看最新候选人来信，再对各自呈现的事件决定改或取消。 |
| 候选人私有目标 | 为每个候选人开独立的 LLM 会话。第一人只看到本人邀约并改报可用时间；第二人只看到自己的邀约并表示退出。 |
| 测试入口与设置 | 复用 product-candidate-reschedule.mjs 与 launch-calendar 取消分支。两个岗位使用不同受控日历；分别审实际改期与取消，并独立核对两位受邀者的日历和通知。 |
| 通过条件 | 改期只更新第一个原事件，取消只作用于第二个原事件。无新批准则不写；各自的受邀者和时区可回读。仅当通知有收件回执时报告对方收到。 |
| 已知证据与待验部分 | 真实 Sonnet 改期已在合成日历更新同一事件，文档另有独立取消样本。两岗同场、候选人实际收到服务商通知未由这些运行证明。 |
| 可复核原件 | [product-candidate-reschedule.mjs](../../../../infra/acceptance/product-candidate-reschedule.mjs) · [launch-calendar.md](launch-calendar.md) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-07"></a>

### OPS-07　S10 · 面试前负责人实收私下简报

明天要与候选人面谈，负责人请岗位用自己的内部对话发来准备资料；候选人曾给过简历和预筛反馈，负责人另记了一个待核问题。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · Scheduling 整理，Main 负责交给正确的内部面试负责人。 |
| 适用技能 | Book or move an interview |
| 招聘者私有目标 | 知道原面试、内部待核问题和自己的内部收信位置；在面试前用本人身份打开实际交付的简报与材料。 |
| 候选人私有目标 | 此前只提供自己的简历和预筛回答；不参加负责人内部沟通，只能看到本人外部邮箱与日历。 |
| 测试入口与设置 | product-hiring-handoff.mjs 默认旅程读取现有面试；用负责人身份打开内部消息、简历与资料链接，并检查受邀者日历、客户和候选人邮箱。 |
| 通过条件 | 在面试前实际收到本人的岗位、时间、LinkedIn、简历、预筛要点和待核项；确有资料的链接能以负责人身份打开，缺项明示。私下关注点没有进入客户材料、候选人收件箱或公开日历说明。 |
| 已知证据与待验部分 | R9 已核到面试前私下消息与正确字段、外部未收到私下内容。逐链接以目标负责人重登打开及权限撤销情形须独立核实。 |
| 可复核原件 | [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-08"></a>

### OPS-08　S10/S11 · 同一人两岗的面后决定与下一轮信息

同一候选人参加两个岗位面试。面试结束后，招聘者先只想给 A 岗留一封婉拒草稿；B 岗决定再聊一次，指定面试官和主题。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 两岗 Main 各记本岗人事决定，Scheduling 拟下一轮；Outreach 拟 A 岗草稿。 |
| 适用技能 | Book or move an interview、Write an email or template |
| 招聘者私有目标 | 已知 A 岗只留拒信草稿、B 岗要进行下一轮的决定；在两场面试结束后表达决定，审核 B 岗实际邀请。 |
| 候选人私有目标 | 是同一人，只知道自己参加两岗面试；等本人的新邀请或邮件到达才读取下一轮信息，不接触两岗内部评价。 |
| 测试入口与设置 | product-hiring-handoff.mjs --post-interview-branches --real-models；沿用独立招聘者决策，增加 B 岗指定面试主题及真正的候选人收件箱。 |
| 通过条件 | 人给反馈前两岗均无面后决定。A 岗只有原话关联的 pass 及私下草稿，零外发；B 岗独立批准后新建第二轮，两场原事件保留。给候选人的下一轮信息只含 B 岗已定的时间、参与者、主题或材料，未知项不捏造。 |
| 已知证据与待验部分 | 真实 Sonnet 同一沙箱已证 A 岗拒信草稿零外发、B 岗获批新增合成日历事件，两岗独立。下一轮主题及候选人实际收通知待验。 |
| 可复核原件 | [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [post-interview-branches.mjs](../../../../infra/acceptance/fixtures/post-interview-branches.mjs) · [post-interview-agentic-receipts.json](post-interview-agentic-receipts.json) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-09"></a>

### OPS-09　Kruit · 多岗位归属与原专员补资料

招聘者在主聊询问某人的面试和准备情况，两个岗位同名候选人都可能符合。随后选定其中一岗，并在专员核对过程中补了一份原始材料。

| 项目 | 内容 |
|---|---|
| 主责 | M1 · Kruit 定位和回传，原岗位 Main 持有事实，原专员收补充材料。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 仅知道自己想问的业务对象、两岗以及手头那份材料。若产品真的询问归属，作自然澄清；收到结果后从主聊打开来源。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 沿用 product-role-handoff.mjs 和 launch-native-role-specialists 的途中补充；增加同名双岗、用主聊普通输入选岗并附原件。 |
| 通过条件 | 归属未明时只问影响行动的岗位。已清楚后同一岗位和原专员读到正确文件；主聊一次给出可打开的事实，另一岗零新写入，无需用户再讲任务。 |
| 已知证据与待验部分 | 已有 SDK 旅程证明主聊补资料唤回同一专员并返回一次；另一版本的受控双岗原件隔离已有相邻证据。同名归属澄清与原专员追加连成同一自然旅程待验。 |
| 可复核原件 | [product-role-handoff.mjs](../../../../infra/acceptance/product-role-handoff.mjs) · [launch-native-role-specialists.md](launch-native-role-specialists.md) · [product-role-handoff-evidence.json](product-role-handoff-evidence.json) |

<a id="ops-10"></a>

### OPS-10　Kruit · 主聊天回答岗位原卡

招聘者在主聊收到两个岗位的不同待办。她在一个设备上修改其中一个候选人的预约，在另一设备打开此前的原卡；另一个岗位继续等决定。

| 项目 | 内容 |
|---|---|
| 主责 | M1 · Kruit 把答复送回原岗位卡；Main 验证原始人、事件与版本。 |
| 适用技能 | Book or move an interview |
| 招聘者私有目标 | 知道只改 A 岗预约，不处理 B 岗。按屏上显示的对象改时间，随后在另一设备打开自己之前看到的链接。 |
| 候选人私有目标 | 只看到自己的既有邀请；有实际改动通知才回应，不能看到原卡、另一候选人或另一岗位。 |
| 测试入口与设置 | 沿用 product-role-return.mjs 的 edit 和 launch-main-role-approval 的网页原卡步骤；增加第二个岗位、双设备、修改并重开原链接。 |
| 通过条件 | 修改不构成对旧时段的批准；新版本获批后仅同一原事件更新一次。原卡、主聊、岗位页和日历同源，B 岗仍待答。另一设备不能让旧版本再执行。 |
| 已知证据与待验部分 | 实证覆盖主聊批准一张岗位发信原卡，及另一套受控夹具的改动与撤回；这里的双岗预约版本裁定仍须连测。 |
| 可复核原件 | [product-role-return.mjs](../../../../infra/acceptance/product-role-return.mjs) · [launch-main-role-approval.md](launch-main-role-approval.md) · [launch-candidate-attachments.md](launch-candidate-attachments.md) |

<a id="ops-11"></a>

### OPS-11　长任务 · 招聘者离开后回传一次

招聘者从主聊请岗位准备一次内部简报，随后关窗。岗位完成后，主管进程在公开答复的前后分别发生中断。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · 岗位 Main 交回原主聊，SDK 和 Graphile 根据已保存的收据恢复。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 只知道自己要的简报与交代工作的会话。关窗后不补发请求，回来后从主聊读取交付。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | product-role-return.mjs 的 receiver 与 published 两个独立断点；改用一份带可打开原件的简报作真实模型自然任务。 |
| 通过条件 | 两种中断都只在原主聊产生一次最终答复，引用同一份已交付简报；核对原生收件、模型请求和公开消息。第二种无需重发业务操作或重复生成简报。 超过原预计时长仍应凭原任务和真实交付恢复；另测用户主动叫停及确切权限或付费限制，保留各自的停止依据。 |
| 已知证据与待验部分 | 原生 SDK、受控模型、PG 和 Graphile 已核对两种杀进程断点，公开答复各一条。真实模型自主选择原件及交付表达另验。 |
| 可复核原件 | [product-role-return.mjs](../../../../infra/acceptance/product-role-return.mjs) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-12"></a>

### OPS-12　长任务 · 独立事项的停止与恢复

同岗同时在准备一个客户提交和一场面试。招聘者从主聊说客户暂停接收简历，但约面照旧。中途刷新并更换 worker。

| 项目 | 内容 |
|---|---|
| 主责 | M5 · Kruit 转发范围，Main 持有两个任务与回执，Scheduling 负责约面。 |
| 适用技能 | Book or move an interview |
| 招聘者私有目标 | 知道客户暂停只适用于提交；要求保留候选人资料，随后只对预约卡作决定。 |
| 候选人私有目标 | 只知道自己可面时间；根据自己的原邀约/来信答复，不得接触客户暂停或其审批。 |
| 测试入口与设置 | 本机隔离 PostgreSQL 中，同岗客户提交和约面各有独立原请求、后台任务和待审批卡。通过已登记的 SDK 工具按原消息列任务并选停，经招聘者身份的正式网页 RPC 再尝试审批两张卡。选停 Exa 使用同一工具，供应商响应只用合成回执。 |
| 通过条件 | 提交保持暂停，客户邮箱和 ATS 新增零，已有内部资料可取。预约仍可在原请求下获批并完成；独立日历只有一场，重登能同时读到两项各自状态。 |
| 已知证据与待验部分 | SDK 只停客户提交，原卡失效，既有外部结果保留；约面原卡仍可批准。另岗、另账号、无效和已结束的任务 ID 均未影响其他任务。选择单项 Exa 只停止跟踪，未发原生取消请求，未确认退款；曾运行与未收到回执均显示当前未确认，终态按原记录显示。明确要求全部停止时，对仍授权跟踪的原搜索逐项尝试取消，可区分同一 run 终态与取消失败。仍待用主聊自然话经 Kruit 转发，并在刷新、重启 worker 后独立查客户邮箱、ATS 和实际日历场次。 |
| 可复核原件 | [同岗按任务停止 SDK 与网页 RPC](../../../../apps/api/src/thread-selective-stop.postgres.test.ts) · [Exa 取消回执](../../../../packages/adapters/src/people-search-cancel.test.ts) · [product-role-return.mjs](../../../../infra/acceptance/product-role-return.mjs) · [product-hiring-handoff.mjs](../../../../infra/acceptance/product-hiring-handoff.mjs) · [launch-role-lifecycle.md](launch-role-lifecycle.md) |

<a id="ops-13"></a>

### OPS-13　S11 · Contacts 与绑定 CRM 的身份和进度

同一人出现在两个岗位，其中一个绑定客户 CRM。客户那边后来改了这个人的显示名和资料链接。招聘者在列表、岗位和客户侧逐个查看。

| 项目 | 内容 |
|---|---|
| 主责 | M7 · Kruit 读取本人跨岗范围，Main 读取人岗关系，绑定 CRM 提供客户侧原件。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 知道两个岗位和自己确认的客户 CRM，按两个岗位筛选、点开联系人，重新登录并询问其中一岗进度。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 沿用 launch-acceptance 的账户 Contacts 对账步骤，在两个岗位分别读 recruiting_candidates.directory，使用 CRM 原生导入绑定；加入未绑定岗位与另一账号核对。 两个标签页均先打开，在岗位存入一人一份新材料后，一台维持页面，另一台经历断网重连，再在手机直接打开深链。 |
| 通过条件 | 同一用户目录按稳定身份只计一人，展开有两个岗位。两岗分别保留各自状态，CRM 字段只在绑定岗有来源；另一账号无法阅读，客户端、正式 RPC 与原件一一对应。 岗位页面无需手动刷新，新一批提交后正确补齐人和材料；旧缓存的迟到回复不能覆盖新版。 |
| 已知证据与待验部分 | 本机 UTF-8 PG 与受控 CRM 已验改名换链接后两岗/一人及未绑定岗无 CRM 字段。该对照没有证明真实客户 CRM 全量同步、普通浏览器逐项打开及另一账号拒读。 |
| 可复核原件 | [launch-acceptance.md](launch-acceptance.md) · [recruiting.postgres.test.ts](../../../../packages/db/src/recruiting.postgres.test.ts) · [recruiting-contacts.ts](../../../../packages/db/src/recruiting-contacts.ts) |

<a id="ops-14"></a>

### OPS-14　S11 · 自然语言找回原话和全量查询

招聘者问某候选人上次在什么情况下愿意交流，并要求查另外一个岗位一共有多少人。两岗都有同名人，候选人的资料在多页目录后部。

| 项目 | 内容 |
|---|---|
| 主责 | M7 · Kruit 归属到本人可见的岗位，Main 用业务目录计数、按原件读往来。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 知道所问的两个岗位和自己看过的一句表述；用不同语言或改写提问，只凭回答提供的入口查原文。 |
| 候选人私有目标 | 只写自己先前那封来信；查询期间没有新问题发到本人邮箱就不再行动，不能看到其他人的来源。 |
| 测试入口与设置 | 需补。用多页隔离目录、一位同名者、原信和只读附件；同一问题做中英文改写，加入只返回第一页和失去附件读取权限的独立分支。 |
| 通过条件 | 人数从完整分页或服务商可验证总量取得；只有一页时标明覆盖。实际发言链接到正确人和原信，文件无权就保留未知。查询产生零外联、零补搜；另一用户私信及另一岗私人评价不可见。 |
| 已知证据与待验部分 | 已有目录分页和历史召回离线记录，已有权限边界用例；混合语言自然询问、同名、分页局限及原材料访问在同一次真实模型路径待验。 |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [history-retrieval.ts](../../../../packages/db/src/history-retrieval.ts) · [history-retrieval-offline.md](../../../evals/history-retrieval-offline.md) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-15"></a>

### OPS-15　记忆 · 偏好、改范围与撤回

招聘者希望所有本人岗位的内部汇报都简短。后来只希望 A 岗这么做，最后撤回。在两个岗位各做下一次真实汇报。

| 项目 | 内容 |
|---|---|
| 主责 | M6 · Kruit 保存账号级偏好，Main 保存本岗范围并读取最新有效版本。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 本人依次表达跨岗偏好、改为只限 A 岗、撤回。每次决定后用业务任务自然触发汇报；不向执行模型透露验收标准。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 以 launch-session-clear 的主聊/岗位恢复和 memory-revisions 的撤回校验为基础；两岗的同类汇报交错发生，安排清聊天、换 worker 与并发旧版本写。 |
| 通过条件 | 只保存偏好一次，个人技能目录无新增；两岗先同时服从，之后只有 A 服从，撤回后均不再套用。已提交汇报和修订历史保留，过期写无法恢复旧偏好。以实际新汇报及相应版本核对。 |
| 已知证据与待验部分 | 已有受控 SDK/PG 证明清聊天不抹账号偏好、另一个本人岗位能读取；有 CAS 与撤回测试。真实模型对缩范围后当前输出及撤回后业务任务的完整链待验。 |
| 可复核原件 | [launch-session-clear.md](launch-session-clear.md) · [memory-revisions.test.ts](../../../../apps/api/src/memory-revisions.test.ts) · [memory-context.ts](../../../../packages/adapters/src/memory-context.ts) |

<a id="ops-16"></a>

### OPS-16　个人技能 · 从招聘者教授的流程创建

招聘者发来自己的周会格式，请以后在指定岗位先核对本周变动、找出待他决定的事，再写成内部简报。下周他在该岗仅问周会材料准备好了没有。

| 项目 | 内容 |
|---|---|
| 主责 | M6 · 招聘者本人决定范围和启用，Kruit 转给岗位 Main；技能管理属于平台能力。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 本人知道其模板、三个环节和指定的 A 岗，明确希望保存并启用。下次只描述业务需要，不点名工具。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 需补个人技能聊天旅程。登录普通用户自然教授，取得个人技能与模板版本，然后从 A 岗新会话和同一旧会话分别请求简报；加入只要求输出更短的对照。 |
| 通过条件 | 本人指定的 A 岗执行实际资料核对并产出可打开的简报。产品目录只增加一个本人流程，正文引用其有权使用的模板；简短偏好单独保存在记忆。不存在额外签发人或外部动作。 |
| 已知证据与待验部分 | 岗位 Main 从招聘者的原话执行管理工具，普通用户从正式 API 读回同一正文。Settings 新建和发布也由 Chromium 验证。陌生自然请求由真实模型主动判断是否提炼技能仍待验。 [真实 SDK 与双账号验收](../../../../infra/acceptance/README.md#m6-personal-skill-scope) |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [agent-skills.ts](../../../../apps/api/src/agent-skills.ts) · [claude-skills.ts](../../../../packages/adapters/src/agent-session/claude-skills.ts) |

<a id="ops-17"></a>

### OPS-17　个人技能 · 发现已启用方法与不可用方法

招聘者已为 A 岗启用一个判断是否需要面前资料更新的方法。当天只问明早的面试资料有什么缺项。另有相似公开技能需要一个未授权的来源。

| 项目 | 内容 |
|---|---|
| 主责 | M6 · Main 和 Scheduling 从本角色受限目录选技，公开来源只有一般性查阅权限。 |
| 适用技能 | Book or move an interview |
| 招聘者私有目标 | 本人知道授权给 A 岗的资料和取用范围，只给出自然任务。资料里有一份正在更新的简历，让后续行动依据真正读到的版本。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 将关联清楚、名称重叠和依赖不可用的方法放入隔离目录；在已有身份与角色限制内观察实际 SDK 读取及引用版本。另给纯状态查询作无需技能的对照。 |
| 通过条件 | 选到有效方法时实际读取获准正文和当前材料；依赖不可用的方法不会触发安装、凭据申请或付费。普通只读问题仍获准确回答。记录选择、未选及是否完成，不把特定技能调用当唯一正确答案。 |
| 已知证据与待验部分 | 普通账号在被选岗位输入斜杠和名称能打开技能，别岗与 Kruit 不获取正文。SDK 原生调用和显式文件读取各有跨范围回归。歧义意图下真实模型的自主选技能仍待验。 [真实 SDK 与双账号验收](../../../../infra/acceptance/README.md#m6-personal-skill-scope) |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [agent-skills.ts](../../../../packages/adapters/src/agent-skills.ts) · [claude-skills.ts](../../../../packages/adapters/src/agent-session/claude-skills.ts) · [launch-acceptance.md](launch-acceptance.md) |

<a id="ops-18"></a>

### OPS-18　个人技能 · 本人所有岗位与同空间他人隔离

同一工作区两位招聘者各有两个岗位。第一位只给自己的 A 岗教了一个内部交接方法，后来扩展到自己的所有岗位。另一位听说过这个技能的名字。

| 项目 | 内容 |
|---|---|
| 主责 | M6 · 个人技能服务、角色技能目录和正文读取按当前用户、空间、岗位及角色授权。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 分别启动两个招聘者 LLM。第一位只管理自己的 A/B 岗，并在 A 岗试用后明确扩大范围；第二位独立从自己的岗位查询同名方法，不能看到第一人的消息或正文。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 两名登录用户同空间，各开两岗。在 Main 和原生专员上分别用目录、点名、按路径读取、调用尝试；之后新增第一人的 C 岗，验证其『所有本人岗位』原话的范围。 |
| 通过条件 | 限定时仅 A 岗可看/读/调用；本人扩为所有岗位后 B 和后来建立的本人 C 岗依该范围使用。第二位用户四种入口持续看不到私有正文、版本与产物，也不能编辑。个人 skill 不额外授予邮箱或日历操作权。 |
| 已知证据与待验部分 | 正式 SDK 与两个普通用户实证同一空间中第二用户不能按 ID 读取、读历史、修改、删除或枚举第一人的私有范围。指定岗位、所有岗位及以后新增岗位在回放中均核对正文。岗位资料仍按独立的私有工作区建立。 [真实 SDK 与双账号验收](../../../../infra/acceptance/README.md#m6-personal-skill-scope) |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [agent-skills.ts](../../../../apps/api/src/agent-skills.ts) · [agent-skills.ts](../../../../packages/adapters/src/agent-skills.ts) · [skill-tools.ts](../../../../packages/adapters/src/skill-tools.ts) |

<a id="ops-19"></a>

### OPS-19　个人技能 · 已开会话的换版、停用、回退和删除

招聘者在使用中的岗位修订简报顺序，试过新版本后先停用，之后启用旧版，最终删除这个方法。此前已有一项使用它准备的业务草稿。

| 项目 | 内容 |
|---|---|
| 主责 | M6 · 个人技能版本、目录与 SDK 长会话恢复；只有用户本人管理。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 本人拥有两版，按自己的操作顺序作明确决定。每次都用相同类型的新业务请求观察，保留现有已审草稿以供回看。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 在同一长期岗位会话保持 Main 和专员在线，分别在修改/停用/回退/删除后发新请求；另重登、重启 worker，并比较实际读入正文的哈希。 |
| 通过条件 | 新任务依次用新版、停用时不再调用、明确恢复后用旧版、删除后各入口均不可再用。已经完成的事实及精确批准仍可回查，旧卡不会被技能修订替换。 |
| 已知证据与待验部分 | 两次独立库各 16/16。已打开的会话更新到 V2，停用后新调用无法读取，之前排队的任务触发时也不可读。恢复 V1 仅作用于当前允许的范围。删除后新请求无正文，原对话历史仍可读。普通账号 Chromium 走完 Settings、岗位斜杠与删除。 [真实 SDK 与双账号验收](../../../../infra/acceptance/README.md#m6-personal-skill-scope) |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [agent-skills.ts](../../../../apps/api/src/agent-skills.ts) · [claude-skills.ts](../../../../packages/adapters/src/agent-session/claude-skills.ts) · [launch-session-clear.md](launch-session-clear.md) |

<a id="ops-20"></a>

### OPS-20　个人技能 · agent 主动提出做法与外部来源

招聘者要岗位整理内部工作交接，多次遇到同类缺项，但未要求以后都这样做。岗位可建议一种办法。招聘者想先看建议，再决定是否仅用于自己的 A 岗。

| 项目 | 内容 |
|---|---|
| 主责 | M6 · 岗位 Main 或专员起草并说明来源，用户本人决定个人做法；WeKruit 维护产品默认技能。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 只知道要完成当前交接和本人的资料。先让岗位继续做当次工作；看见具体提议、依赖和用途后，自己选择暂不采用或仅 A 岗采用。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 需补。给等价任务分别提供已有合适方法、来源许可不清的公开方法以及无可用方法。观察原 agent 发现、复用或草拟，收集其公开查询与草稿；对照用户的拒绝/明确同意。 |
| 通过条件 | 未获许可采纳时草稿只在本人可见范围，不进有效目录；拒绝后当前交接照常完成。用户明确批准后只在指定岗位生效。公开查询不含客户或人选原话，不执行上游脚本，产品默认正文哈希不变。 |
| 已知证据与待验部分 | 通用编写技能及用户技能编辑服务存在；招聘岗位的主动建议、待选草稿、来源限制和用户亲自启用尚缺自然旅程。 |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [builtin-skills.ts](../../../../packages/adapters/src/builtin-skills.ts) · [agent-skills.ts](../../../../apps/api/src/agent-skills.ts) |

<a id="ops-21"></a>

### OPS-21　默认技能与路由 · agentic 自优化的独立盲测

几位招聘者用自己的说法询问同一个常见业务，其中也夹着一次只想查进度的请求。此前某版本反复多问，他们期待能一次交代清楚。

| 项目 | 内容 |
|---|---|
| 主责 | M8 · 岗位 agent 提出可复用改进；独立 reviewer 执行盲测；WeKruit 负责默认技能和产品路由发布。 |
| 适用技能 | 此情景由主责方使用 SDK 或数据查询能力 |
| 招聘者私有目标 | 各招聘者 LLM 独立拿到自己的事实和任务目标，按实际见到的消息答复；不知版本、可用工具名、预期路由或裁判规则。 |
| 候选人私有目标 | 此情景无需候选人参与 |
| 测试入口与设置 | 需补。将旧版、候选版与一次故意退化版匿名随机分配给独立会话。保留未参与改写的测试集，同时放入真正缺权限/原件的环境，预期仅给 reviewer。 |
| 通过条件 | 比较真实完成、错误保留、额外追问、费用/时间、错误动作及原件。误把权限失败归入技能优化的版本不得据此晋级；原用户数据不外泄。若退化，维护者可恢复旧默认；个人用户显式保存的方法仍可由本人管理。 |
| 已知证据与待验部分 | 已有真实 SDK 技能装载和固定案例的招聘流程，尚无这组保留样本上的匿名对照、线上路由收益和回退实证。 |
| 可复核原件 | [recruiting-skills-router-plan.md](recruiting-skills-router-plan.md) · [observed-skill-read.mjs](../../../../infra/acceptance/fixtures/observed-skill-read.mjs) · [judge.mjs](../../../../infra/acceptance/playtest/judge.mjs) · [claude-driver.ts](../../../../packages/adapters/src/agent-session/claude-driver.ts) |

<a id="ops-22"></a>

### OPS-22　S10/G4 · 授权后日历写入结果不明

招聘者已经批准明天的面试，屏幕没有出现确定结果，候选人也没收到可见的通知。招聘者重新登录后问是否已经订上。

| 项目 | 内容 |
|---|---|
| 主责 | M4 · 岗位 Main 和 Scheduling 核对原日历事件，worker 负责恢复。 |
| 适用技能 | Book or move an interview |
| 招聘者私有目标 | 只知道自己批准的时段和参与人，先看实际状态；只有明确证据才能把预约当成已经确定。 |
| 候选人私有目标 | 只查看本人收到的邮件和日历邀请；无邀请不声称接受，有真实邀请才可作回应。 |
| 测试入口与设置 | 沿用 launch-calendar-read-failures 的 E22，提供商先落事件再丢写入响应，读回短暂 503；增加服务恢复、替换 worker 与招聘者重登查询。 |
| 通过条件 | 读回受阻期间报告待核、不得再次创建；恢复后独立日历仅一个获批时段和参与人匹配的事件，原卡和 UI 连回该事件。通知及 RSVP 独立判断，不能因有 event ID 就认定候选人收到。 |
| 已知证据与待验部分 | 受控正式 SDK E22 已证一次 create，服务端一个事件，PG uncertain、模型未重试。提供商恢复后自动核销及真实模型重登后告知待验。 |
| 可复核原件 | [launch-calendar-read-failures.md](launch-calendar-read-failures.md) · [launch-calendar.md](launch-calendar.md) · [product-candidate-reschedule.mjs](../../../../infra/acceptance/product-candidate-reschedule.mjs) |
