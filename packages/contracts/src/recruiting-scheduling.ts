import * as z from "zod";
import { Id, IsoDate } from "./ids.js";
import { RecruitingCorrespondenceReferenceSchema } from "./recruiting.js";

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
const Participant = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.email(),
  timeZone: SchedulingTimeZoneSchema,
});
/** The connected calendar a plan books on. A plan saved before Google Calendar is Cal.com's. */
export const SchedulingCalendarProviderSchema = z.enum(["cal_com", "google_calendar"]);
export const RecruitingSchedulingSlotSchema = z
  .strictObject({
    provider: SchedulingCalendarProviderSchema.optional(),
    sourceId: Id,
    sourceRevision: z.number().int().positive(),
    // Cal.com books an event type; Google Calendar books the slot itself.
    eventTypeId: z.number().int().positive().optional(),
    availabilityEffectId: Id,
    start: z.iso.datetime(),
    end: z.iso.datetime(),
    lengthInMinutes: z.number().int().positive(),
  })
  .refine(
    (value) => Date.parse(value.end) - Date.parse(value.start) === value.lengthInMinutes * 60_000,
    "The selected interval must match its explicit duration",
  )
  .refine(
    (value) => (value.provider === "google_calendar") === (value.eventTypeId === undefined),
    "A Cal.com slot names its event type; a Google Calendar slot has none",
  );
export const RecruitingSchedulingPlanInputSchema = z.strictObject({
  threadId: Id,
  roleId: Id,
  expectedRoleRevision: z.number().int().positive(),
  // Null for a person the recruiter named by address who never wrote: the calendar's own
  // invitation is the notice, so there is no email thread to confirm in.
  originalEmail: RecruitingCorrespondenceReferenceSchema.nullable(),
  // A person the recruiter typed by address has no saved candidate: their campaign lead is the record.
  candidate: Participant.extend({ candidateKey: Id.optional() }),
  interviewer: Participant,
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
  id: Id,
  createdAt: IsoDate,
  roleTitle: z.string().min(1),
  mailSourceId: Id.nullable(),
  mailSourceRevision: z.number().int().positive().nullable(),
  mailRead: z.strictObject({ effectId: Id, linkedRunId: Id, messageId: Id.nullable() }).nullable(),
  // Cancelled: the booking was made and a later confirmed cancellation of it completed.
  bookingStatus: z.enum(["pending", "completed", "failed", "uncertain", "cancelled"]).nullable(),
  confirmationStatus: z.enum(["pending", "completed", "failed", "uncertain"]).nullable(),
  bookingEffectId: Id.nullable(),
  confirmationEffectId: Id.nullable(),
});
export type RecruitingSchedulingPlan = z.infer<typeof RecruitingSchedulingPlanSchema>;
/**
 * The agent drafts a plan from a time from an availability read in the same conversation and,
 * when the candidate wrote, the email it read; the server takes the exact references from those
 * saved reads. A person the recruiter named only by address is booked by that address.
 */
export const RecruitingSchedulingPrepareInputSchema = z.strictObject({
  emailId: Id.max(1600)
    .optional()
    .describe(
      "Provider id of the candidate's email you read with get_email; leave it out when the candidate never wrote.",
    ),
  candidate: z.strictObject({
    email: z
      .email()
      .optional()
      .describe("The candidate's address as the recruiter gave it, when there is no email to read."),
    candidateKey: Id.optional().describe(
      "The candidate's saved candidateKey in this role; leave it out for a person the recruiter gave by email.",
    ),
    name: Participant.shape.name,
    timeZone: SchedulingTimeZoneSchema,
  }),
  interviewer: Participant,
  start: z.iso
    .datetime({ offset: true })
    .describe(
      "Start of a slot your calendar read returned (get_availability or suggest_time), inside the times the candidate offered.",
    ),
  lengthInMinutes: z.number().int().positive(),
  eventTypeId: z.number().int().positive().optional(),
  guests: z
    .array(z.email())
    .max(20)
    .optional()
    .describe("Everyone else the recruiter wants invited, by the address they gave."),
});
export type RecruitingSchedulingPrepareInput = z.infer<
  typeof RecruitingSchedulingPrepareInputSchema
>;
/** This wrapper selects an existing plan; only native action approval grants dispatch. */
export const RecruitingSchedulingToolInputSchema = z.discriminatedUnion("operation", [
  // Without planId: this conversation's plans and the free times its calendar reads returned.
  z.strictObject({ operation: z.literal("read"), planId: Id.optional() }),
  RecruitingSchedulingPrepareInputSchema.extend({ operation: z.literal("prepare") }),
  z.strictObject({
    operation: z.literal("book"),
    planId: Id,
    // Omitted: the server books the reviewed plan's own slot and candidate.
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    operation: z.literal("confirm"),
    planId: Id,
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
