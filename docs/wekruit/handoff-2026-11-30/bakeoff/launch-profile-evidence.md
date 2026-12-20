# 123 人岗位的履历核查

招聘者在两个独立岗位各导入同一批 123 份候选人记录。两位同名 Alex Rivera 有不同的履历链接。招聘者要求核实两项硬条件，分别是主导工业机器人安全认证和具备专业西班牙语能力。Codex 阅读履历原文和产品返回值，操作已安装的 Claude Agent SDK，再核对登录后的 Results、岗位公开消息和 PostgreSQL。两个判断服务均使用针对完整请求准备的隔离响应。本次验证覆盖身份、资料传递、结果保存和显示，线上判断模型的能力仍需另测。

| 条件 | 招聘者实际看到的结果 |
|---|---|
| 第一个岗位未配置判断服务 | 导入的 123 人全部显示服务不可用、尚未核查。指定两位 Alex 和 Jordan 重查，三人均返回未核查。 |
| 第二个岗位在保存要求时已启用两个判断服务 | 两页 Results 与数据库逐人一致。120 人的资料无法读取，各自注明原因。另三人的完整资料送交判断，通用判断只收到机器人认证问题。 |
| 两位 Alex 姓名相同，中文证据在履历末尾 | 两份原文分别有 7,363 和 7,359 个字符。第一位在第 6,000 字之后写明主导认证、西语为母语，两个条件均获肯定。另一位在末尾写明从未主导认证，资料也未说明西语能力。原始链接、核查结果和公开列表逐人对应。 |
| Jordan 的语言服务未返回结果 | 修前工具将三人都列为已核查，Results 漏掉 Jordan 的语言条件。修后只列两人完整核查，并列明 Jordan 缺西语结果。资料未说明其是否主导认证，公开岗位名单分别显示「资料未写」与「尚未核查」。 |
| 招聘者关闭独立语言服务，重查两位 Alex | 两人均得到这一次的认证评估，两人的西语条件均列为尚未核查。通用判断服务没有接收到西语问题。 |

第二个岗位为 `fe50f4aa-e60c-4406-887e-deb6630212bf`。岗位公开名单 `cmx3s8ufg000yq9qim4rtyd5r` 列出三个不同履历链接。此轮未给候选人打新等级。供应商请求、配置变更前后工具回执、两页 Results 和数据库快照已逐项复核。检查点还覆盖中英文名单中的未核查提示，以及第一项要求尚未核查时如何显示另一项已取得的证据。[结果生成](../../../../packages/adapters/src/recruiting-criteria-check.ts) · [公开名单](../../../../packages/adapters/src/turn-end-guard.ts) · [419 项清单](state-machine-checklist.csv)

## 在 Results 网页逐人核对

通过普通登录进入原来两个合成岗位的独立数据库副本。打开岗位的 Results 后，Chrome 显示 123 名候选人。先加载完整名单，再使用候选人详情的 Next 逐人查看第二个岗位的 123 份记录。未向线上模型、搜索服务或外部邮箱发送请求。

网页复现了一个 Results API 对账发现不了的错误。Alex 的 API 首行写机器人认证达标，第二行写西语尚未核查。原网页将这两行合并到了一个绿色的 Match 按钮。修复后，表格中的 Criteria 和详情中的 Agent assessment 都逐条使用已存状态，能区分 Match、Gap、Unknown 和 Not checked。通过 5 个测试文件共 50 项测试、网页 TypeScript 检查以及 Vite 生产构建后，在修后构建做了以下实测。

| Chrome 中实际查看的记录 | 界面与原件核对 |
| --- | --- |
| 第二个岗位所有 123 人，含停用语言服务后重查的两位 Alex | 123 个详情身份和每一项状态均与同阶段的 Results API 相符。120 人显示 Not checked，原因是 profile not read。Jordan 的机器人条件为 Unknown，西语为 Not checked。Alex 0001 的机器人条件为 Match，Alex 0123 为 Gap，两人的西语均为 Not checked。每人详情均有自己的履历链接。 |
| 第一个岗位中同名的两人 | 在 Results 搜索 Alex Rivera 得到两个可区分的履历链接。启用语言服务所得的既有记录中，0001 是机器人 Match、西语 Match；0123 是机器人 Gap、西语 Unknown。它们分别对应第七车间的认证记录与门店招聘记录。 |
| 招聘者能看到的依据 | 该批 123 人的条件行均无出处链接、摘录或可展开的依据。每人有整份履历链接。上游判断请求保留了完整原文，不能据此称招聘者已经在网页看到支持各条判断的原文。 |

E47 关于显式提示未核查的要求已在实际 Results 详情验证。原计划还要求已核查的人能看到逐条依据。P3 要求给出判断所依据的材料，并未指定每个条件必须带独立 URL。当时这批已保存的判断只展示了每项条件和结论。下节记录了新岗位重新核查的结果。GAP.9 的独立语言服务、两份不同身份的输入、返回缺项以及关闭服务的行为均已核对；线上语言模型准确率未测。[P3 原文](bundle/CLAUDE.md) · [招聘者原始期望 E47](plan/22-recruiter-expectations.md)

隔离原件目录为 `/tmp/rakazo-rc16-profiles`。修前的已重新构建页面记录在 `results-current-first-detail.txt`。修后全员详情为 `results-fixed-rendered.json`，同阶段 Results API 为 `api-without-language.json`。明确的 Results 入口与表格勾开 Criteria 后的可见文本见 `results-explicit-results.txt`、`results-visible-table-criteria.txt`；同名正对照见 `results-control-alex-list.txt` 和 `results-control-rendered.json`。


## 逐项依据从完整履历到 Results

P3 要求对完整履历逐项判断，并说明依据。E47 要求人多时明确指出谁尚未核查。GAP.9 还要验证语言条件独立送审，核对与该人有关的真实资料。旧的供应商响应只有选项、概率或置信度，数据库与公开 Results 也只保留了结论。无法从这些旧结论还原当时选用的原句。[P3 原文](bundle/CLAUDE.md) · [招聘者期望](plan/22-recruiter-expectations.md)

通用判断现在在原来每人一次的请求中读取完整履历，并为各项判断选择最相关的原文段或「无依据」。独立语言 Worker 同样从当前人选的全文中选择。产品按选段编号取回原文，在写入这位候选人当前岗位版本的 criteria 字段前再次校对。公开 Results 沿用既有评估字段和可展开详情。旧记录或仅返回结论的语言服务会保留原状态，具名条件旁会标明未提供依据。各条件没有单独的网页链接时，招聘者仍可打开此人的整份履历。语言服务要部署本文核查的 Worker 版本，才能返回它所选的原文。[现有上游判断协议](https://api.typesafe.ai/redoc) · [通用与语言判断](../../../../packages/adapters/src/judge.ts) · [语言 Worker](../../../../infra/cloudflare/language-judge.js) · [Results 详情](../../../../apps/web/src/features/recruiting/AssessmentCard.tsx)

新建的隔离岗位 `96c75436-330d-41ec-a451-d83b0382dd58` 从真实产品入口导入 123 人。Codex 独立阅读三份可取得的原始履历并选择判断和原文。Claude Agent SDK、独立 worker、PostgreSQL、普通 Results API 和登录后的 Chrome 运行正式产品代码。判断服务的上游模型响应与资料 HTTP 站点由本地合成服务提供。两种判断均实际收到三份完整资料，每人各一次。三段被选中的原文逐字通过 PostgreSQL、Results API 和 Chrome 核对。

| 招聘者打开的人选 | 展开的条件依据或缺失状态 |
|---|---|
| Alex Rivera，0001，履历 7,363 字符 | 机器人认证显示 Match，展开为「在第七车间主导了工业机器人的安全认证。」西语显示 Partial match，展开为「语言：西班牙语，母语，出具专业口译证书。」两段证据都位于这份履历末尾。 |
| 同名 Alex Rivera，0123，履历 7,359 字符 | 点击 Next 后，机器人认证显示 Gap，原文为「负责门店员工招聘，从未主导工业机器人安全认证。此材料未说明西班牙语能力。」西语返回 Unknown，并显示 No evidence provided。第一个 Alex 的文字没有出现在此人详情。 |
| Jordan Chen，0122，履历 170 字符 | 机器人认证完成判断，结论为 Unknown，详情注明没有依据。语言判断没有返回结果，西语显示 Not checked。 |
| 其余 120 人 | 资料站点逐人返回无法读取，数据库与 Results 全部显示 Not checked / profile not read，均无判断摘录。Chrome 抽查其中一位看到相同原因。 |

123 人的身份、状态与公开 API 已全量对账，其中两人两项均完成核查，一人只完成一项，120 人资料未读。独立语言 Worker 的真实分级逻辑在本地执行；线上模型的判断质量、获取 123 份均可读长履历时的吞吐量与额外输入成本未在此轮测量。

本轮隔离原件位于 `/tmp/rakazo-evidence-final`。原履历为 `profile-records.json`，通用与独立语言服务的原始选择为 `judge.jsonl`、`languages.jsonl`、`languages-returned.jsonl`。数据库与公开两页 Results 为 `saved-whole.json`、`api-whole.json`。四种详情状态见 `chrome-first-expanded.txt`、`chrome-opposite-after-next.txt`、`chrome-jordan.txt`、`chrome-unread.txt`。可在此目录运行 `python3 review.py` 复核全员身份、原文、状态、渲染结果。核对摘要为 `final-review.json`。

## 页面显示已保存的逐条件判断

正式 Results 从评审保存的条件、结论和证据构造详情。数据库标明整份资料尚未核查时，页面直接显示该状态。共享语言的展示文案可以修改；一条故意将摘要写为“满足”、将已存判断写为“未核查”的回归仍显示未核查。

在隔离产品副本重新构建网页后，Chrome 逐人打开 123 份资料。123 个候选人身份和所有逐条状态均与此前核准的记录相同，120 人为整份资料未核查。在另一个岗位，两位同名 Alex 仍可区分。第一人的认证为 Match，引用“在第七车间主导了工业机器人的安全认证。”；第二人为 Gap，引用其门店招聘经历。首人的西语为 Partial，附原文；第二人为 Unknown，缺少原文。两人的引文均只出现在本人的详情中。

## 原生 Exa 回执进入当前岗位

12 月 1 日检查当前产品时，语言服务的配置探测能回答问题，但岗位收到 Exa 完成回执后没有把候选人资料交给它。已把这一判断接入既有的岗位资料任务。岗位先保存 Exa 人员、等级、分数、逐项解释和来源，招聘者立即能打开。语言硬要求只有在 Exa 对当前条件有归属明确的支持、专用服务确认所需水平、给出的引文又逐字存在于此人资料时才计数。已保存的 Exa 原判断和语言原文可在同一人同一条件下展开。

| 独立复跑 | 实际看到的结果 |
|---|---|
| 两个消费者同时收到同一页 | 两个队列消费者都成功退出，受控 HTTP 语言服务共收到一次请求，含两位同名候选人的独立原文。桌面 1440px 和手机 390px 同时显示由 0/2 到 1/2。89 分那位能展开本人的原句，95 分那位保持待核，仍能查看其 Exa 解释和链接。 |
| 服务第一次只返回一人 | 数据库先保留第一人的原句和原请求归属。队列自动重试时，服务只收到第二人。完成后仍为 1/2。再次读取原回执时原件指纹一致，搜索次数和语言调用均未增加。 |
| 普通岗位没有语言硬要求 | 原有的双标签寻访验收在另一个新库通过，能从已归档的人选打开正确的详情。 |

三轮均使用正式 PostgreSQL、Graphile worker、API 和普通招聘者的浏览器会话。Exa 完成回执与语言服务回答来自隔离测试，无外部费用。首次两人同批的证据文件为 `/private/tmp/rakazo-m2-language-YH1jAm/two-tab-evidence.json`，掉项补跑文件为 `/private/tmp/rakazo-m2-language-PSwYTE/two-tab-evidence.json`（SHA-256 为 `b9c3c63597f2aa43c46e7f9f6a3464b88f6eabf9374f95492ad570a9e0961903`）。线上语言模型的判断质量仍需在真实授权旅程中复验。[复跑入口](../../../../infra/acceptance/product-search-results-tabs.mjs) · [同名与掉项情景](../../../../infra/acceptance/fixtures/spoken-language-results.mjs)


将投影租约提前到读取原件之前后，以显式标注语言类型的合成回执再次运行。两个 Graphile 消费者首次都成功完成，同一条件只调用一次语言服务。两个已打开的网页各收到两次岗位变更并显示 1/2。该次证据文件为 `/private/tmp/rakazo-m2-language-9PBKX3/two-tab-evidence.json`，SHA-256 为 `2faf7f4427bb0062bfe1b85cfd9b4528144a760b65e72ec8b8e422679920fb98`。

最新付费准入改动后的三次独立库复跑，均从招聘者浏览器实际点开了人选详情。证据文件名都是 `two-tab-evidence.json`，目录分别为普通条件 `/private/tmp/rakazo-m2-language-nEBfup`、并发 `/private/tmp/rakazo-m2-language-rh2HY1` 和掉项补跑 `/private/tmp/rakazo-m2-language-gi6cBu`。与对话中的首次观察相比，普通条件也校验了可展开的 95 分、原理由和本人链接。另在 PostgreSQL 里核对已校准目标的付费准入，修前可以额外找 2 人，修后先等已有两份原文的判断，实际还差 1 人时只安排 1 人。三项关联套件合计 42/42。[原请求与实际付费差额的回归](../../../../packages/db/src/recruiting-exa-evidence.postgres.test.ts)

### 中文请求、长履历和语言服务恢复

同一份源码在四个全新本机数据库依次覆盖普通岗位、同名并发、部分回答和整次服务故障。第四个岗位从普通招聘者在浏览器提交的中文原话开始。夹具按该条消息建立硬条件和目标。桌面与手机在搜索有了可保存的人员后都显示三人；语言核查尚未完成时显示 0/3 达标。独立 reviewer 对照了原 Exa 回执、保存页、三份专用语言 HTTP 请求和六张候选人详情截图。

| 可复用的验收条件 | 从原件和页面观察到的结果 |
|---|---|
| 服务完整中断、恢复时只返回部分结果 | 首次提交两人返回 HTTP 503。队列重试两人，服务只答一人，下一次只提交其余一人。第三人缺少可归属原文，一直保留待核。 |
| 两人同名，各自的来源、解释和分数能读回 | 89 分者的引文位于 7,117 字符履历的第 7,092 个字符之后。95 分同名者的本人原话只支持旅行问候。两端分别打开三人的详情，91 分者保有自己的链接和 Exa 原分。 |
| 重放与完成口径 | 同一请求核实 1/3，还差 2 人，两个已打开的页面同步更新。该搜索只创建一次，重放新增的搜索和语言判断均为零；招聘者收到聊天摘要或文件另有回执。 |

独立报告 SHA-256 为 `368db0e8e5630ca8219e0323be0860ccb7e8a454eea688f80226ac18f66cbcaa`。本机第四轮的 `two-tab-evidence.json` 在 `/private/tmp/rakazo-m2-language-XpoQk3`，SHA-256 为 `eed80b024d351811ea87b05668364bdb3c773cf801a271043ec98756d321839a`。Exa 与语言接口此次使用合成响应，中文条件由夹具显式分类。线上模型对未见请求的理解和核查质量须单独实跑。[复跑说明](../../../../infra/acceptance/README.md#search-results-and-language-recovery)

### 同一搜索的来源进度和终态

当前产品另有同一搜索从原生 SSE 来源到终态人员的受控浏览器回放。修前先有 A、B，重新连接时旧 A 和新 C 让旧收据累加到 4，两端还显示未翻译的消息键。修后保留原运行的事件 ID 和游标，旧的在途收据从同一运行的已有事件重建。终态或更新请求生效后，迟到的进度不能写回或发通知。同一批 103 个事件分次完整读取，重放整页仍能前进。中文和英文生产构建各验证了零更新与三条更新时侧栏和 Results 的实际文字。[原生解析回归](../../../../packages/adapters/src/people-search-runs.test.ts) · [双语浏览器回归](../../../../apps/web/e2e/recruiting-lingui.spec.ts)

原件目录 `/private/tmp/rakazo-m2-language-mj0xat` 保存修前 2 → 4。修后 `/private/tmp/rakazo-m2-language-WJV0KK` 的 `source-provider-receipts.json` 与桌面和手机截图逐一对应，显示 2 → 3。第三批 D 抵达时，同一 run 的终态已提交，游标仍为 C。两条人员记录中一人达标，一人待核，手机断网后重连读回同一份结果。测试没有发出聊天总结、再次付费创建或写回客户系统。绑定岗位内的候选人目录可见本地两人，旧合成 CRM 来源因权限检查返回错误。真实客户侧读写仍在 M7 验收范围。[浏览器回放](../../../../infra/acceptance/product-search-results-tabs.mjs) · [Exa 官方事件定义](https://exa.ai/docs/agent/quickstart.md)

后续在已授权的合成 CRM 组织复跑全部五种网页旅程，均完成。独立 HTTP 工具读取该客户两个岗位，目标岗保留一位 CRM 联系人和两位本地寻访结果，另一岗只显示自己的联系人。普通账号 51 次 CRM 查询均成功，实际 CRM 导入零次。该招聘者仅要求搜索。没有客户 CRM 网页或生产写回证据。五次运行原件索引 SHA-256 为 `e89bff4c6c81071624494161d735741a1f3d02b7e86db4fb8a3400126a05b854`。[复跑入口](../../../../infra/acceptance/product-search-results-tabs.mjs)

### 旧版真实 Exa 回执的证据范围

只读复核了三份已归档的真实 Exa 终态 JSON。表中“原生引用字段”统计 `output.grounding` 的字段记录，多个字段可能引用同一个网址。

| 私有原件 | 人数 | 逐项判断 | 原生引用字段 | 原件 SHA-256 前 12 位 |
|---|---:|---:|---:|---|
| `exa-proof-terminal.json`，首次搜索 | 1 | 1 | 9 | `c0cce92de53b` |
| `exa-recheck-terminal.json`，定向复查 | 1 | 1 | 1 | `fd0d41d0231a` |
| `away-live-r3/exa-terminal.json`，同一岗位续搜 | 1 | 2 | 10 | `706ce6bb76be` |

三份回执都早于语言专用字段。其中没有逐项 `verification_method`、完整 `source_profile_text` 或该正文的原生引用，也没有 Cloudflare 判词。它们能证明 Exa 曾返回逐项判断和原生引用。上面的双标签验收另外证明正式本机 worker、数据库与网页如何处理合成的具名原文。真实 Exa 能否为语言条件返回可归属的完整正文，以及线上 Cloudflare 是否能据此准确判定水平，仍待获授权的线上旅程验证。
