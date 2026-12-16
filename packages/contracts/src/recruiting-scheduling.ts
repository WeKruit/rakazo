import * as z from "zod";
import { Id, IsoDate } from "./ids.js";
import {
  RecruitingCorrespondenceReferenceSchema,
  RecruitingFeedbackInputSchema,
} from "./recruiting.js";

/** Explicit participant timezone; never inferred from another participant or browser. */
export const SchedulingTimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value }).format(0);
      return value.includes("/") || value === "UTC";
    } catch {
      return false;
    }
  }, "An explicit IANA timezone is required");
const ClockChoice = z.strictObject({
  source: z.enum(["candidate_email", "recruiter_message"]),
  quote: z.string().trim().min(1).max(500),
});
const InvitationBody = z.string().trim().min(1).max(8000).describe(
  "Exact candidate-facing invitation text shown to all guests. Write it from the agreed role, participants and purpose. Keep private preparation notes separate.",
);
const Participant = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.email(),
  timeZone: SchedulingTimeZoneSchema,
});
/** The connected calendar a plan books on: interviews are booked on Google Calendar only. */
export const SchedulingCalendarProviderSchema = z.literal("google_calendar");
export const RecruitingSchedulingSlotSchema = z
  .strictObject({
    provider: SchedulingCalendarProviderSchema,
    sourceId: Id,
    sourceRevision: z.number().int().positive(),
    // The free-time read the time came from, when the workbench picked one of its times.
    availabilityEffectId: Id.optional(),
    start: z.iso.datetime(),
    end: z.iso.datetime(),
    lengthInMinutes: z.number().int().positive(),
  })
  .refine(
    (value) => Date.parse(value.end) - Date.parse(value.start) === value.lengthInMinutes * 60_000,
    "The selected interval must match its explicit duration",
  );
/**
 * How interview video links are made, chosen by the recruiter (Settings or standing_choices):
 * Google Meet from their Google Calendar (the default), or Zoom from their own Zoom account.
 */
export const MeetingLinkProviderSchema = z.enum(["google_meet", "zoom"]);
export type MeetingLinkProvider = z.infer<typeof MeetingLinkProviderSchema>;
export const MEETING_LINK_LABELS: Record<MeetingLinkProvider, string> = {
  google_meet: "Google Meet",
  zoom: "Zoom",
};
const ExternalProvider = MeetingLinkProviderSchema.exclude(["google_meet"]);
export const ExternalMeetingSchema = z.strictObject({
  provider: ExternalProvider,
  sourceId: Id,
  sourceRevision: z.number().int().positive(),
});
export type ExternalMeeting = z.infer<typeof ExternalMeetingSchema>;
export const RecruitingSchedulingPlanInputSchema = z.strictObject({
  invitationBody: InvitationBody.optional(),
  // Google Calendar makes the Meet link with the event.
  addGoogleMeetUrl: z.literal(true).optional(),
  // Bound by the server, never supplied by a client or the agent.
  externalMeeting: ExternalMeetingSchema.optional(),
  meetingLinkFallback: z
    .strictObject({ requested: ExternalProvider, reason: z.literal("not_connected") })
    .optional(),
  threadId: Id,
  roleId: Id,
  expectedRoleRevision: z.number().int().positive(),
  // Null for a person the recruiter named by address who never wrote: the calendar's own
  // invitation is the notice, so there is no email thread to confirm in.
  originalEmail: RecruitingCorrespondenceReferenceSchema.nullable(),
  // A person the recruiter typed by address has no saved candidate: their campaign lead is the record.
  candidate: Participant.extend({ candidateKey: Id.optional() }),
  interviewer: Participant,
  interviewerIsOrganizer: z
    .literal(true)
    .optional()
    .describe(
      "Set true when the interviewer is hosting from the connected calendar. Only separate invited interviewers belong on the guest list.",
    ),
  calendar: RecruitingSchedulingSlotSchema,
  requests: z
    .strictObject({
      guests: z
        .array(z.email())
        .max(20)
        .refine(
          (values) => new Set(values.map((value) => value.toLowerCase())).size === values.length,
          "Guest emails must be unique",
        ),
      notes: z.string().max(1000),
    })
    .optional(),
});
export type RecruitingSchedulingPlanInput = z.infer<typeof RecruitingSchedulingPlanInputSchema>;
export const RecruitingSchedulingPlanSchema = RecruitingSchedulingPlanInputSchema.extend({
  clockChoice: ClockChoice.extend({ sourceId: Id }).optional(),
  id: Id,
  createdAt: IsoDate,
  roleTitle: z.string().min(1),
  mailSourceId: Id.nullable(),
  mailSourceRevision: z.number().int().positive().nullable(),
  mailRead: z.strictObject({ effectId: Id, linkedRunId: Id, messageId: Id.nullable() }).nullable(),
  // Cancelled: the booking was made and a later confirmed cancellation of it completed.
  bookingStatus: z.enum(["pending", "completed", "failed", "uncertain", "cancelled"]).nullable(),
  confirmationStatus: z.enum(["pending", "completed", "failed", "uncertain"]).nullable(),
  // The provider event identity proven by this plan’s booking receipt or calendar readback.
  bookingEventId: Id.optional(),
  bookingEffectId: Id.nullable(),
  confirmationEffectId: Id.nullable(),
});
export type RecruitingSchedulingPlan = z.infer<typeof RecruitingSchedulingPlanSchema>;
/**
 * The agent drafts a plan from the time agreed and, when the candidate wrote, the email it read;
 * the server takes the email's exact references from that saved read and books on the connected
 * Google Calendar. A person the recruiter named only by address is booked by that address.
 */
export const RecruitingSchedulingPrepareInputSchema = z.strictObject({
  invitationBody: InvitationBody.optional(),
  addMeetingLink: z
    .literal(true)
    .optional()
    .describe("A video link from the recruiter's meeting tool."),
  meetingLink: MeetingLinkProviderSchema.optional().describe(
    "One interview only, including a new Google Meet card when Zoom failed before sending.",
  ),
  clockChoice: ClockChoice.optional().describe(
    "For a repeated local time only: quote the candidate email being read or the current recruiter's own message that distinguishes the two occurrences. If they did not choose one, ask with the two option labels offered by prepare.",
  ),
  mailSourceId: Id.optional().describe("The sourceId of the observed incoming message in this role, when preparing with emailId."),
  emailId: Id.max(1600)
    .optional()
    .describe(
      "Provider id of the candidate's email you read with get_email, or with Gmail get_message or get_thread (select the incoming message ID); leave it out when the candidate never wrote.",
    ),
  candidate: z.strictObject({
    email: z
      .email()
      .optional()
      .describe(
        "The candidate's address as the recruiter gave it, when there is no email to read.",
      ),
    candidateKey: Id.optional().describe(
      "The candidate's saved candidateKey in this role; leave it out for a person the recruiter gave by email.",
    ),
    name: Participant.shape.name,
    timeZone: SchedulingTimeZoneSchema,
  }),
  interviewer: Participant,
  interviewerIsOrganizer: z
    .boolean()
    .optional()
    .describe(
      "Choose true when the interviewer hosts from the connected calendar, or false when the interviewer is a separate invited guest.",
    ),
  startTimeZone: SchedulingTimeZoneSchema.optional().describe(
    "The IANA zone of the actual local time agreed by the person. Defaults to the interviewer’s zone.",
  ),
  start: z.iso
    .datetime({ offset: true })
    .describe(
      "The interview's start as an ISO date-time using the agreed local time and its UTC offset (3pm in New York in winter ends in T15:00:00-05:00).",
    ),
  lengthInMinutes: z.number().int().positive(),
  guests: z
    .array(z.email())
    .max(20)
    .optional()
    .describe("Everyone else the recruiter wants invited, by the address they gave."),
});
export type RecruitingSchedulingPrepareInput = z.infer<
  typeof RecruitingSchedulingPrepareInputSchema
>;
/**
 * What came of one interview, in the recruiter's words: advance to the next round (or an offer),
 * hold, pass, the candidate did not show, or the candidate withdrew.
 */
export const RecruitingInterviewOutcomeSchema = z.enum([
  "advance",
  "offer",
  "hold",
  "pass",
  "no_show",
  "withdrew",
]);
export type RecruitingInterviewOutcome = z.infer<typeof RecruitingInterviewOutcomeSchema>;
export const RecruitingInterviewOutcomeFields = {
  eventId: Id.max(1024),
  // Left out: the round counted from the role's interviews with this candidate.
  round: z.number().int().min(1).max(20).optional(),
  outcome: RecruitingInterviewOutcomeSchema,
  feedback: z.string().trim().max(4000).optional(),
  nextStep: z.string().trim().max(1000).optional(),
};
/** One write for the Interview page and the role agent (recruiting_feedback target interview). */
export const RecordRecruitingInterviewOutcomeInput = z.strictObject({
  roleId: Id,
  ...RecruitingInterviewOutcomeFields,
});
export type RecordRecruitingInterviewOutcomeInput = z.infer<
  typeof RecordRecruitingInterviewOutcomeInput
>;
/** The recruiter's outcome of one of the role's interviews, given as feedback by the role agent. */
export const RecruitingInterviewFeedbackSchema = z.strictObject({
  target: z.literal("interview"),
  operation: z.literal("record"),
  ...RecruitingInterviewOutcomeFields,
});
/** recruiting_feedback's input: feedback on people, rounds and the role, or on an interview. */
export const RecruitingFeedbackToolInputSchema = z.discriminatedUnion("target", [
  ...RecruitingFeedbackInputSchema.options,
  RecruitingInterviewFeedbackSchema,
]);
export const RecruitingInterviewOutcomeRecordSchema = z.strictObject({
  roleId: Id,
  eventId: Id,
  candidateKey: Id.nullable(),
  round: z.number().int().min(1),
  outcome: RecruitingInterviewOutcomeSchema,
  feedback: z.string().nullable(),
  nextStep: z.string().nullable(),
  recordedBy: z.enum(["recruiter", "agent"]),
  recordedAt: IsoDate,
});
export type RecruitingInterviewOutcomeRecord = z.infer<
  typeof RecruitingInterviewOutcomeRecordSchema
>;
export const ListRecruitingInterviewOutcomesInput = z.strictObject({
  roleIds: z.array(Id).min(1).max(200),
});
export const ListRecruitingInterviewOutcomesOutput = z.strictObject({
  items: z.array(RecruitingInterviewOutcomeRecordSchema),
});

/** This wrapper selects an existing plan; only native action approval grants dispatch. */
export const RecruitingSchedulingToolInputSchema = z.discriminatedUnion("operation", [
  // Without planId: this conversation's plans and the free times its calendar reads returned.
  z.strictObject({ operation: z.literal("read"), planId: Id.optional() }),
  RecruitingSchedulingPrepareInputSchema.extend({
    operation: z.literal("prepare"),
    interviewerIsOrganizer:
      RecruitingSchedulingPrepareInputSchema.shape.interviewerIsOrganizer.unwrap(),
  }),
  z.strictObject({
    operation: z.literal("book"),
    planId: Id,
    // Omitted: the server books the reviewed plan's own slot and candidate.
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    operation: z.literal("confirm"),
    planId: Id,
    open_questions: z
      .array(z.string().trim().min(1).max(500))
      .max(20)
      .optional()
      .describe(
        "Any questions in the candidate’s mail that the recruiter has not answered. List their exact words for the approval card.",
      ),
    subject: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !/[\r\n\0]/.test(value)),
    body: z
      .strictObject({ text: z.string().optional(), html: z.string().optional() })
      .refine((value) => Boolean(value.text?.trim() || value.html?.trim())),
  }),
]);
export type RecruitingSchedulingToolInput = z.infer<typeof RecruitingSchedulingToolInputSchema>;

/** Immutable internal binding shown on a native approval card, never a provider outcome. */
export const RecruitingSchedulingApprovalEvidenceSchema = z
  .strictObject({
    kind: z.literal("recruiting_scheduling"),
    version: z.literal(1),
    planId: Id,
    operation: z.enum(["book", "confirm"]),
    requestHash: z.string().regex(/^[a-f0-9]{64}$/),
    planHash: z.string().regex(/^[a-f0-9]{64}$/),
    bookingEffectId: Id.nullable(),
  })
  .refine((value) =>
    value.operation === "book" ? value.bookingEffectId === null : value.bookingEffectId !== null,
  );
