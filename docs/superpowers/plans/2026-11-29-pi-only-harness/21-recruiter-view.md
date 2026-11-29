# 招聘方视角的状态机（2026-11-29）

> 更正（2026-11-29，评审第 1 轮）：本文按 4a11be3 写。之后 #1947（4e4d8df，已合进 stage，未部署）让岗位的卡只在岗位聊天出一张、删了镜像卡，2.7、M12 在 stage 上已改，只剩部署后验证；#1940（dd872a1）让结果只送一次，2.8、8.8 同样待验证。每行归到哪一步见 plan.md §7。

依据：`9-state-machine-mapping.md`（行引用写成“行 N”，N 为该文件行号）、`16-frontend-connection.md`、`7-info-checks-cards-inventory.md`；UI 代码读自 origin/stage 4a11be3（只读，没改没跑）。没读到或没跑的写“未核实”。
招聘方 = 非技术的猎头，只说人话。判断依据：AGENTS.md P13（普通话、不见内部词）、P14（不重问、同一轮交付）、P15（没有死路、中途消息立刻生效）、P16（结果出来就贴）、P17（对外发送要本人确认）、P6（要 N 个就找到 N 个）、P5（只有一个数）。

## 招聘方在哪里看到东西（UI 清单）

| 位置 | 内容 | 代码 |
|---|---|---|
| Kruit 主聊天 | 总助手；转给岗位后出现“岗位卡 + Open role”按钮，打开后停靠在主聊天旁 | `ShellMessage.tsx:830-856`（RoleLinkCard）；`ShellConversation` 停靠 `Shell.tsx:603-614`（引自 file16 #19） |
| 侧栏岗位列表 | All roles；每个岗位一个点：黄点 = Creating role / Needs confirmation / Needs input；灰脉动点 = Working…；蓝点 = Unread | `RecruitingNavigation.tsx:540-620` |
| 右下“待处理”浮窗 | “N items need your attention”；列表里标 Needs approval / Needs your response | `KruitDock.tsx:86-135,330` |
| 岗位聊天（role chat） | 岗位自己的对话，卡、进度、停止行都在这里；按钮 “Chat with WeKruit” / “Refine in chat” | `ShellConversation.tsx:573-589` |
| 岗位页（drawer/工作区） | 结果（候选人 + 证据）、Job brief、Client feedback、Edit criteria、Search filters、Calibration round 投票、Waiting to send 条 | `RoleDetailsMenu.tsx:35-36`；`RecruitingRoleTab.tsx:50-67,159-183,457-459`；`CalibrationRound.tsx:70-209`；`SendQueue.tsx:41-70` |
| 进度行 | “Finding about N people / Finding people / Looking up emails” + 倒计时 “mm:ss left” + 一句“This one takes longer, about # minutes. You can keep chatting or come back later.” | `LiveWork.tsx:295-350` |
| 卡 | 问题卡、确认卡（Confirm sending the first email / Confirm reply / Confirm interview booking …）、连接卡（Connect X）、过期提示 “We can't continue without your answer.” | `AskCard.tsx:45-104,212-255,383` |
| 停止 | 输入框 Stop；`Stop <name>`；“Work actions”菜单里 Background tasks / Stop everything（只在运行中或有后台活时出现）；停下后一行 ◷ + Continue 按钮（只在它是最新一条时） | `Composer.tsx:964,983-1003`；`ShellConversation.tsx:983-987`；`ShellMessage.tsx:440-458`；`Transcript.tsx:169` |
| 邮件 | ① `<岗位名>: your answer is needed` / “Kruit has a question before it can continue.”：只对问题卡、只在岗位对话里、卡等满 10 分钟后发一次；审批卡不发；主聊天不发。② `<岗位名> is done`：只有招聘方对“完成了发邮件给你吗”答过 yes 才发 | `recruiting-question-nudge.ts:7,29-33,~66,120-121`；`completion-email.ts:7-14,121-130` |
| 站内提醒（推送/通知） | 等 4 小时：“<bot> still needs an answer / This has been waiting on you.”；24 小时作废：“<bot> stopped / The answer wait expired. Reply to continue.” | `core/stuck-work.ts:4-9,61-70,84-115` |
| 手机 | 岗位页只读（岗位、面试、campaign、No roles yet.），没有改要求、没有校准投票；对话页有卡 | `apps/mobile/app/recruiting.tsx:169-296`（只看了字符串，未逐行读）；其余 未核实 |

## 逐行表

列：(a) 招聘方做什么 · (b) 看到什么、在哪 · (c) 等什么、多久 · (d) 此时打字 / 离开再回来 / 改主意 / 按 Stop · (e) 结论。
行号 = file 9 的行号。同一句话多行共用的写“同上”。

### 0 护栏

| # | 状态/转移（file 9 行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 0.1 | 对外发送要确认（行 22） | 说“发给这些人”；在卡上点 Confirm and send / 改 | 角色聊天里的确认卡，列出每个收件人和全文（`AskCard.tsx:78,91-104`）；浮窗标 Needs approval；侧栏黄点 Needs confirmation | 等招聘方，无时限（设计），实际 4 小时提醒、24 小时作废（行 322） | 打字 = “不批准 + 原话”（行 290）：写“可以，发吧”不算确认，模型要再出一张卡；离开：只有站内提醒，没有邮件（审批卡不发邮件，见上表）；改主意：在卡上改文字或打字 | CONFUSING：我明明说了“发吧”，它又来一张卡；我离开一夜，它也没发邮件叫我，24 小时后卡作废 |
| 0.2 | 花费上限 5 美元 / 120 分钟（行 23，行 294） | 什么都没做，运行中途被停 | 一条英文回复 “I stopped early because this run reached its cost limit (about $x spent) after N tool calls … Tell me to continue”（`run-state.ts:138-148`） | 等我说“继续” | 打字“继续”可续；Stop 不适用 | CONFUSING：我只说“找 30 个”，它停在一半还报美元和“tool calls”（违反 P6、P13、P5），也不是我的话 |
| 0.3 | 深度搜索每次 2 美元（行 24） | — | 无 | — | — | OK（招聘方看不到，也不用管） |
| 0.4 | 自己 Gmail 24 小时 50 封（行 25） | 要发第 51 封 | 模型转述 “…the rest can go out after 24 hours” | 24 小时 | 可以改走 Instantly（路线 1） | OK |
| 0.5 | 数据隔离拒绝（行 26） | 引用别的岗位/文件 | “A role, message or file this call names is not part of this conversation.”（经模型转述） | — | — | CONFUSING：内部话，我不知道哪个“call” |
| 0.6 | 不说供应商名（行 27） | — | 发出前替换 | — | — | OK |
| 0.7 | 无人值守不写记忆（行 28） | — | 不可见 | — | — | OK |

### 2 主聊天分流

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 2.1 | 收到消息 / 当场回答（行 34-35） | 在主聊天问“我有哪些岗位 / 进展” | 主聊天里的回答 | 几秒 | 再打字：忙时 steer，Pi 在工具批次之后才读（行 286）；离开再回：答案还在 | OK |
| 2.2 | 当场回答时岗位在干活（行 36，行 63，16 号 #16） | 问“人呢 / 找到谁了” | `items: []` + “The next round is shown here once, already checked, when it comes.”（`executor.ts:2763-2774`），数据被扣下；或猜状态 “…people it found are being checked against the requirements”（`bot-messages.ts:466`） | 不知道，没有时间 | 离开：回来后新一轮出现在岗位聊天，主聊天不一定提；Stop 对它没意义 | CONFUSING：我问进展，得到“稍后给你”，明明有人已找到却看不到（违反 P16） |
| 2.3 | 问哪个岗位（行 37，42-43） | 点岗位或“新岗位”卡 | 主聊天里的问题卡 | 等我 | 在卡旁打字 = 答案（行 290）；离开：10 分钟后邮件只对“岗位对话里的问题卡”发，主聊天的问题卡不发邮件（`recruiting-question-nudge.ts:29-33`：条件 `activeRecruitingRoleId != null`） | CONFUSING：主聊天里的问题我离开就没人叫我 |
| 2.4 | 问要不要开岗位（给了 JD/链接）（行 38，44-45） | 点“是/否” | 问题卡 | 等我 | 同上 | OK（问得具体；邮件缺口计入缺失项 M7） |
| 2.5 | 开新岗位 + 复制原话（行 39，46，76-77） | 明确说“开一个” | “Creating role…” 黄点，随后岗位出现；岗位聊天第一条是我自己的话（`role-start.ts:262-300`） | 几秒 | 等待时点侧栏的 disabled 按钮没反应（`RecruitingNavigation.tsx:560` `disabled={creating}`） | OK |
| 2.6 | 转给岗位 + 等岗位（行 40，47-48） | 无 | 主聊天里一张岗位卡 + Open role；这一轮到此结束（行 47，维护者决定） | 岗位几分钟；主聊天不显示等多久 | 再发一条新要求：同一父会话里新请求吞掉旧请求（行 62，superseded） | CONFUSING：我连发两句，前一句悄悄被取消，没有任何提示（行 62，行 315） |
| 2.7 | 岗位卡片转显：岗位问我 → 主聊天出一张复制的卡（行 49-50，行 321） | 在主聊天或岗位聊天里答 | 同一个问题出现在两处；除非“启发式判断我最近在子会话里”才不复制（`child-jobs.ts:373-410`） | 等我 | 在一处答了，另一处卡变灰：`Not now` / InactiveAsk（`AskCard.tsx:238-245`，文字 未核实） | CONFUSING：同一个问题两张卡，答了一张另一张写“Not now” |
| 2.8 | 结果回一次 / 失败回报（行 51-52，65） | 无 | 主聊天里一条模型转述的话；模型被告知 “The user has not seen it in this conversation”（对已打开岗位聊天的招聘方不成立，行 51） | 岗位结束时 | 离开：回来时有一条；失败立刻回，但只有 300 字错误前缀（行 52） | CONFUSING：结果在岗位聊天看过一遍，主聊天再讲一遍 |
| 2.9 | 同名岗位开两次被拒（行 60） | 说“再开一个叫 X 的” | 第一次被拒（模型话），第二次放行 | 一轮 | — | CONFUSING：我明确要，它先说“已存在”；多一轮 |
| 2.10 | 同一轮转两次 / 带前几条原话（行 61，64） | — | 不可见 | — | — | OK |
| 2.11 | “你昨天说发了”（行 66） | 追问 | 模型回答 “nothing was sent…，keeps that answer when the recruiter insists” | — | — | OK（事实回答；文字属于指令） |
| 2.12 | 做不到的事 / 与招聘无关（行 67-68） | 说“发领英私信 / 订餐” | 一句话拒绝 | — | — | OK |

### 3 岗位的一生

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 3.1 | 要求已存 / 加改强调 / 整体重写（行 78-79，82，93） | 在岗位聊天说“再加一条/把 X 改成加分项”，或在岗位页点 Edit criteria 直接改 | 聊天：模型回复；页面：Criterion N、Priority、Hard criteria / Preferred criteria、Version N（`RecruitingRoleTab.tsx:50,348-372,457-459`） | 几秒 | 搜索进行中改要求：不打断，下一轮才用（行 119 未核实）；离开：保存已记录 | CONFUSING：“Criterion 1 / Priority / Version 3 / Search filters: Guide retrieval; qualification criteria stay unchanged” 是系统话（`RecruitingRoleTab.tsx:183`） |
| 3.2 | 要求保存后旧人被重新判断（行 85） | 无 | 不可见（后台 `checkUnjudgedPeople`） | 不知道 | 离开：回来列表里档位可能变了，也可能没变 | CONFUSING：我改了要求，没人告诉我旧候选人有没有重判（P3：要求变化不自动过期，我要求才重判；代码却自己起） |
| 3.3 | 版本冲突（行 80-81，91） | 两处同时改 | 页面：“Changes could not be saved.”（`RecruitingRoleTab.tsx:448`）；聊天：模型重读再改 | 立即 | 页面没有“重新载入我的改动”的按钮（未核实） | CONFUSING：只说保存不了，不说为什么、怎么办 |
| 3.4 | 归档（行 83，95，84） | 说“归档/不做了” | 有候选人时模型拿到 `Role has candidates or research; pass force to archive`（行 83）；侧栏有 archived 分页和 Restore（`RecruitingNavigation.tsx:78-96`） | 几秒 | 恢复 = onRestoreRole | CONFUSING：归档要“force”，模型可能反问我一句技术问题（行为 未核实） |
| 3.5 | 岗位还没存好就搜（行 92） | 无 | 模型内部报错后重试 | 几秒 | — | OK |
| 3.6 | 主聊天里改某岗位要求（行 94） | 在主聊天说“把 X 岗位要求改成…” | 主聊天无此工具，要经岗位卡转过去（行 94） | 一轮 | — | CONFUSING：在主聊天改要求要多绕一步，且我看不到“已改”的确认在哪（行为 未核实） |
| 3.7 | 要求保存被拒后自动重发（行 97） | 无 | 不可见 | — | — | OK |

### 4 找人循环

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 4.1 | 存要求 → 深度搜索 → 等结果（行 104-105） | 说“找 10 个 X” | 进度行 Finding about N people + 倒计时 “mm:ss left” + “This one takes longer, about # minutes. You can keep chatting or come back later.”（`LiveWork.tsx:295-328`）；侧栏灰点 Working… | 首轮 1–4 分钟（行 105；P2 写预期 1 分钟内）；倒计时过了会“重新开始”（`LiveWork.tsx:295`） | 打字：工具调用最长阻塞 14 分钟，Pi 只在工具批次之后读（行 105），所以“我改主意了”要等；离开：可，搜索继续；Stop：停当前这次；供应商侧搜索是否取消 未核实 | CONFUSING：倒计时到 0 又重来；中途说话最多等 14 分钟才被读到（违反 P15“立刻生效”） |
| 4.2 | 逐条判断 → 展示一轮（行 106-107，P16） | 无 | 一份列表贴进聊天：每人一行 + 理由（`calibration_round` 贴出的原文）；页面“结果”有证据；下面写 “N shown so far, T turned down by you, C counted.”（行 130） | 判断期间几十秒到几分钟 | 离开：回来列表在；打字：见 4.1 | CONFUSING：多个数（shown / turned down / counted；界面另有“N people added”，file16 #27，`ShellConversation.tsx:121-122`），违反 P5 |
| 4.3 | 第一轮先搜后问（行 110，126） | 答一个问题 | 列表旁一张问题卡 | 等我 | 不答也可继续（P14 不阻塞）；离开：10 分钟后邮件（岗位对话） | OK |
| 4.4 | 校准投票：Good example / Not a fit / Overall direction / Looks good, find more（行 116-118；`CalibrationRound.tsx:79-209`） | 点投票或打字反馈 | 岗位页的 Calibration round，和聊天里的卡；确认后 “Accepted. Finding more people.”（`:79`）、“Feedback sent”（`:209`） | 几秒确认；下一轮几分钟 | 打字也算反馈；不必给每个人打分（P15）；投票绑在“最新一张卡”上，位置猜的（file16 #17） | CONFUSING：词是 calibration / Round N，我不知道“校准”是什么；按钮绑在最新卡，可能点到别轮 |
| 4.5 | 继续找（stillMissing > 0）、不够就换角度、很难找（行 111-114，127，133） | 无 | 一行进度；不问、不放宽（P6） | 多轮，几分钟到更久 | 打字 = 反馈，下一轮生效；Stop 停；超限停止见 0.2 | CONFUSING：一旦碰到 5 美元上限就整个停，我没被告知“还差几个” |
| 4.6 | 先用已找到未展示（行 112-113，130） | 无 | 直接贴一轮，不搜 | 几秒 | — | CONFUSING：多一个数 `fitNotShownYet`（模型看到，我可能在文字里看到）违反 P5 |
| 4.7 | 完成（counted ≥ N）（行 115） | 无 | 最后一轮的列表，不再有“还差” | — | 回来再要更多 = 新一轮（行 120） | OK |
| 4.8 | 收到反馈：只针对几个人 / 说“都缺 X”（行 116，118，131-132） | 打字 | 模型回复 + 要求变了 | 几秒 + 下一轮 | 同 4.1 | OK |
| 4.9 | 全是旧人（行 129） | 无 | “Not recorded: all N were already shown…” 模型转述 | — | — | OK |
| 4.10 | 重复、领英链接判断（行 104，行 329 `listedBeforeRound` 正则） | 无 | 偶尔会重复列出同一人 | — | — | CONFUSING：排除名单 `take: 500` 无排序、轮次名单靠正则从聊天文字抠领英链接（P7 零重复，行 104，行 329） |

### 5 候选人

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 5.1 | 已展示 → 暂缓 / 不推进，恢复（行 146-149） | 点 Pause consideration / Resume consideration（`CandidateFeedback.tsx:171-177,315-319`），或说“这个人先放一放” | 候选人行上状态，聊天里一句确认 | 立即 | 恢复 = Resume；改主意随时 | OK |
| 5.2 | 加入发件名单（行 150） | 说“把这几个加进去” | 模型回复；被跳过的人写明原因（“on hold or passed… or asked not to be contacted again”） | 几秒 | — | OK |
| 5.3 | 已联系 → 不再联系（行 154，156） | 说“别再联系 X” | 回复 “Recorded: <email> is not contacted again… emails already sent cannot be taken back.”；实现是删 Instantly lead（行 154） | 立即 | 恢复：模型有 allow_again；页面上没有“不再联系”按钮（`CandidateFeedback.tsx` 只有 Pause/Resume consideration，未核实别处） | CONFUSING：“Pause consideration” 和“不再联系”是两个概念，页面上只有第一个 |
| 5.4 | 已回信 → 交给约面（行 153） | 无 | 岗位聊天里一个交接块（`group-handoff.ts`） | 几秒 | — | OK（不可见则无碍；交接块文字 未核实） |

### 6a′ / 6a 邮件与发件

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 6.1 | 岗位记忆 → 写首封（行 164，172） | 说“写首封邮件” | 邮件全文出现在确认卡上；未知 `{{字段}}` 模型自己改 | 几秒 | 看不到“没说过的就不写”，卡上是最终稿 | OK |
| 6.2 | 读发件方式 → 路线 1 / 3 / 2（行 178-183） | 说“发给这些人” | 路线 1：直接进确认卡；路线 3：卡 1 公司名，卡 2 “Create this sending address?”（`AskCard.tsx:93`，付费）；路线 2：用自己的 Gmail，每人一张卡 | 路线 3 两张卡 | — | CONFUSING：我只是想“发”，被问公司名、再批准创建地址（P14 一次问一个，这里是两步） |
| 6.3 | 账号缺发件人，“已通知我们”（行 183） | 说“发” | “No sending email yet: the product sets this account's mailbox up and has been notified that it is needed.” | 不知道多久 | 没有按钮；走 Gmail 的前提是已连 Gmail | STUCK：除非我连 Gmail，没有可点的下一步，也没有等多久 |
| 6.4 | Gmail 没连：全文 + 连接卡（行 184，326） | 在卡旁边打字“好，连吧” | 卡不出：返回 “Not shown yet: the recruiter wrote "…" instead of pressing the card.”（`executor.ts:2639-2649`）；模型转述后可能重出 | 一轮甚至更久 | Connect {name}、失败 “Could not connect. Try again.”、Not now（`AskCard.tsx:229-255`） | STUCK：我打字想连，反而把连接卡拦掉了（行 184、326，标 DELETE） |
| 6.5 | 每人一张发送卡（Gmail）（行 185） | 逐张确认 | N 张卡 | N 次点击 | — | CONFUSING：发 20 个人要点 20 次，没有“全部确认”（P17 要求本人确认每个收件人，但可以一张列全） |
| 6.6 | 邮箱没有 → find_emails（行 186-188） | 说“找邮箱” | 一句话；仍没有就请我给 | 几秒到几分钟（FullEnrich 超时标 pending，行 212） | 超时后下次重新付费（行 212，P18） | CONFUSING：超时后同一个人再查一次又付钱（我不知道） |
| 6.7 | 发送卡 → 批准 → 排队（行 190-191） | 点 Confirm and send | 模型：“Outside the sending hours …: these people are waiting and their first email goes out <time>”；岗位页 Waiting to send 条：“N waiting for their first email · goes out <when>”（`SendQueue.tsx:41-50`） | 到下一个发送时段，最长隔夜 | 批准后立刻说“别发了”：说的话要等工具批次结束后才读，批准的效果会在下一次运行开始前执行（行 202，317） | CONFUSING：我说别发，它可能照发（竞态，P15 违反） |
| 6.8 | 拒绝并改（行 192，201） | 在卡上改字/打字 | `{approved:false, answer}`，模型出新卡 | 一轮 | — | OK |
| 6.9 | 排队 → 已发（行 193） | 无 | 发出后在岗位页 Emailed: 名单；没有邮件/推送告诉我“已发出”（未核实有无推送） | 时段到时 | — | CONFUSING：我晚上点了确认，第二天不知道发没发，除非我去看 |
| 6.10 | 排队 → 现在发 / 先停（行 194-195） | 点 Send now / Resume sending（`SendQueue.tsx:61-70`）或打字“先停” | “Send now” 实际是替我在聊天里发一句话（`onAskChat`），模型再出新确认卡；“先停”只能打字，页面没有 Pause sending 按钮 | 一轮 | — | CONFUSING：点了 Send now，没有立刻发，而是又出一张卡；停发要打字 |
| 6.11 | 发送结果不明（行 211） | 无 | 模型说 “Email not sent.” 但实际可能已发 | — | 重发会重复发（P7/P17 相邻） | CONFUSING：它说没发，其实可能发了，我可能让它再发一次 |
| 6.12 | 已经发过首封（行 210） | 说“再发一遍” | “Nothing was sent and no card was shown… resend: true emails them again” | — | — | OK |

### 6b 候选人回信

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 6.13 | 新回信到达（行 218-219） | 无 | 岗位聊天里一条 check-in 触发的运行；对话忙时 30 秒后再试（行 219） | 检查周期 未核实；忙时 30 秒递增 | — | CONFUSING：我不知道多久检查一次回信 |
| 6.14 | 自动回复/退信被正则判掉（行 220） | 无 | 一句 “N automatic replies (out of office or bounced) were set aside.” | — | 被误判的真人回信我看不到 | CONFUSING：真人回信可能被当自动回复吞掉（正则读标题，P9） |
| 6.15 | 回信读不全（行 243） | 无 | Gmail 线程 20、调用 200 的上限，`complete:false` 只记日志（行 243） | — | — | STUCK：回信漏读，没有任何可见提示（P11） |
| 6.16 | 回信卡：都能答 / 有答不了的（行 224-226，MailReplyCards） | 在卡上改字后确认 | 回信确认卡，列出待答问题；批准后固定句子 “The reply card has a verified sent receipt: it was sent.”（行 226，模型层，我看到的是卡状态） | 等我 | 离开：审批卡没有邮件；候选人在等 | CONFUSING：候选人回了信，回信草稿在等我批准，我离开一夜没有任何通知（邮件只发问题卡，行 241） |
| 6.17 | 回信卡 → 你打字回答（行 227） | 在卡旁打字 | 作为“不批准 + 原话”，模型再出卡 | 一轮 | — | CONFUSING：同 0.1（打字“发吧”不算确认） |
| 6.18 | 已回 → 存岗位记忆 / 下次直接答（行 228-229） | 无 | 不可见 | — | 会话开头没有记忆，除非模型自己读（行 229，未核实） | CONFUSING：我答过的问题，下一个候选人问同一件事，Kruit 可能又来问我（P14 不重问） |
| 6.19 | 候选人说别再联系（行 238） | 无 | 一句 “记下了，不再联系” | 立即 | — | OK |
| 6.20 | 你不在时卡在等：提醒邮件（行 241） | 离开 | 邮件 `<岗位>: your answer is needed`（英文）+ 链接；只对问题卡、10 分钟后一次 | 10 分钟 | 邮件里没有卡内容，要点进去 | CONFUSING：邮件是英文，且“需要确认才能发的邮件”不发邮件（见 M7） |

### 7 约面试

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 7.1 | 没有日历（行 250-251） | 说“约周四” | “No calendar is connected …” + 连接卡 | 立即 | Connect {name}；Not now | OK |
| 7.2 | 读空闲失败（行 254-255） | 无 | 模型说哪天没查到 | 立即 | — | OK |
| 7.3 | 准备计划需先读空闲（行 256） | 无 | 不可见 | 一轮 | — | OK |
| 7.4 | 预约卡（行 257-258） | 点 Confirm interview booking | 卡文 “The candidate gets a calendar invitation once you confirm.”（`approval-ask.ts:801`） | 等我；批准后几秒 | 只说“周四”没有日期时，会话里没有日期（行 272，未核实） | CONFUSING：我说“周四”，它可能订错一天；卡上是否显示日期星期时区 未核实 |
| 7.5 | 批准后 Cal.com 又拒（行 259） | 点确认 | “Calendar action blocked: <reason>. No calendar change was dispatched; the approved request is preserved.” | 立即 | “approved request is preserved” 但我没得到面试 | CONFUSING：我已批准，结果没订上，也没自动重试（行 274 `automaticRetry:false`） |
| 7.6 | 结果不明（行 278） | 无 | 无核对 | — | — | CONFUSING：不知道订上没订上 |
| 7.7 | 确认信、改期、取消各一张卡（行 261-265） | 逐张确认 | 三类卡 “Confirm interview change / cancellation”；确认信是预约之后的第二张卡 | 每张等我 | 确认信必须逐字带上审过的备注，不符则抛错（行 261） | CONFUSING：订一次面试要点两次（预约 + 确认信） |
| 7.8 | 改一个不存在的面试 / 额外嘉宾 / 私密信息（行 273-276） | — | 模型回复 | — | — | OK |

### 8 一次运行（招聘方叫“它在忙”）

| # | 状态/转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 8.1 | 空闲 → 运行中（新消息 / 卡答案）（行 284-285） | 发消息 | 本地回显、LiveWork 步骤 | 秒到分钟 | — | OK |
| 8.2 | 运行中插消息 steer / 还在写时改主意（行 286，304） | 打字 | 消息立即显示；模型在工具批次之后才读 | 几秒到 14 分钟（深度搜索，见 4.1） | — | CONFUSING：同 4.1 |
| 8.3 | 停在卡上 / 回来（行 287-290） | 离开，隔天回来 | 卡还在；UI 是否还能点由前端按 `runs.status` 算（file16 #16：`useShellMessages.ts:196-205` 算出“不能答”就直接 return，按了没反应也没提示）；过期卡 “We can't continue without your answer.” | 无限（设计）；实际 24 小时（行 322） | 打字：卡是普通消息通路，一定被收下 | CONFUSING：隔天按卡，按钮死了没提示（file16 #16），只有一句 “We can't continue without your answer.” |
| 8.4 | 按 Stop（行 291，305） | 点输入框 Stop / Stop <name> / Stop everything | 停下一行 ◷ + Continue（只在它是最新一条）（`ShellMessage.tsx:440-458`） | 立即（乐观清空，file16 引 4-queue 11） | 停止后再打字：消息放回 `nextRun` 但 `parked=true`，不会被处理，要再打一句（行 292，`session-host.ts:430-438,546`） | STUCK：停止后我马上说“改成找 A”，它没反应，没有提示 |
| 8.5 | 停止时供应商侧搜索 / 已排队邮件（行 291，未列） | 点 Stop everything | “Background tasks” 菜单（`Composer.tsx:1002`） | — | 已付费的搜索是否取消、已确认的发送是否取消 未核实 | CONFUSING（未核实）：Stop 后不知道还有什么在后台跑 |
| 8.6 | 超限停止（行 293-294） | — | 同 0.2；这句话写在会话外，模型下次看不到（行 294） | — | — | CONFUSING：同 0.2 |
| 8.7 | 正常结束 / 空闲释放租约（行 295，298） | — | 无 | — | — | OK |
| 8.8 | 回给主聊天（行 296-297，309） | — | 同 2.8 | — | — | CONFUSING：同 2.8 |
| 8.9 | 机器重启 / 部署收尾（行 306-307，323-324） | 无 | 一次运行可能被续跑；输入不重复交（行 306）；崩溃后对账器重驱 running 的会话（行 323） | 秒到分钟 | — | OK（可见影响 未核实） |

### 9 隐藏转移（招聘方可能撞上）

| # | 转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| 9.1 | superseded（行 315） | 连发两个请求 | 旧的悄悄取消，只写 `run.cancelled {reason:"superseded"}` | — | — | CONFUSING：同 2.6 |
| 9.2 | continuationRunId 残留（行 316） | — | 不可见 | — | — | OK |
| 9.3 | 批准的效果搬到下一次运行（行 317，318） | 隔了一轮才发话 | 已批准的发送在下一次任何运行开头执行，模型看不到结果 | — | 我说“别发了”也可能赶不上 | CONFUSING：同 6.7 |
| 9.4 | 卡过期后批准仍执行（行 318） | 点一张旧卡 | 卡显示过期，但批准的发送照样执行 | — | — | CONFUSING：界面说过期，邮件却发了 |
| 9.5 | 深度搜索每分钟唤醒 + 5 分钟内说过话就推迟（行 319） | — | 不可见；效果是进度更新被推迟 | — | — | OK |
| 9.6 | stuck-work：4 小时提醒、24 小时作废（行 322） | 离开 | 提醒 “<bot> still needs an answer”；作废 “The answer wait expired. Reply to continue.”（`stuck-work.ts:61-70`） | 4 / 24 小时 | “Reply to continue” 之后要重说一遍 | CONFUSING：24 小时后卡作废，要重新说；提醒里写的是 bot 名，不是岗位名（`stuckWorkReminder(status, botName)`） |
| 9.7 | 同类审批本轮已拒就自动拒（行 327） | 拒了一次后又说“还是发吧” | `{error:"The user already denied this kind of action in this turn; nothing was done."}`（`executor.ts:5468-5479`） | — | — | STUCK：同一轮里我改了主意，它拒绝再出卡 |
| 9.8 | “批准的请求必须先重放”拒绝（行 328） | — | `Approved request <X> must be replayed before <Y>.` 给模型 | — | — | CONFUSING：不常见，一旦撞上模型报内部错 |
| 9.9 | listedBeforeRound 正则（行 329） | — | 同 4.10 | — | — | CONFUSING：同 4.10 |
| 9.10 | 跳数上限 6 跳（行 331） | — | 模型拿到 “Not sent: this chain reached its bot-to-bot message limit.” | — | — | CONFUSING：我看到的是“没做”而没有原因 |
| 9.11 | 两种交接形状、stop_work、wait_for_work（行 332-334） | 点 Stop everything | 停掉所有交出去的会话（行 333） | — | — | OK |
| 9.12 | 旧会话导入（行 336） | — | 最近 200 条旧消息进新会话 | — | — | OK |
| 9.13 | 答案替换状态句（行 337） | — | 不可见 | — | — | OK |

## 按 agent 看（范围扩展：每个 agent 的状态、工具、技能、交接）

一个招聘方的账号里有这些 agent（`recruiting-defaults.ts:181-362` 的四个 bot，加主聊天用的同一个 Main，加三个不是 bot 的参与者）。招聘方应该只看到“Kruit 一个助手”（`RECRUITER_LANGUAGE`，`recruiting-defaults.ts:134`：never mention teammates）。

### 谁是谁（工具 / 技能 / 在哪个对话）

| agent | 在哪里跑 | 工具（`recruiting-defaults.ts`） | 技能 | 招聘方在哪里看到它 |
|---|---|---|---|---|
| Kruit 主聊天（= Main，账号范围，`recruitingAgentScope` 对 `recruiting-global-` 对话取 `RECRUITING_ACCOUNT_WIDE_AGENT`，约 :340-360，指令 `RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS` :518） | 主聊天（侧栏“Kruit”、浮窗） | 只读 `recruiting_candidates`、记忆/历史/web、`delegate_work`、`stop_work`、`wait_for_work`、`ask_user`、`message_user`、`attach_file` | 无（`skills: []`，`userSkills:false`） | 主聊天；岗位卡 Open role（`ShellMessage.tsx:830`） |
| Main（岗位负责人，`:184-220`） | 每个岗位聊天 | 基础工具 + `recruiting_role/candidates/shortlist/research/crm_target/crm_import/scheduling/reply/reminders/notes/profiles/feedback`（:200-215） | Sourcing map、Start a role and show the first ten、Find more people、Recruiter feedback…、Role documents、Write an email or template、Find contacts、Send to people、Answer candidate replies、Book or move an interview（:216-220 附近） | 岗位聊天里“Kruit”；侧栏岗位名 |
| Sourcer（`:221-244`） | 岗位内部，Main 交给它 | 基础 + `recruiting_role/candidates/research/feedback/profiles/notes` | Sourcing map、Find more people、Recruiter feedback… | 不应出现；实际见 A6.2 |
| Outreach（`:245-273`） | 岗位内部 | 基础 + `recruiting_candidates/shortlist/reply/crm_*/reminders/notes/profiles/feedback` | Role documents、Write an email or template、Find contacts、Send to people、Answer candidate replies | 同上 |
| Scheduling（`:274-362` 前） | 岗位内部 | 基础 + `recruiting_candidates/scheduling/reminders/notes/profiles/feedback` | Role documents、Answer candidate replies、Book or move an interview | 同上 |
| 回信检查（`recruiting_checkin` 触发，由 Main 在岗位对话里跑） | 岗位聊天，自己开一次运行 | 同 Main | 同 Main | 岗位聊天里一条 Kruit 消息 / 一张回信卡（`recruiting-checkin.ts:340-380,456-480`） |
| 人搜索（外部 agent，Exa 深度搜索） | 不是 bot；由 `recruiting_research` 调 | — | — | 进度行 Finding about N people；结果落在岗位页（`recruiting-research.ts:395-441`） |
| Jev（判断，P3） | 不是 bot；写进每个人的记录 | — | — | 岗位页每人证据/档位（`judge.ts:64,79`；`VerdictLabel.tsx`，未逐行读） |
| 夜间记忆整理 routine（`Nightly memory tidy`，`memory-tidy.ts:18`；每个 bot 一条，`recruiting-bootstrap.ts:270-293`） | 定时，无人值守 | `memory` | Tidy memory | 招聘方基本看不到；它不写记忆在无人值守时被拒（行 28）；运行记录是否出现在 Routines 页 未核实（`RecruitingRoutines.tsx`） |
| 候选人对话 | **不存在**：候选人只通过邮件触达，没有候选人聊天、没有候选人 agent（grep recruiting-defaults 无 candidate chat） | — | — | 候选人的话以邮件回信进岗位（行 218-219） |

### 交接（招聘方看到的）

| 交接 | 谁交给谁 | 代码 | 招聘方看到 | 结论 |
|---|---|---|---|---|
| 主聊天 → 岗位 | Kruit 主聊天 → 该岗位的 Main（`delegate_work`，指令说“your turn ends with the call”，`:524`） | `delegate-work.ts:166-258`；`role-start.ts:208-300` | 岗位卡 + Open role，停靠在主聊天旁；主聊天这一轮结束（行 47） | CONFUSING：交过去就没话了，我不知道要等多久（行 48） |
| Main → Sourcer / Outreach / Scheduling | 岗位内 `delegate_work`（`handoff_to_bot`，行 332） | `group-handoff.ts`；`ShellMessage.tsx:380-393` | 聊天里一行 `↪ Sourcer ← Main`（agent 名字，无论是否开启工具活动都显示，只有 `block.text` 受开关控制）；`LiveWork` 里一条“以目的命名”的工作条，可点开、可取消（`LiveWork.tsx:132-150`） | CONFUSING：我看到 Sourcer、Main 这些名字（违反 P13 / AGENTS“同一个助手”，名字只应在开发者视图） |
| 岗位 → 回主聊天 | child job 结束一条消息（行 51-52） | `child-jobs.ts:229-357` | 主聊天一条转述 | CONFUSING：同 2.8 |
| 队友 → Main | “最终答案只回给交接者一次”（`:157`） | `child-jobs.ts` | “A teammate's returned result is already shown to the recruiter: reply only with what is still open.”（指令） | OK（指令要求不重复） |
| Sourcer → Outreach（草稿） | “Give an email draft to Outreach with delegate_work only when the recruiter asked, as your last call.”（Sourcer 指令） | — | 同上一行 `↪ Outreach ← Sourcer` | CONFUSING：同上 |
| 回信 → Scheduling | `已回 → 交给约面`（行 153，230） | `group-handoff.ts` | 同上 | CONFUSING：同上 |
| 停止 | `stop_work` 停所有交出去的会话（行 333） | `stop-work.ts:17` | Stop everything / Stop <name>（`ShellConversation.tsx:983`）；一个条目上可单独取消（`LiveWork.tsx` onCancel） | OK |
| 跳数上限 | 6 跳（行 331） | `bot-messages.ts:14` | 模型拿到 “Not sent: this chain reached its bot-to-bot message limit.” | CONFUSING：同 9.10 |

### 各 agent 的状态与转移（招聘方视角，沿用 (a)–(e)）

| # | agent / 转移（行） | (a) | (b) | (c) | (d) | (e) |
|---|---|---|---|---|---|---|
| A1.1 | Kruit 主聊天：问进度、列人（行 34-35，36） | 在主聊天问 | 读到的数据；岗位在干活时只给一句“稍后到这里”（`executor.ts:2763-2774`） | 几秒 | 打字、离开、Stop：同 2.1/2.2 | CONFUSING：同 2.2 |
| A1.2 | Kruit 主聊天：要写邮件 / 约面 / 连邮箱（`:518-524`） | 在主聊天说“给 X 写封邮件” | 主聊天不写，只转岗位（“Never write an email… here”）；出现岗位卡 | 一轮 + 岗位时间 | 我在主聊天里说“连我的 Gmail”：主聊天 `ask_user` 外没有 `request_connection`，所以由岗位去问（工具表无 `request_connection`） | CONFUSING：我以为一句话就办了，实际要点进岗位才看到卡 |
| A1.3 | Kruit 主聊天：没有明确岗位（`:524`，行 37-38） | 说“帮我约个人” | `ask_user` 问哪个岗位，或问是否开新岗位 | 等我 | 同 2.3 | OK |
| A1.4 | Kruit 主聊天：与招聘无关 / 关于 Kruit 自己的问题 | 问“你是谁 / 数据从哪来” | 一两句话；无关的说“我只做招聘”（`:520`） | 秒 | — | OK |
| A2.1 | Main（岗位）：开场 + 第一轮（技能 Start a role…，`:382-396`；行 104-107） | 从主聊天转来的原话；或直接在岗位聊天说 | 一句“我在做什么”（`RECRUITING_RESPONSIBILITIES` 要求 open with one line）+ 进度行 + 一轮列表（≤10）+ 旁边一个问题 | 首轮 1–4 分钟 | 同 4.1 | CONFUSING：同 4.1/4.2 |
| A2.2 | Main：反馈、改要求（技能 Recruiter feedback…，`:414-426`；行 116-118） | 打字或点 Calibration 按钮 | 回复 + 下一轮 | 几秒 + 几分钟 | 同 4.4 | CONFUSING：同 4.4 |
| A2.3 | Main：自己挑谁展示（指令 `:153-155`：“who a round shows is your choice… leave out only people who clearly miss a must”） | 无 | 一行“我留下了 N 个没展示，因为…” | — | — | CONFUSING：一个数“留下 N 个”（P5），且是 Kruit 自己的挑选（P2 / P3 的边界，维护者定，P12） |
| A2.4 | Main：文档（Role documents，`:427-434`） | 说“写个 JD / 匿名 PDF” | 回复里的文件（`attach_file`）；是否出现在岗位页 未核实 | 几十秒 | — | OK（未核实文件位置） |
| A2.5 | Main：角色记忆 / 账户记忆（`:157-161` Account memory） | 说“以后都…” | 记忆更新（`message_user` 无）；招聘方在哪看到被记住的偏好 未核实 | — | 撤回偏好：说“忘掉它”，模型 forget | CONFUSING：我不知道它记住了什么、在哪看、怎么删（未核实有无记忆页） |
| A3.1 | Sourcer：搜索与保存（Find more people，`:397-411`） | 无（Main 交给它或岗位里隐含） | 进度行（同 4.1）；`↪ Sourcer ← Main` 一行 | 同 4.1 | 同 4.1 | CONFUSING：同 4.1 与交接 |
| A3.2 | Sourcer：把邮件草稿交给 Outreach（指令末条） | 说“同时给他们写邮件” | 交接行 + 邮件稿（卡在发送前） | 一轮 | — | CONFUSING：同交接 |
| A4.1 | Outreach：找邮箱（Find contacts，`:448-455`；行 186-188） | 说“找邮箱” | 文字一句；Looking up emails + 倒计时（`LiveWork.tsx:334`） | 秒到分钟 | 超时 pending，下次重新付费（行 212） | CONFUSING：同 6.6 |
| A4.2 | Outreach：写首封与模板（Write an email…，`:435-447`；行 164） | 说“写首封 / 改模板” | 全文在回复里，发送卡上再给一次 | 几秒 | 改主意：直接说 | OK |
| A4.3 | Outreach：发送（Send to people，`:456-473`；行 178-195） | 说“发” | 路线选择、发送卡、排队条（同 6.2-6.10） | 同 6.7 | 同 6.7 | CONFUSING：同 6.2-6.10 |
| A4.4 | Outreach：回信（Answer candidate replies，`:474-485`；行 218-229） | 在卡上改字确认 | 回信卡，待答问题列表 | 等我 | 同 6.16 | CONFUSING：同 6.16 |
| A4.5 | Outreach：加入发件名单 / CRM 导入（`recruiting_shortlist`、`recruiting_crm_import`，行 150） | 说“加进去 / 导入这个文件” | 回复 + 岗位页名单 | 秒到分钟 | CRM 导入是否要确认：`useShellController` 里有 “Import the candidates in this file into this role.”（`ShellConversation.tsx:257`），确认细节 未核实 | OK（未核实） |
| A5.1 | Scheduling：读日历 / 候选人时间（Book or move an interview，`:486-517`；行 250-255） | 说“约周四” | 连接卡或空闲时间 | 秒 | 同 7.1-7.2 | OK |
| A5.2 | Scheduling：预约/改期/取消（行 256-265） | 点确认 | 卡 + 确认信 | 同 7.4-7.7 | 同 7.4-7.7 | CONFUSING：同 7.4-7.7 |
| A5.3 | Scheduling：只有它读日历（指令：“Your calendar is the assigned scheduling connection; never ask to connect another”） | 无 | 连接日历的卡由谁出：Scheduling 出，主聊天不出（主聊天没有 `request_connection`） | — | — | CONFUSING：我在主聊天说“约面”，最后在岗位里看到“连日历”的卡 |
| A6.1 | 回信检查（行 218-220，243） | 无（定时） | 岗位聊天出现一条 Kruit 消息或一张回信卡；自动回复被正则吞掉 | 周期 未核实 | 离开：回来可能已有一条；审批卡无邮件 | CONFUSING：同 6.13-6.16 |
| A6.2 | 交接行 `↪ X ← Y`（`ShellMessage.tsx:380`） | 无 | 在岗位聊天里看到 agent 名字 | — | — | CONFUSING：名字违反 P13（AGENTS“系统生成的 agent 身份……只属于开发者视图”） |
| A7.1 | 人搜索（外部，行 104-105） | 无 | 进度行；搜索失败/空：模型换说法再搜（行 108） | 1–4 分钟，最长 14 分钟（行 105） | 同 4.1 | CONFUSING：同 4.1 |
| A7.2 | Jev 判断（行 106） | 无 | 每人证据与档位在岗位页 | 几十秒到几分钟，上限 12 秒总限/120 人/6000 字截断（行 106） | — | CONFUSING：人多时有人没被判，是否标“未检查”不清（P11，行 106 的删除项） |
| A8.1 | 夜间记忆整理 routine | 无 | 无 | 夜里 | — | OK（对招聘方不可见；是否出现在 Routines 页 未核实） |
| A9.1 | 候选人对话 | 无 | 不存在：候选人只通过邮件，我无法看到“候选人在问什么”以外的聊天 | — | — | OK（本来就没有） |

## 计数（逐行表）

| 部分 | 行数 | OK | CONFUSING | STUCK |
|---|---|---|---|---|
| 状态机逐行表（0–9 节） | 90 | 35 | 50 | 5 |
| 按 agent 看（A 节） | 25 | 8 | 17 | 0 |
| 合计 | 115 | 43 | 67 | 5 |

STUCK 行：6.3（缺发件人）、6.4（连接卡被拦）、6.15（回信漏读）、8.4（停止后打字不处理）、9.7（同类审批自动拒）。缺失项 14 个（M1–M14）。A 节与 0–9 节有重复根因，同一个问题在两处各计一行；去重后根因约 40 个。

## 缺失的、招聘方会想要的转移

补充（来自 agent 视角）：M15 交接行不显示 agent 名字（现在 `ShellMessage.tsx:380-393` 总显示 `↪ Sourcer ← Main`，P13）；M16 招聘方能看和删 Kruit 记住的偏好（A2.5，未核实有无页面，P4、P13）。

| # | 招聘方想要 | 现状（代码/行） | 应该有什么 | 原则 |
|---|---|---|---|---|
| M1 | “我改主意了，要求变一下” | 能改：聊天说、岗位页 Edit criteria（`RecruitingRoleTab.tsx:67`）；但改完不告诉我旧人有没有重判（行 85）；页面词是 Criterion / Version / Search filters（`:50,183,348`）；没有“回到上一版”（有 revision，没有入口，未核实） | 保存后聊天里一句事实：“已改，旧的 N 人档位没变 / 需要我重判吗”；页面用招聘方自己的话；回到上一版 | P4、P3、P13、P14 |
| M2 | “撤销我刚才在卡上的回答” | 卡答完只显示 “Answered: …”（`AskCard.tsx:45-59`）；没有改答案；过期后 “We can't continue without your answer.”（`:383`） | 没发出前（问题卡、排队中邮件）能改；已发出的明说“已发出，不能收回” | P15、P14、P17 |
| M3 | “我的岗位在哪” | 侧栏 All roles + 岗位卡（只在转交那一刻出现，`ShellMessage.tsx:830`）；手机岗位页只读（`recruiting.tsx`） | 主聊天任何时候问都给“岗位名 + Open role”；手机也能打开岗位聊天 | P13、P14 |
| M4 | “它现在在干什么” | 进度行有倒计时（`LiveWork.tsx`），主聊天却把人扣下只给“稍后”（行 36、63）；侧栏只有一个点 | 每个岗位一行事实（搜到第几轮、已给我看几个、在等谁），主聊天和侧栏同一份（file16 #24、dup 第 3 类） | P11、P16、P13 |
| M5 | “暂停外联 / 先别发” | 只能打字；`SendQueue.tsx:61-70` 只有 Send now / Resume sending（点了还是出新卡）；没有“暂停发送”按钮 | 岗位页一个 Pause sending 按钮（内部动作，不要确认；恢复才需要） | P15、P17（暂停不是对外发送） |
| M6 | “隔天回来，发生了什么” | 蓝点 Unread、浮窗 “N items need your attention”；没有离开后摘要；24 小时卡作废（行 322） | 打开岗位先看到“你离开后：找到 N 个并给你看了；X 在等你；发出 Y 封；收到 Z 封回信”，一次，不重复 | P14（每份名单只给一次）、P16、P13 |
| M7 | “需要我确认的事，别让我错过” | 提醒邮件只对岗位对话里的问题卡、10 分钟后一次（`recruiting-question-nudge.ts:29-33,~66`）；审批卡（发信、回信、约面）和主聊天的卡没有邮件；邮件是英文；写的是 bot 名 | 所有等我的卡（含确认）都有同一种提醒，用岗位名和一句具体内容；不替我确认 | P15、P17（不自动确认）、P13、P18 |
| M8 | “停下并告诉我停了什么” | 停后一行 ◷ + Continue 仅在最新时；停后打字 parked 不处理（行 292）；供应商侧、已确认待发的是否取消 未核实 | 停下后说清“已找到的人保留了；X 还在后台，要不要也停”；停后打的字照常处理 | P15、P11 |
| M9 | “预算到了怎么办” | 英文一句含美元和 tool calls（`run-state.ts:139-148`），搜索 ultra/2 美元（行 135） | 说“我暂停了，还差 N 个，要继续吗”，不报美元和内部词；与 P6/P19 的关系由维护者定（P12） | P6、P13、P19 |
| M10 | “全部确认这批邮件” | 每人一张发送卡（行 185）；Instantly 路线一张列全 | Gmail 路线也一张列出全部收件人（仍是本人确认，不是批量授权） | P17、P14 |
| M11 | “这个人别再联系”按钮 | 只有 Pause consideration / Resume consideration（`CandidateFeedback.tsx:171-177`）；不再联系要打字（行 154） | 页面上一个“别再联系”入口，与“暂不考虑”分开 | P17（hold/pass 与发拒信是两件事，行 5/AGENTS） |
| M12 | “我在主聊天问的，答案别两遍” | 结果回主聊天再讲一遍、卡复制两处（行 49-51） | 卡只在岗位聊天出一张；主聊天只出链接 | P14、P13（交接线程 PR B） |
| M13 | “发件地址要多久” | “has been notified that it is needed” 无时间无按钮（行 183） | 说明现在能做什么（连 Gmail），并给结果通知 | P14、P15 |
| M14 | “订面试要一次确认” | 预约卡 + 确认信卡（行 257、261） | 把确认信并进同一张预约卡（内容和时间一次确认） | P17、P14 |

## 说明

- 手机端：岗位页只读（`apps/mobile/app/recruiting.tsx`），没有改要求、没有校准投票；mobile 对话页的卡和 Stop 未逐行读，一律 未核实。
- 站内推送：提醒文字写的是 `botName`（`stuck-work.ts:84-115`），岗位名是否替换 未核实。
- 邮件语言：recruiter 邮件文本固定英文（`recruiting-question-nudge.ts:120-121`），未见按语言切换（`completion-email.ts` 同）。未核实是否另有本地化层。
- 所有“模型转述”的文案是模型自己的话，实际措辞随运行而变；这里的结论依据的是它拿到的事实和代码里写死的字。
