import * as z from "zod";
import { IsoDate } from "./ids.js";
import {
  CreateRecruitingReminderInput,
  DeleteRecruitingReminderInput,
  ListRecruitingRemindersInput,
  ReminderCandidateKey,
  RecruitingTodayInput,
  UpdateRecruitingReminderInput,
} from "./recruiting.js";
import { RecruitingId } from "./recruiting-identifiers.js";
import {
  ClearRecruitingFailedSendInput,
  MarkRecruitingThreadHandledInput,
} from "./recruiting-today.js";

const Text = z.string().trim().min(1);

// The recruiter's own star on a person and contacts they had outside product mail; owner-scoped
// like reminders, shared by RPC and the agent tool. "role" = this role only; "account" = keep warm
// across roles, chosen explicitly.
export const RecruitingFocusScopeSchema = z.enum(["role", "account"]);
export const RecruitingCandidateFocusSchema = z.strictObject({
  id: RecruitingId,
  scope: RecruitingFocusScopeSchema,
  roleId: RecruitingId.nullable(),
  candidateKey: z.string(),
  reason: z.string().nullable(),
  /** The earliest open reminder for this person (in this role, or any role for keep warm). */
  nextStep: z
    .strictObject({ reminderId: RecruitingId, title: z.string(), dueAt: IsoDate })
    .nullable(),
  createdBy: z.enum(["user", "agent"]),
  createdAt: IsoDate,
});
export type RecruitingCandidateFocus = z.infer<typeof RecruitingCandidateFocusSchema>;
export const SetRecruitingCandidateFocusInput = z
  .strictObject({
    candidateKey: ReminderCandidateKey,
    scope: RecruitingFocusScopeSchema,
    /** Required for scope "role". */
    roleId: RecruitingId.optional(),
    starred: z.boolean(),
    reason: z.string().trim().max(1000).nullable().optional(),
  })
  .refine((input) => input.scope === "account" || !!input.roleId, {
    message: 'scope "role" needs roleId',
    path: ["roleId"],
  });
export type SetRecruitingCandidateFocusInput = z.infer<typeof SetRecruitingCandidateFocusInput>;
export const ListRecruitingCandidateFocusInput = z.strictObject({
  /** A role's stars plus the keep-warm stars of its people; omitted = every star of the account. */
  roleId: RecruitingId.optional(),
  candidateKeys: z.array(ReminderCandidateKey).max(500).optional(),
  /** Only stars with no open reminder. */
  withoutNextStep: z.boolean().optional(),
});
export type ListRecruitingCandidateFocusInput = z.infer<typeof ListRecruitingCandidateFocusInput>;
export const ListRecruitingCandidateFocusOutput = z.strictObject({
  items: z.array(RecruitingCandidateFocusSchema),
});
export const RecruitingContactChannelSchema = z.enum([
  "phone",
  "linkedin",
  "meeting",
  "video",
  "message",
  "other",
]);
export const RecruitingContactTouchSchema = z.strictObject({
  id: RecruitingId,
  roleId: RecruitingId.nullable(),
  candidateKey: z.string(),
  channel: RecruitingContactChannelSchema,
  happenedAt: IsoDate,
  outcome: z.string(),
  nextStep: z.string().nullable(),
  closedReminderIds: z.array(z.string()),
  createdBy: z.enum(["user", "agent"]),
  createdAt: IsoDate,
});
export type RecruitingContactTouch = z.infer<typeof RecruitingContactTouchSchema>;
export const LogRecruitingContactTouchInput = z.strictObject({
  candidateKey: ReminderCandidateKey,
  roleId: RecruitingId.optional(),
  channel: RecruitingContactChannelSchema,
  /** Defaults to now. */
  happenedAt: IsoDate.optional(),
  outcome: Text.max(2000),
  nextStep: z.string().trim().max(1000).optional(),
  /** Open reminders this contact settled, as the recruiter said; each is marked done. */
  closesReminderIds: z.array(RecruitingId).max(10).optional(),
});
export type LogRecruitingContactTouchInput = z.infer<typeof LogRecruitingContactTouchInput>;
export const ListRecruitingContactTouchesInput = z.strictObject({
  candidateKeys: z.array(ReminderCandidateKey).min(1).max(10),
  roleId: RecruitingId.optional(),
});
export type ListRecruitingContactTouchesInput = z.infer<typeof ListRecruitingContactTouchesInput>;
export const ListRecruitingContactTouchesOutput = z.strictObject({
  items: z.array(RecruitingContactTouchSchema),
});
/** When this person was last contacted in this account, here and in the owner's other roles. */
export const RecruitingContactSummaryInput = z.strictObject({
  candidateKey: ReminderCandidateKey,
  roleId: RecruitingId,
});
export const RecruitingContactSummarySchema = z.strictObject({
  lastEmailedHere: IsoDate.nullable(),
  otherRoles: z.array(
    z.strictObject({
      roleId: RecruitingId,
      title: z.string(),
      lastContacted: IsoDate.nullable(),
      lastReplied: IsoDate.nullable(),
    }),
  ),
  lastLogged: RecruitingContactTouchSchema.nullable(),
  loggedCount: z.number().int().nonnegative(),
});
export type RecruitingContactSummary = z.infer<typeof RecruitingContactSummarySchema>;

export const RecruitingRemindersToolInputSchema = z.discriminatedUnion("operation", [
  ListRecruitingRemindersInput.extend({ operation: z.literal("list") }),
  CreateRecruitingReminderInput.extend({ operation: z.literal("create") }),
  UpdateRecruitingReminderInput.extend({ operation: z.literal("update") }),
  DeleteRecruitingReminderInput.extend({ operation: z.literal("delete") }),
  z.strictObject({
    operation: z.literal("star"),
    candidateKey: ReminderCandidateKey,
    scope: RecruitingFocusScopeSchema,
    roleId: RecruitingId.optional(),
    starred: z.boolean(),
    reason: z.string().trim().max(1000).optional(),
  }),
  ListRecruitingCandidateFocusInput.omit({ candidateKeys: true, withoutNextStep: true }).extend({
    operation: z.literal("starred"),
  }),
  // happenedAt is checked as IsoDate by the handler; the tool schema skips the long date pattern.
  LogRecruitingContactTouchInput.extend({
    operation: z.literal("log_contact"),
    happenedAt: z.string().max(40).optional(),
  }),
  ListRecruitingContactTouchesInput.omit({ roleId: true }).extend({
    operation: z.literal("contact_log"),
  }),
  RecruitingTodayInput.extend({ operation: z.literal("today") }),
  // Today's own actions, the same writes as Home's Mark handled and dismiss.
  MarkRecruitingThreadHandledInput.extend({ operation: z.literal("mark_handled") }),
  ClearRecruitingFailedSendInput.extend({ operation: z.literal("clear_failed_send") }),
]);

export type RecruitingRemindersToolInput = z.infer<typeof RecruitingRemindersToolInputSchema>;

/**
 * A client hand-off of selected people: the role's own saved facts per person, for the recruiter
 * to edit before export. "Why recommended" starts from the search's own reason; "To confirm" lists
 * the current hard requirements with no sourced confirmation. Nothing internal (notes, contact
 * details, grades' sources) is included.
 */
/** The people of the file: these candidateKeys, or everyone counted toward the role's current request. */
export const RecruitingClientHandoffInput = z.union([
  z.strictObject({ roleId: RecruitingId, candidateKeys: z.array(RecruitingId).min(1).max(50) }),
  z.strictObject({ roleId: RecruitingId, counted: z.literal(true) }),
]);
export type RecruitingClientHandoffInput = z.infer<typeof RecruitingClientHandoffInput>;
export const RecruitingClientHandoffRowSchema = z.strictObject({
  candidateKey: RecruitingId,
  name: z.string().nullable(),
  title: z.string().nullable(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  /** The search's grade for this role, in its own words (Strong, Promising, …). */
  grade: z.string().nullable(),
  whyRecommended: z.string().nullable(),
  confirmed: z.array(z.string()),
  toConfirm: z.array(z.string()),
  /** Current hard requirements the saved evidence contradicts. */
  notMet: z.array(z.string()),
  /** False when no current hard requirement was checked for this person: unknown, not clear. */
  requirementsChecked: z.boolean(),
  /** When the evidence behind this row was saved. */
  evidenceDate: IsoDate.nullable(),
});
export type RecruitingClientHandoffRow = z.infer<typeof RecruitingClientHandoffRowSchema>;
export const RecruitingClientHandoffOutput = z.strictObject({
  roleTitle: z.string(),
  items: z.array(RecruitingClientHandoffRowSchema),
  /** Keys asked for that are not people of this role. */
  missing: z.array(z.string()),
});
export type RecruitingClientHandoffOutput = z.infer<typeof RecruitingClientHandoffOutput>;
