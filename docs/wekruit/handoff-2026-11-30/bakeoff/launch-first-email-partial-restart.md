# USER.16 · A worker restart during a partially sent first-email batch

A recruiter approved a Platform Engineer campaign for Riley, Jules and Sam. Its sending provider recorded Riley's first email. The test killed the Graphile worker with SIGKILL. While the worker was down, the same provider independently sent Jules's first email. Its outbox contained two different provider message IDs when the replacement worker started. The recruiter clicked the original approval again and paused the remaining queue. The outbox still contained the same two messages.

These runs used normal signed-in product RPCs, Claude Agent SDK tool calls, PostgreSQL, and a synthetic Instantly service with its own clock and mailbox. The local Messages endpoint supplied controlled tool choices and quoted the native campaign read in public chat. The kill occurred after the campaign activation had a completed product receipt and while the provider still had first emails to send. The mailbox evidence establishes provider acceptance.

| What the provider returned after restart | Recruiter-visible campaign read | New approvals and independent mailbox readback |
| --- | --- | --- |
| First page contained Riley and Sam plus a continuation. Second page returned Jules. | Riley and Jules appeared under `emailed`, Sam under `notEmailedYet`. The source reported a complete read. | An approval addressed solely to Sam added one provider message. Repeating it left each of the three recipients with one message. |
| First page contained Riley and Sam plus a continuation. Second page returned HTTP 503. | Riley appeared under `emailed`, Sam under `notEmailedYet`, Jules under `unconfirmed`. The source marked the read incomplete. All three original addresses remained visible. | While the read was incomplete, a native attempt to prepare another send to Jules was refused before a new card or send. After the provider recovered, approving Sam added one message. Repeating the approval left three messages in total. |
| Same HTTP 503, then a new account-wide contact stop from the Analytics role after the Sam card appeared. | The same three statuses were visible. The account's completed contact-stop record identified Sam. | Applying the pending Platform card in the other chat returned HTTP 409. Applying the card in Platform recorded the recruiter decision. The send effect failed with the stored stop reason. Repeating the click left Riley and Jules with one message each and Sam with zero. |

Each read used the cursor returned by the provider, including on short pages. The status tool reconciled the rows it could read with the original recipients in the authenticated account's completed activation receipts for the exact campaign. The approval preview and dispatch require a complete recipient read. Reporting a recipient under `unconfirmed` grants no permission to send.

Before the change, the signed-in chat and native tool both omitted Jules when the second page was unavailable. Private red evidence is at `/tmp/rk-turn-fix/evidence/user16-send-v3.json`. The three corresponding frozen green runs are at `/tmp/rk-turn-fix/evidence/user16-pages-frozen.json`, `/tmp/rk-turn-fix/evidence/user16-503-frozen.json`, and `/tmp/rk-turn-fix/evidence/user16-stop-frozen.json`. Each includes the original card, worker PIDs, the native tool results, signed-in public messages, effects, independent outbox, and a per-recipient provider mailbox query. Focused red and green test logs are in the same directory.

## 从网页将排队中的首邀改为现在发送（E13、SM6a.21）

招聘者在 Analytics Engineer 岗位批准给 Riley 和 Jules 的两封首邀，要求按工作日排队。旧版网页的“现在发送”确认框列出了两个地址，却漏了主题和正文；点击后隔离邮箱确实收到了两封信。[修前确认框](/tmp/rakazo-rc18-sendnow-frames/page-2.json)

修后用两个独立账号从正式网页进入该岗位的邮件序列。确认框逐人展示收件人、主题、已填入个人信息的完整首封，并说明将提前发送。两次都在确认框打开期间修改了邮件服务里的数据。

| 改动 | 按旧确认时 | 重新查看并确认后 |
|---|---|---|
| 修改 Riley 的名字，使问候语随之变化 | 发件箱为空，发送时段和间隔与改动前相同。 | Riley 收到使用新名字的首邀。Jules 收到原稿。两人各一封。 |
| 只替换首邀正文，保留两个收件人的姓名、地址和主题 | 旧确认被拒，发件箱为空，工作日排期继续有效。 | 新确认框逐人展示星期二办公时间的文案。两封到信的收件地址、主题和正文分别与框内一致。 |

两次均由隔离邮件服务在模拟时钟 05:02 和 05:03 UTC 投递，两封相隔 60 秒。时钟继续推进，出箱仍各为两封。浏览器使用正式构建、产品 API、PostgreSQL 和独立 worker；模型协议和发信服务在本地运行。此次验证覆盖网页上的一次提前发送确认。[个性化变更原件](/tmp/rakazo-rc18-queue-retest-verified.json) · [只改正文后的确认框](/tmp/rakazo-rc18-queue-copy-frames/page-5.json) · [原排期和拒绝记录](/tmp/rakazo-rc18-queue-copy-frames/after-stale.json) · [逐人投递核对](/tmp/rakazo-rc18-queue-copy-verified.json)

另从岗位聊天测试了同一状态变化。招聘者先批准按工作日 09:00–17:00 排队联系两人，首邀当时零外发。随后说改成立刻发，SDK 另开一张审批卡，卡面列出两份完整正文、原定次日 09:00 和新的立即发送时间。第二次人工批准对应独立的工具调用。模拟邮箱的首封在接收任务两分钟后出现，第二封在一分钟后出现，两人各一封。第一次批准、改口、新卡、聊天记录与供应商时钟均保存在本地原件 `/tmp/rakazo-rc18-queuechat.json` 及同名 frames 目录。这个实跑使用独立数据库、正式 SDK、受控模型和合成服务。

## 默认时段的夜间批准（SM6a.B04）

招聘者给出两位收件人，要求按默认时段发送。角色发件服务保存的是全天时段，卡面逐人显示准确的主题和正文，发送时间为现在。批准前零投递。在隔离服务的太平洋时钟 20:01 批准，两封首邀分别于 20:03 和 20:04 到达。逐封对照，实际可见正文、主题和收件地址均与卡面一致。该实跑只推进了供应商时钟。SDK 走正式入口，模型受控。

原图列出的“默认晚八点后等到下一窗口”与生产中已合入的行为不同。生产决定是没有另选时段时，批准即可发；招聘者已选的工作时段仍然有效。前文的工作日排队以及随后单独按“现在发送”覆盖另一个分支。[已合入的默认时段决定](https://github.com/WeKruit/rakazo/commit/82d3c531d5ad850ac4eaa4aca1a70fc7579462a5) · [原卡与发送时钟](/tmp/rakazo-rc20-night-verified.json)

## 不知收件人是谁，以及服务商是否实际写入（SM6a.B05）

招聘者只给出名字 Tavi，按岗查询没有任何匹配。旧工具一边对招聘者说未能保存，一边将这次保存记为结果未知。修正后，正式岗位工具和持久记录都显示明确拒绝。对外联系的卡片和出箱当时均为空。招聘者随后补全 Tavi Ibarra 和地址，唯一的人审卡只列 Tavi。批准后，指定的隔离邮箱只收到一封，与获准内容相同。另两位已知候选人零外发。发出澄清问句的决定使用受控模型，自主 Sonnet 的判断仍待复验。

为与真正缺回执的情况区分，另一个账号让隔离服务先写入发件邮箱设置，再丢弃响应。SDK 和数据库都将其保留为结果未知，没有发起草稿写入，也没有外发。[具名收件人原件](/tmp/rakazo-sm6ab05-final/verified.json) · [已写入后丢失回执](/tmp/rakazo-sm6ab05-mailbox-timeout/verified.json)

## 指定发送时段必须随逐人草稿一起保留

两条原生产品路径都复现了错误。招聘者同时给出逐人首邀和工作日时段，草稿存好了，供应商仍是全天发送。另一个岗位在服务商处已设周五太平洋时间 09:00–20:00，招聘者要求保留原窗，普通批准却把它改成全天，周二晚上发出了两封首邀。两处均属于 Kruit 的发件接入。

修后，第一个账号能把工作日 09:00–17:00 与逐人草稿一起保存，随后将截止时间改成 20:00。第二个账号使用服务商原有的周五时段，普通批准后原排期完整保留。在另一个全新账号里，招聘者要求给 Riley 和 Jules 首邀，且只在周五 09:00–20:00 太平洋时段发送。审批卡列了两人的姓名、地址、各自正文及周五 09:00 开始。周二晚上以及周五 08:59 出箱均为零。两封邮件的服务商时间分别是周五 09:00 和 09:01，内容与获准卡面逐人一致。[独立账号的卡、发件时间与内容](/tmp/rakazo-rc20-fridayfinal-verified.json) · [既有时段与最终出箱](/tmp/rakazo-rc20-hours-final-frames/dispatched.json)

首次复验还发现夹具有独立错误。邮件到周五才出现，提供方记录的时间却写成了周二晚上。修正模拟邮箱按每个人的待发时刻计算窗口后，再以新账号重跑，出箱数量变化与服务商逐封时间一致。以上实收均在隔离服务中。主动点击“现在发送”另有原始卡和实测记录。
