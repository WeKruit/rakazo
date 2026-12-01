import type { ReplyLanguage } from "@rakazo/core";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import type { InstantlyActivationDisplay } from "./instantly-native-writes.js";

type Words = readonly [english: string, chinese: string];
const sender: Record<string, Words> = {
  active: ["ready to send", "可发送"],
  provisioning: ["still being set up, cannot send yet", "配置中，暂时无法发送"],
  setup_pending: ["still being set up, cannot send yet", "配置中，暂时无法发送"],
  unavailable: ["cannot send right now", "暂时无法发送"],
};
const warmup: Record<string, Words> = {
  active: ["warming up", "正在逐步增加发送量"],
  starting: ["starting to warm up", "正在开始少量发送"],
  paused: ["not warming up", "已暂停增加发送量"],
};
const campaign: Record<string, Words> = {
  Active: ["already sending to others", "正在给其他人发信"],
  Paused: ["paused; this send resumes it", "目前已暂停，此次确认将恢复发送"],
  Completed: ["finished earlier; this send starts it again", "此前已结束，此次确认将重新开始发送"],
};
const unknownState: Words = ["not known", "未知"];
type Email = { subject: string; body: string };

export function formatCampaignApproval(
  display: InstantlyActivationDisplay,
  language: ReplyLanguage = "en",
) {
  const zh = language === "zh";
  const text = (en: string, chinese: string) => (zh ? chinese : en);
  const field = (en: string, chinese: string, value: string) =>
    zh ? `${chinese}：${value}` : `${en}: ${value}`;
  const missing = text("unknown", "未知");
  const emailLines = (email: Email, indent: string) => [
    indent +
      field(
        "Subject",
        "主题",
        email.subject || text("(a reply in the same thread)", "（在原对话内回复）"),
      ),
    indent + text("Body:", "正文："),
    ...htmlToPlainText(email.body)
      .split("\n")
      .map((line) => (line && indent ? indent + line : line)),
  ];
  const followUps = (steps: (Email & { after: string })[], indent: string) =>
    steps.flatMap((step, i) => [
      indent +
        text(`Follow-up ${i + 1}, ${step.after}:`, `第 ${i + 1} 封跟进邮件（${step.after}）：`),
      ...emailLines(step, indent),
    ]);
  const count =
    display.recipientCount === null
      ? missing
      : display.recipientCount >= 100
        ? "100+"
        : String(display.recipientCount);
  const statusLabel = display.status ? campaign[display.status] : undefined;
  const shown = display.recipients.slice(0, 20);
  const hidden = display.recipients.length - shown.length;
  const withFollowUps =
    display.followUps?.length || display.recipients.some((r) => r.followUps?.length);
  return [
    field("Role", "岗位", display.campaignName ?? text("this role", "当前岗位")),
    field("From", "发件人", display.mailbox ?? missing),
    ...(display.senderState
      ? [
          field(
            "Sending address",
            "邮箱状态",
            text(...(sender[display.senderState.state] ?? unknownState)),
          ),
          field("Warmup", "发信量", text(...(warmup[display.senderState.warmup] ?? unknownState))),
        ]
      : []),
    text(`To (${count}):`, `收件人（${count}）：`),
    ...shown.flatMap((r) => [
      `- ${r.name ? `${r.name} <${r.email}>` : r.email}` +
        (r.emailType
          ? text(
              ` (${r.emailType} email)`,
              r.emailType === "work" ? "（工作邮箱）" : "（个人邮箱）",
            )
          : ""),
      ...(r.personalization ? ["  " + field("Opening", "个性化开头", r.personalization)] : []),
      ...(r.alreadyEmailedAt
        ? [
            "  " +
              field(
                "First email already confirmed",
                "首次联系已确认",
                r.alreadyEmailedAt.slice(0, 16).replace("T", " ") + " UTC",
              ),
          ]
        : []),
      ...(r.firstEmail ? emailLines(r.firstEmail, "  ") : []),
      ...(r.followUps ? followUps(r.followUps, "  ") : []),
    ]),
    ...(hidden ? [text(`- and ${hidden} more`, `- 另有 ${hidden} 人`)] : []),
    ...(display.takenOut?.length
      ? [
          field(
            "Taken out of the queue, not emailed",
            "已移出队列，未发信",
            display.takenOut.join(", "),
          ),
        ]
      : []),
    field(
      "Send time",
      "发送时间",
      display.schedule === "Now" ? text("Now", "立即发送") : (display.schedule ?? missing),
    ),
    ...(display.firstEmail === undefined
      ? []
      : display.firstEmail
        ? emailLines(display.firstEmail, "")
        : [text("Body: no email content yet", "正文：尚无邮件内容")]),
    ...(display.followUps ? followUps(display.followUps, "") : []),
    ...(statusLabel
      ? [field("Campaign", "外联状态", text(...statusLabel))]
      : []),
    "",
    withFollowUps
      ? text("Confirm sending these emails to these recipients", "确认向以上收件人发送这些邮件")
      : text("Confirm sending the first email to these recipients", "确认向以上收件人发送首封邮件"),
  ].join("\n");
}
