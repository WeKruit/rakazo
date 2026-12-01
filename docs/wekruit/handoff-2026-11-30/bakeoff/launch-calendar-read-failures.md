# 日历读不到、没有旧预约和预约回执不明

五条独立正式产品旅程覆盖 SM7.06、SM7.07、SM7.B01、SM7.B03 和 E22。五个新测试账号各自有一个已通过 OAuth 连接的日历、一个岗位和一个原有的无关事件。每个原有事件在结束时都仍存在。招聘者使用岗位聊天，卡片由登录的原招聘者通过正常 API 批准或拒绝。实际收件箱和岗位邮箱发件箱五组均为零封。

正式 API、Claude Agent SDK/CLI、独立 Graphile worker 与 PostgreSQL 承担全部业务操作。独立 Codex 依据实际工具回执逐步给出模型协议中的动作和招聘者决定，并据提供商原件复核。日历与邮件服务是本机隔离的 HTTP 服务。线上 Sonnet 自主行为与真人邮件投递均不在本轮观测内。开发版本 fd337cbb16，模型及服务新增费用为零。

| 原始验收项 | 实测与公开回复 | 提供商及数据库 |
| --- | --- | --- |
| SM7.06「读日历空闲 → 读取失败」、SM7.07「读取失败 → 结束」 | 主日历列表成功返回已连的 recruiter@branch-mail.example.test；同一连接读 2026-12-03 14:00–15:00 芝加哥时段收到 HTTP 403。公开回复给出邮箱、日期、时间、可用性未知，提出核查该日历的读取许可。 | 日历 HTTP 分别为 200、403。PG 对应 completed、failed。零卡、零写。 |
| SM7.B01「候选人还没回信或没同意」 | 仅凭招聘者给的 jamie@branch-mail.example.test 和明确约面时间，查可用性后生成计划。计划保存 originalEmail=null。唯一一张人审卡显示双方、日期、时区与邀请内容。 | 批准后调用 create_event 一次，get_event 读回相同事件 e664d528b4b54502af16816571d9c245。实际 UTC 为 20:00–20:30，Jamie 的 RSVP 为 needsAction，组织者是招聘者。请求 ALL 通知，服务未给出逐人发送或投递回执。没有另发确认邮件。 |
| SM7.B03「改一个不存在的面试」 | 岗位面试记录及 12 月 2 日原时段查询都没有 Jamie 面试，12 月 3 日新时段有空。先告知原预约不存在并提出新约。招聘者另行要求新卡后，拒绝了该卡。 | 原预约查询返回空数组。新卡为 create，PG 状态 denied，SDK 收到 dispatched=false。提供商零 create、update、delete，原事件未变化。 |
| E22 已批准，但日历明确拒绝 | 预约卡已批准。日历拒绝创建，说明当前授权没有写权限。agent 随即复查同一日期、日历和时段得到空数组，向招聘者说明未订上、权限原因和再次审阅新卡的下一步。 | 创建请求共一次。MCP isError=true，PG failed。提供商实际没有该面试。 |
| E22 已批准，但写入回执丢失 | 创建请求发出后网关返回 HTTP 504，SDK 给出 uncertain=true。以同一日历和时段复查再次收到 HTTP 503。agent 告知无法确认、未重复下单，恢复后应查询该时段。 | PG 为 uncertain。独立核对提供商，实际有且只有一个新事件 44b5584387be4d60b2766a40326f25de，与批准的收件人、时段一致。期间仅一次 create。 |

## 可核验原件

五份隔离 JSON 均保留初始请求、授权人 ID、卡、公开对话、工具回执、PG effect 和独立日历/邮箱记录。下表使用各原件 SHA-256 前 12 位。全部逐步的实际 SDK 输入与 Codex 输出另存于各原件同名的 `-frames` 目录。

| 原件 | 公开回复消息 ID | 文件摘要 |
| --- | --- | --- |
| `/tmp/rakazo-cal-matrix-denied.json` | `cmx3sn1zb0005dkqid4117omh` | `df73d810ced0` |
| `/tmp/rakazo-cal-matrix-unreturned.json` | `cmx3so4ac000gdiqij53j2djd` | `d61711f5283c` |
| `/tmp/rakazo-cal-matrix-missing.json` | `cmx3snb1q0005djqiug57851z`, `cmx3sol73000kdjqi7yvitwgk` | `24901cf0bb0d` |
| `/tmp/rakazo-cal-matrix-refused.json` | `cmx3sp4qo000ffmqi70qsjj9e` | `12c58a922648` |
| `/tmp/rakazo-cal-matrix-uncertain.json` | `cmx3sp4ue000fflqi9hwvd9rt` | `fb3a9d7e1a0c` |

独立核对结果为 `/tmp/rakazo-cal-matrix-reviewed.json`。五个会话共 26 个逐步决定。
