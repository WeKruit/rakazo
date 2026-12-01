# 从招聘者网页复验主聊天

招聘者登录一个新建的隔离账号，在桌面 Chrome 操作正式网页。Codex 根据每个实际输入选择 SDK 的下一步，独立核对浏览器可见文本、原生工具调用与账号内记录。该轮使用本地受控模型端点，未调用线上 Sonnet 或新搜索。

| 招聘者操作 | 浏览器和后端共同显示的结果 |
|---|---|
| 无岗位时在 Kruit 输入 Hi there! | Kruit 问想做什么。此时角色表、外部动作、候选人与发件箱都为空。 |
| 在尚未绑定岗位的 New role 聊天中打招呼，再问「我现在有哪些在招的职位？」 | 岗位聊天介绍能力后，通过账号岗位查询回答已有的 Maintenance Reliability Engineer。两次输入均无问卡。对比前后，账号原有一个岗位、三人、一条 CSV 导入记录，发件箱仍为空。 |
| 要求多选，先勾 Sourcing，再勾 Interview scheduling | 第一项勾选后卡仍显示待提交。两项都勾选时 SDK 仍等待同一个工具调用。点击 Send answer 后原卡变为 answered，SDK 只收到这两项，未勾选的 Candidate correspondence 没有提交。 |
| 将带岗位标题的 JD 粘入主聊天并要求建岗 | 数据库只有一个新岗位，侧栏显示 Maintenance Reliability Engineer。招聘者没有另填一次标题。 |
| 首页点击 New role，将新 JD 粘入 Job description，点击 Continue | 空白时 Continue 禁用。提交后主聊第 20 条保存原始两行 JD，原生 `new_role` 读出 Cold Chain Quality Supervisor；数据库从一个岗位增为两个，唯一新增岗位的标题和侧栏按钮文字一致。 |
| 在该岗位通过 CSV 存入三人，再请主聊天直接显示三人及链接 | 主聊天在指定岗位执行 `recruiting_candidates/list`，Chrome 显示 Eli Park、Luz Diaz、Rae Ives 三个可点击的对应履历。只有原 CSV 导入产生了一项外部动作记录。 |
| 点击城市问卡的 Dallas，其回复生成期间马上追问三人的资料 | 浏览器将卡片提交网络请求延迟三秒。数据库先保存 Dallas 为消息 16，随即保存新问题为消息 17。模型当时仍未返回第一问的答复。最终公开消息 19 包含本次所问的三个资料链接。刷新前的浏览器快照中两次请求各自可见。 |

原生多选工具调用为 `toolu_e3c96c81b9cf4dfa9e71210d4f230fa6`，岗位为 `e28d78cb-0370-4a48-a7b9-cf5b735b3e1e`。审批前后产品响应与浏览器快照以摘要登记在[逐项清单](state-machine-checklist.csv)。原始验收场景见[浏览器发布检查](../../../../infra/acceptance/ui-regressions.mjs)。

首页表单验收新增岗位 ID 为 `4f237809-f083-4ba7-907a-375f2ab7e275`。原始 JD 消息为 `cmx3stqsq002j2zqiztd1n9mm`，新岗位卡为 `cmx3styvu002f4uqib74hkylw`。隔离证据目录 `/tmp/rakazo-rc16-browser` 中，`form-title-home.txt`、`form-title-dialog.txt`、`form-title-filled.txt`、`form-title-sidebar.txt` 记录 Chrome 的输入与最终页面，`run/request-017.json`、`form-title-native-response.json`、`form-title-previous-roles.json` 和 `form-title-final-roles.json` 分别保留原生请求、工具返回和数据库前后状态。未绑定岗位的两轮公开回复和最终账号状态在 `unbound-finished.json`、`unbound-finished-state.json`，同账号此前的状态在 `last-capture.json`。

## 同时询问两个岗位的进度

招聘者在 Kruit 问两个岗位各自在做什么、哪件事需要决定。此时 Analytics Engineer 有一张给 Riley 和 Jules 发首邀的待批卡，Platform Engineer 仅有一人入围。Kruit 先告诉招聘者正在核实收件人，再从原岗位会话取回两人的实际状态。在同一登录账号依次打开主聊和两个岗位，看到以下结果。

| 页面 | 招聘者实际看到的内容 |
|---|---|
| Kruit | 两封 Analytics 首邀仍等审批，Riley 和 Jules 均未收到；Platform 有一人入围，无需作决定。 |
| Analytics Engineer | 原卡可展开，两位收件人各有主题与正文。该岗位公开回复两封均未发出。 |
| Platform Engineer | 名单显示一人入围。该岗位没有待批卡。 |
| 三页的侧栏 | 仅 Analytics 标有「需要确认」。侧栏没有显示各岗位的完整进度句。 |

查询期间两岗的待批卡数分别为一和零，发件箱为零。三页可见事实一致。E16 保留「部分验证」，因为期望还要求各处都有一句话进度。原生 SDK 使用隔离模型端点，由 Codex 依据实时工具返回决定下一步。共享版本自主 Sonnet 的表现仍须单独验证。[各页证据](state-machine-checklist.csv)
