import type { ReplyLanguage } from "@rakazo/core";
import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { RecruitingSchedulingPlan } from "@rakazo/contracts";
import {
  MEETING_LINK_LABELS,
  RecruitingSchedulingApprovalEvidenceSchema,
  RecruitingSchedulingPlanInputSchema,
  SchedulingTimeZoneSchema,
} from "@rakazo/contracts";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { gmailSchedulingConfirmation, googleEventArguments } from "@rakazo/db";
import type { z } from "zod";
import { calendarEvidenceHash } from "./calendar-approval.js";

export const SchedulingApprovalEvidenceSchema = RecruitingSchedulingApprovalEvidenceSchema;
export type SchedulingApprovalEvidence = z.infer<typeof SchedulingApprovalEvidenceSchema>;
export function schedulingPlanHash(plan: RecruitingSchedulingPlan) {
  const {
    id: _id,
    createdAt: _created,
    bookingEventId: _event,
    bookingEffectId: _booking,
    confirmationEffectId: _confirmation,
    bookingStatus: _bs,
    confirmationStatus: _cs,
    roleTitle,
    clockChoice,
    mailSourceRevision,
    mailSourceId,
    mailRead,
    ...input
  } = plan;
  return calendarEvidenceHash({
    input: RecruitingSchedulingPlanInputSchema.parse(input),
    roleTitle,
    ...(clockChoice ? { clockChoice } : {}),
    mailSourceRevision,
    mailSourceId,
    mailRead,
  });
}
const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
/** The booking call's arguments the reviewed plan allows, used when the agent passes none. */
export const schedulingBookingArguments = googleEventArguments;
export function assertSchedulingCall(
  plan: RecruitingSchedulingPlan,
  operation: "book" | "confirm",
  route: ConnectorRoute,
  args: Record<string, unknown>,
) {
  if (operation === "confirm" && plan.requests?.notes) {
    const body = object(args.body);
    const text = route.toolName === "send_message" ? args.body : body?.text;
    if (typeof text !== "string" || !text.includes(plan.requests.notes))
      throw new Error("Confirmation must preserve the reviewed notes verbatim in its text body");
  }
  if (route.connectorId !== "mcp")
    throw new Error("This scheduling plan requires its exact assigned native source");
  if (operation === "book") {
    if (
      route.resourceId !== plan.calendar.sourceId ||
      route.resourceRevision !== plan.calendar.sourceRevision ||
      route.toolName !== "create_event" ||
      stableJsonValue(args) !== stableJsonValue(googleEventArguments(plan))
    )
      throw new Error(
        "Booking arguments do not match the exact reviewed candidate, interval and guests",
      );
  } else if (
    !plan.originalEmail ||
    route.resourceId !== plan.mailSourceId ||
    route.resourceRevision !== plan.mailSourceRevision ||
    (route.toolName === "send_message"
      ? !gmailSchedulingConfirmation(plan, args)
      : route.toolName !== "native_instantly_reply_to_email" ||
        args.reply_to_uuid !== plan.originalEmail.providerMessageId ||
        args.eaccount !== plan.originalEmail.eaccount) ||
    ["cc", "bcc", "cc_address_email_list", "bcc_address_email_list"].some((key) => key in args)
  ) {
    throw new Error(
      "Confirmation must use the reviewed original message and mailbox without additional recipients",
    );
  }
}
export function schedulingPlanReview(
  plan: RecruitingSchedulingPlan,
  operation: "book" | "confirm",
  language: ReplyLanguage = "en",
  recruiterZone?: string,
) {
  const zh = language === "zh";
  const field = (en: string, cn: string, value: string) =>
    zh ? `${cn}：${value}` : `${en}: ${value}`;
  // Month spelled out: "08/12" reads as August to a US recruiter and December elsewhere.
  const local = (timeZone: string, instant: string) =>
    new Intl.DateTimeFormat(zh ? "zh-CN" : "en-GB", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "longOffset",
      hourCycle: "h23",
    }).format(new Date(instant));
  const clock = (timeZone: string, instant: string) =>
    new Intl.DateTimeFormat(zh ? "zh-CN" : "en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(instant));
  // The end shows only its clock when it shares the start's day and offset (not across DST).
  const day = (timeZone: string, instant: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone, timeZoneName: "longOffset" }).format(
      new Date(instant),
    );
  const minutes = `${plan.calendar.lengthInMinutes}${zh ? " 分钟" : " minutes"}`;
  const interval = (timeZone: string) =>
    `${local(timeZone, plan.calendar.start)} – ${
      day(timeZone, plan.calendar.start) === day(timeZone, plan.calendar.end)
        ? clock(timeZone, plan.calendar.end)
        : local(timeZone, plan.calendar.end)
    } (${timeZone}, ${minutes})`;
  const sameZone = plan.candidate.timeZone === plan.interviewer.timeZone;
  const device = SchedulingTimeZoneSchema.safeParse(recruiterZone).data;
  return [
    field("Role", "岗位", `${plan.roleTitle}`),
    field("Candidate", "候选人", `${plan.candidate.name} <${plan.candidate.email}>`),
    field(
      plan.interviewerIsOrganizer ? "Calendar organizer" : "Invited interviewer",
      plan.interviewerIsOrganizer ? "日历组织者" : "受邀面试官",
      `${plan.interviewer.name} <${plan.interviewer.email}>`,
    ),
    ...(device && device !== plan.candidate.timeZone && device !== plan.interviewer.timeZone
      ? [field("Your time", "你的当地时间", interval(device))]
      : []),
    ...(sameZone
      ? [field("Time", "时间", interval(plan.candidate.timeZone))]
      : [
          field("Candidate time", "候选人当地时间", interval(plan.candidate.timeZone)),
          field("Interviewer time", "面试官当地时间", interval(plan.interviewer.timeZone)),
        ]),
    ...(plan.clockChoice
      ? [field("Time selection", "选择时间的原话", `“${plan.clockChoice.quote}”`)]
      : []),
    ...(operation === "book" && plan.externalMeeting
      ? [field("Meeting link", "会议链接", MEETING_LINK_LABELS[plan.externalMeeting.provider])]
      : []),
    ...(operation === "book" && plan.addGoogleMeetUrl
      ? [
          field(
            "Meeting link",
            "会议链接",
            plan.meetingLinkFallback
              ? zh
                ? `Google Meet（${MEETING_LINK_LABELS[plan.meetingLinkFallback.requested]} 未连接，仅本次使用 Google Meet）`
                : `Google Meet for this interview because ${MEETING_LINK_LABELS[plan.meetingLinkFallback.requested]} isn't connected`
              : "Google Meet",
          ),
        ]
      : []),
    ...(plan.originalEmail
      ? [
          field("Original conversation", "原邮件", `${plan.originalEmail.subject}`),
          field("Sending mailbox", "发件邮箱", `${plan.originalEmail.eaccount}`),
        ]
      : []),
    ...(plan.requests?.guests.length
      ? [field("Also invited", "其他参与人", `${plan.requests.guests.join(", ")}`)]
      : []),
    ...(operation === "book"
      ? [
          field("Invitation", "邀请标题", `${googleEventArguments(plan).summary}`),
          ...(plan.invitationBody ? [plan.invitationBody] : []),
        ]
      : []),
    ...(plan.requests?.notes
      ? [
          field(
            "Notes for the later confirmation, verbatim",
            "确认邮件须保留的原话",
            `${plan.requests.notes}`,
          ),
        ]
      : []),
    operation === "confirm"
      ? zh
        ? "批准后，在候选人原邮件中回复这场已预订的面试。"
        : "Approve to reply in the candidate’s original conversation about this booking."
      : zh
        ? "批准后，日历会向以上参与人发送邀请。"
        : "Approve to send this calendar invitation to the guests listed above.",
  ].join("\n");
}
