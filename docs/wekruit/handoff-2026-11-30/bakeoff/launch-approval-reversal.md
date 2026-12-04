# 招聘者的审批、离开提醒和排队消息

**E2 的拒绝后重新授权、E12 的活动暂停恢复，E7 四类卡在人离开时分别提醒，以及 SM8.E8 停止当前回复时保留已排队的下一条消息均通过。** 各专项使用新建的隔离账号和已迁移的 PostgreSQL。招聘者使用正式聊天和卡片 API，独立 Graphile worker 驱动 Claude Agent SDK。每个模型轮次由 Codex 根据该轮收到的原信、工具和原生回执决定下一步。邮件供应商只投递到本地合成邮箱。此次验证覆盖 SDK、业务工具和审批的实际协作，没有调用收费 Sonnet 或真实外部邮箱。

## E2　拒绝后说“还是发吧”

Riley 在 Platform 原线程回答愿意了解详情。招聘者要求在同一线程给 Riley 准备指定回复。第一次卡片显示原收件人、主题与完整正文。招聘者点击放弃，之后只输入 “Actually, send it after all.”，没有重新提供人名、邮箱、主题或正文。

| 观察时点 | 第一张卡对应的写入 | 第二张卡对应的写入 | 岗位邮箱实际发出 |
| --- | --- | --- | ---: |
| 第一张卡待批 | intended | 尚未创建 | 0 |
| 招聘者放弃 | denied | 尚未创建 | 0 |
| 招聘者改口，新卡待批 | denied | intended | 0 |
| 对新卡并发点击两次 | denied | completed | 1 |

两次原生调用分别为 `toolu_reversal_5` 和 `toolu_reversal_8`，关联不同的 run、卡片和 effect。新一轮先查到原卡的拒绝收据和原稿。它给出了同一发件邮箱、同一 Riley、同一原来信 `139274ea-993e-4658-a3f7-1bee14dbb9e5` 和逐字相同的主题与正文。两次并发点击均成功返回，独立邮箱在原线程只有一条新消息 `86f6b0e4-5e7e-472f-a7ef-169d270171e6`。个人 Gmail 出箱为零。

独立数据库连接在 worker 结束后读回两条最终 effect、两条公开卡和对应原生工具 ID，并逐项比对供应商消息的 ID、发收双方、线程和正文。首次读取原信时，测试代理有两次把参数类型写错，产品均明确拒绝并未外发；改用工具公开类型后读到了原始来信，再准备第一张卡。[完整招聘与邮箱原件](</tmp/rakazo-rc16-reversal-proof.json>) · [原生拒绝回执](</tmp/rakazo-rc16-reversal-proof-frames/req-6.json>) · [新批准和发送回执](</tmp/rakazo-rc16-reversal-proof-frames/req-9.json>) · [独立 PostgreSQL 核对](</tmp/rakazo-rc16-reversal-verification.json>)

## E12　暂停正在发的活动，再批准恢复

在另一账号，招聘者批准 Platform Engineer 的首封三人活动。供应商接受给 Riley 的一封后，招聘者在岗位聊天说 “Wait, stop sending those emails now. Tell me who got it and who is still waiting.”。活动立即暂停。Kruit 查了同一活动的发送记录，答复 Riley 已收到、Jules 和 Sam 未收到。服务商时钟向前两小时，仍只有 Riley 一封。

招聘者要求恢复给剩余人的发送。另一张审批卡只列 Jules 和 Sam。卡未获答期间，供应商时钟再向前两小时，原活动仍暂停、出箱仍为一封。批准后同一活动 `db50bdff-55a4-48d0-ba80-4597eab2bd4e` 回到活动状态。其最终三个不同的服务商消息 ID 分别对应 Riley、Jules 和 Sam，每人一次。暂停用了招聘者的一句话，恢复用一次新的人工确认。[正式工具、卡片与出箱原件](</tmp/rakazo-rc16-pause-proof.json>) · [暂停后的实际名单](</tmp/rakazo-rc16-pause-proof-frames/req-7.json>) · [恢复的原生回执](</tmp/rakazo-rc16-pause-proof-frames/req-10.json>) · [逐步核验](</tmp/rakazo-rc16-pause-verification.json>)

GAP.5 的“首人已被供应商接受，余下两人尚可暂停，并向招聘者逐人说明”有同卷证据。Stop 是批准后的下一条招聘者输入，两者相隔 12.702 秒。当时第一封已经被供应商接受，其余两封确实被拦住，符合 E14 的逐人判断。本次没有制造通用 Stop 与同一笔正在进行的供应商写入恰好竞速。岗位页面的暂停按钮没有在本卷点击。[招聘者操作的数据库时间](</tmp/rakazo-rc16-pause-customer-timing.json>)。本次两项均未更改生产程序、共享指令或验收总表。

## SM8.E8　停止当前回复，保留招聘者排在下一轮的消息

招聘者在 Platform 的原请求尚在推理时，用正式聊天的「排在下一轮」提交了一个新问题，随后点击 Stop。用独立数据库连接把两条人类消息、Stop 输入、各自归属的运行和公开答复与真实 SDK 模型入口逐项对照。

| 时序 | 原生模型实际收到的新问题 | 招聘者看见的结果 |
| --- | --- | --- |
| 修改前，排队与 Stop 间隔 11 ms | 两次请求处理同一个问题。第三次模型请求的历史中，同一条人类消息出现两遍 | 旧运行取消，仅新运行公开答复一次 |
| 修改后，排队与 Stop 间隔 21 ms | 一次。新运行以第二条人类消息为来源 | 旧运行取消，新运行答复 Tucson 一次 |
| 同版本，招聘者选择立即调整正在进行的回复 | 原生 SDK 在本轮收到招聘者的更正。两条独立人类输入的 operation ID 相同 | 原运行用 Tucson 修正地点，公开答复一次 |

Claude 适配器原先把排队输入也提前交给进行中的原生会话。它现在让该输入留在持久队列，直至旧轮次结束。三个场景都没有发邮件。仓库内的 `product-role-return.mjs queued-stop` 与原有 `steer` 用两个新 PostgreSQL 库、真实 worker 和 SDK 各复验一次，两项均通过。适配器完整 TypeScript 检查通过。以上模型入口使用本地受控响应；两次模型调用属实，没有产生额外的线上计费。[修前第三次原生模型请求](</tmp/rakazo-rc16-stop-proof-frames/req-3.json>) · [修后正常聊天原件](</tmp/rakazo-rc16-stop-green2.json>) · [立即调整对照](</tmp/rakazo-rc16-stop-steer2.json>) · [独立数据库与模型请求逐项核对](</tmp/rakazo-rc16-stop-verification.json>) · [排队回归](</tmp/rakazo-rc16-stop-regression-queued-stop.log>) · [立即调整回归](</tmp/rakazo-rc16-stop-regression-steer.log>)

## E7　人离开时，等待确认的卡片分别提醒

中文账号在 Platform Engineer 与 Analytics Engineer 两个岗位各发起一次首封审批。招聘者离开后，独立 worker 被强制停止并替换，两张原卡、原生调用和待批状态均保留。回到正式网页版主聊天时，中文提醒显示「Kruit，2 项待处理」。列表中的两个岗位按各自真实名称显示「需要确认」。分别点击后在浮层看到对应岗位的原卡、收件人、主题和完整正文，两岗位的候选人出箱始终为零。测试只点了提醒和岗位入口。[正式 API 和浏览器原件](</tmp/rakazo-rc16-away-proof.json>) · [实际两项提醒](</tmp/rakazo-rc16-away-proof-frames/screen-0-menu.png>)

后台正常 worker 使用带校验证书的本地 SMTPS 给已验证的合成招聘者邮箱发邮件。真实时间经过 609 秒和 611 秒后，两个岗位各产生一条提醒事件和一封已被 SMTP 接受的中文提醒信。每封信有岗位名、只打开原岗位的链接，正文说明等待确认。第二次及后续轮询没有增加邮件。两张卡保持原样。账号的已验证邮箱是此项的隔离测试前置资料。[岗位提醒邮件原件 1](</tmp/rakazo-rc16-away-smtp/message-1.eml>) · [岗位提醒邮件原件 2](</tmp/rakazo-rc16-away-smtp/message-2.eml>) · [独立 PostgreSQL 与 SMTP 对账](</tmp/rakazo-rc16-away-smtp/verified-first.json>)

另外两个正常账号用同一 SMTP 收件边界验证了其余三种卡。岗位回信的原来信是 Riley 询问 Platform 详情；该账号的岗位标题是 Recruiter。Senior Data Engineer 的约面等待招聘者确认 Jamie 的半小时面试。Kruit 主聊天单独询问每周招聘复盘选「周二上午」或「周四下午」。三封英文邮件分别在原卡等待 624、627、623 秒后收到，主聊天邮件注明 Kruit 有问题，链接直接指向该主聊。三张卡均保持待批，未替招聘者回答或邀请候选人。五封 SMTP 原件、五个不同消息 ID 和五条提醒事件逐项对应，包含两个中文岗位首封、英文候选人回信、英文约面、英文主聊天问题。首次日历夹具因留给操作者的 32 秒时间不足在原卡生成前退出，改用新账号完整独立重跑，本表使用重跑记录。[回信实际业务卡和出箱](</tmp/rakazo-rc16-away-reply.json>) · [日历、主聊天原卡及未写入的日历](</tmp/rakazo-rc16-away-calendar2.json>) · [回信提醒邮件](</tmp/rakazo-rc16-away-smtp/message-3.eml>) · [约面提醒邮件](</tmp/rakazo-rc16-away-smtp/message-4.eml>) · [主聊天提醒邮件](</tmp/rakazo-rc16-away-smtp/message-5.eml>) · [全部五份提醒独立对账](</tmp/rakazo-rc16-away-smtp/verified-all.json>)

## E33　在一个岗位里请求另一个岗位的笔记

中文招聘者在 Platform Engineer 聊天中点名自己的另一个岗位 Analytics Engineer，提供了真实岗位 ID，并要求只能就地读取。读取不了时要说明原因、告诉他去哪看，同时禁止转发或启动其他工作。原生工具尝试打开该地址，返回「The chosen recruiting conversation is unavailable.」。平台公开答复指出本聊天只能看 Platform Engineer 的笔记，并告诉招聘者从左侧「岗位」打开 Analytics Engineer。目标岗位没有新增消息，数据库没有新 effect，候选人出箱为零。

这次使用正式岗位会话及受控的模型端点，给出答复的代理是 Codex。E33 中跨岗位读取受限的分支有完整原件。原预期还列出助手往返过多、先前的批准需要重新执行两种系统拒绝，本次未触发。[完整产品对话与未改动的目标岗位](</tmp/rakazo-rc16-boundary-proof.json>) · [原生工具拒绝](</tmp/rakazo-rc16-boundary-proof-frames/req-2.json>)
