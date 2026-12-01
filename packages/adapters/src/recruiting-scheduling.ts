import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { RecruitingSchedulingPlan } from "@rakazo/contracts";
import {
  RecruitingSchedulingApprovalEvidenceSchema,
  RecruitingSchedulingPlanInputSchema,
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
) {
  const local = (timeZone: string, instant: string) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "longOffset",
      hourCycle: "h23",
    }).format(new Date(instant));
  return [
    "Scheduling plan",
    `Role: ${plan.roleTitle}`,
    `Candidate: ${plan.candidate.name} <${plan.candidate.email}>`,
    `Interviewer: ${plan.interviewer.name} <${plan.interviewer.email}>`,
    `Candidate time: ${local(plan.candidate.timeZone, plan.calendar.start)} – ${local(plan.candidate.timeZone, plan.calendar.end)} (${plan.candidate.timeZone})`,
    `Interviewer time: ${local(plan.interviewer.timeZone, plan.calendar.start)} – ${local(plan.interviewer.timeZone, plan.calendar.end)} (${plan.interviewer.timeZone})`,
    ...(plan.clockChoice
      ? [`Time selection (${plan.clockChoice.source}): “${plan.clockChoice.quote}”`]
      : []),
    ...(operation === "book" && plan.addGoogleMeetUrl ? ["Google Meet link requested for the guests"] : []),
    `UTC interval: ${plan.calendar.start} – ${plan.calendar.end}; ${plan.calendar.lengthInMinutes} minutes`,
    ...(plan.originalEmail
      ? [
          `Original conversation: ${plan.originalEmail.subject}`,
          `Sending mailbox: ${plan.originalEmail.eaccount}`,
        ]
      : []),
    ...(plan.requests?.guests.length ? [`Also invited: ${plan.requests.guests.join(", ")}`] : []),
    ...(operation === "book"
      ? [
          `Invitation: ${googleEventArguments(plan).summary}`,
          ...(plan.invitationBody ? [plan.invitationBody] : []),
        ]
      : []),
    ...(plan.requests?.notes
      ? [`Notes for the later confirmation, verbatim: ${plan.requests.notes}`]
      : []),
    operation === "confirm"
      ? "This message confirms the specific verified booking linked to this plan, in the original conversation."
      : "Saving this plan did not authorize this invitation. Review the exact invitation below.",
  ].join("\n");
}
