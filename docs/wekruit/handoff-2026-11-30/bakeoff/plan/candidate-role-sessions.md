# 候选人在岗位内的独立通信会话

每位已联系候选人在一个岗位中有一个可恢复的原生 Claude 子会话。招聘者在岗位中批准发送。供应商的邮箱、邮件和线程 ID 用于核验消息的出处、归属与投递结果。

## 原生能力

冻结版 9a0865578 的单人验收中，两封来信唤醒同一个岗位 Main。当前 `admitCandidateArrival` 根据来源邮箱和原件选岗，向岗位的 `(threadId, botId)` 追加输入。该岗位的 441 条 SDK transcript 记录都在主路径。

Claude Agent SDK 0.3.332 的 `Agent` 返回真实的 `agentId`，`SendMessage` 可在母会话中续用该 ID。现有 `claudeTranscript` 按 `subpath` 保存子会话。本机用同一 SessionStore 启动两个独立 SDK 进程，分别使用空工作目录和配置目录。第二次按原 agentId 投递，子会话同时读到原首封与新回复，主管上下文中的另一人标记未出现。模型由本机合成服务控制。普通 Outreach 子 agent 的权限按工具种类划分，独立候选人需要单独限域。

## 实施顺序

1. 给现有已确认的人岗身份建立持久通信记录。保存岗位原生会话 ID、真实子 agent ID、经审核的候选人键和经验证的收件地址。邮箱新线程引用供应商连接、实际发送邮箱和线程 ID。建会话及投递同一份原件均需幂等。
2. 首邀逐人按实际投递回执绑定，并把该人获批的正文作为子会话首条原件。拒绝、故障或不确定发送不得生成已送达事实。批量审批仍按每封的独立投递结果处理。
3. 复用现有入站归岗和选岗逻辑。原线程有已核对绑定时直接找到订阅的人岗会话。该人另起主题时只用已验证的人岗身份确认归属，跨岗冲突等待原有人工选岗。纠正仅带人确认的原信和指示。经确认的老通信按当前人岗可读原件初始化，不复制岗位主会话或同事的私人资料。
4. 新子会话只接收宿主根据持久原件构建的输入，不继承岗位邮件读取权限。主管原生 Agent 和 SendMessage 的目标由宿主核对，并用已授权原件替换自由文本。恢复时校验父会话与子 agent ID。来信重复通知、重复审批、worker 中断必须复用同一人岗绑定和原件。
5. 验收从同岗两人与跨岗同一邮箱开始。验证两人收到的首封和来信内容、不同主题持续原会话、重启后子会话实际读回首次私有标记、他人标记不可见。另测重复入站、拒绝或部分成功、迟到原件、选岗更正和旧邮件首次接入。每个外发仍要求原岗位人工审批和收件端独立回执。

## 可重跑验收

在迁移完成的本机临时 PostgreSQL 中，将 `DATABASE_URL` 和 `INBOX_TEST_DATABASE_URL` 指向同一库，设置 `VERIFY_DATABASE=1`。运行 `pnpm exec vitest run packages/adapters/src/agent-session/candidate-correspondence.postgres.test.ts packages/adapters/src/candidate-mail-arrival.postgres.test.ts packages/adapters/src/candidate-mail-materials.postgres.test.ts packages/adapters/src/agent-session/tools/connector/sends.postgres.test.ts --maxWorkers 1`。可选的 `CANDIDATE_SESSION_TEST_RECEIPT` 文件保存合成模型收到的原文、原生子会话 ID 和数据库投递时间。

真实 SDK 启动三个使用空目录的 CLI 进程。第一人和第二人分别建立独立子会话。第一人来信的重复入站只唤醒一次，第三个进程以第一人的原 ID 收到首邀及回信。每个孩子只收到自己原文。测试从已持久化的合成 Gmail 投递回执起步，另对应用现有的授权派发、同邮箱跨岗人选和旧邮件做 PostgreSQL 回归。模型选择工具由本机协议夹具控制。Instantly 在其实际逐人发件原件可读时建立记录，仅有排期时继续等待原件。
