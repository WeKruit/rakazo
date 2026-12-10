import * as z from "zod";
import { RoutineSchema } from "./domain.js";
import { Id, IsoDate } from "./ids.js";
import {
  ListRecruitingCandidatesOutput,
  ListRecruitingFeedbackOutput,
  ListRecruitingRemindersOutput,
  RecruitingCorrespondenceSchema,
  RecruitingRoleCampaignSchema,
  RecruitingRoleCandidatesOutputSchema,
  RecruitingRoleRevisionSchema,
  RecruitingRoleSchema,
} from "./recruiting.js";
import { RecruitingRequestProgressSchema } from "./recruiting-request-progress.js";
import {
  RecruitingSchedulingPlanSchema,
  RecruitingSchedulingSlotSchema,
} from "./recruiting-scheduling.js";

export const RecruitingSequenceObservationKeySchema = z.strictObject({
  roleId: Id,
  serverId: Id,
  campaignId: Id,
  sourceRevision: z.number().int().nonnegative(),
  observedAt: IsoDate,
});
export const RecruitingAccountViewInputSchema = z.strictObject({
  view: z.enum([
    "roles",
    "brief",
    "feedback",
    "shortlist",
    "contacts",
    "sequence",
    "inbox",
    "interview",
    "tasks",
    "routines",
  ]),
  roleDirectoryOnly: z.literal(true).optional(),
  sequenceSummary: z.boolean().optional(),
  sequenceObservations: z.array(RecruitingSequenceObservationKeySchema).max(50).optional(),
  sequenceQuery: z.string().trim().max(200).optional(),
  sequenceStatus: z.number().int().min(0).max(3).optional(),
  sequenceSort: z
    .enum([
      "name",
      "role",
      "total",
      "active",
      "opened",
      "replied",
      "interested",
      "bounced",
      "created",
    ])
    .optional(),
  sequenceContactQuery: z.string().trim().min(1).max(200).optional(),
  campaignId: Id.optional(),
  campaignServerId: Id.optional(),
  campaignLeadCursor: z.string().min(1).max(1600).optional(),
  roleId: Id.optional(),
  /** Roles view: exactly these roles, e.g. the rows of a filtered page of the roles table. */
  roleIds: z.array(Id).min(1).max(50).optional(),
  groupId: Id.optional(),
  itemCursor: z.string().min(1).max(10000).optional(),
  cursor: Id.optional(),
  /** Roles to skip, to open a numbered page of roles. Not combined with `cursor`. */
  offset: z.number().int().min(0).max(10_000).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  since: IsoDate.optional(),
  /** Leave out roles whose brief has not been written yet (placeholder "New role"). */
  briefedOnly: z.boolean().optional(),
});
export const RecruitingAccountRoleSchema = z.strictObject({
  id: Id,
  title: z.string(),
  threadId: Id,
  groupId: Id.nullable(),
  botId: Id.optional(),
});
export const RecruitingAccountViewOutputSchema = z.strictObject({
  sequencePendingObservations: z.array(RecruitingSequenceObservationKeySchema).max(50).optional(),
  sequenceSummary: z
    .strictObject({
      contacted: z.number().int().nonnegative().nullable(),
      active: z.number().int().nonnegative().nullable(),
      opened: z.number().int().nonnegative().nullable(),
      clicked: z.number().int().nonnegative().nullable(),
      replied: z.number().int().nonnegative().nullable(),
      interested: z.number().int().nonnegative().nullable(),
      sent: z.number().int().nonnegative().nullable(),
      partial: z.boolean(),
    })
    .optional(),
  routines: z.array(RoutineSchema).optional(),
  unassignedReminders: ListRecruitingRemindersOutput.optional(),
  roles: z.array(RecruitingAccountRoleSchema),
  items: z.array(
    z.strictObject({
      roleId: Id,
      sequenceContactPartial: z.boolean().optional(),
      workspace: z
        .strictObject({
          role: RecruitingRoleSchema,
          revision: RecruitingRoleRevisionSchema,
          crmTarget: ListRecruitingCandidatesOutput.shape.crmTarget,
        })
        .optional(),
      candidates: RecruitingRoleCandidatesOutputSchema.optional(),
      campaign: RecruitingRoleCampaignSchema.optional(),
      campaigns: z.array(RecruitingRoleCampaignSchema).optional(),
      correspondence: RecruitingCorrespondenceSchema.optional(),
      scheduling: z
        .strictObject({
          plans: z.array(RecruitingSchedulingPlanSchema),
          slots: z.array(RecruitingSchedulingSlotSchema.safeExtend({ observedAt: IsoDate })),
          partial: z.boolean(),
        })
        .optional(),
      reminders: ListRecruitingRemindersOutput.optional(),
      feedback: ListRecruitingFeedbackOutput.optional(),
      /** Roles view: current Results, search progress, and outstanding recruiter decisions. */
      status: z
        .strictObject({
          progress: RecruitingRequestProgressSchema.optional(),
          savedPeople: z.number().int().min(0).nullable(),
          grades: z.record(z.string(), z.number().int().nonnegative()),
          shortlisted: z.number().int().min(0),
          lastActivityAt: IsoDate.nullable(),
          /** What the recruiter owes this role's team, with the open card's exact text. */
          waitingOnYou: z
            .strictObject({ kind: z.enum(["approval", "question"]), text: z.string() })
            .nullable(),
        })
        .optional(),
    }),
  ),
  nextCursor: Id.nullable(),
  /** Roles matching an offset-paged list read, for numbered pages. */
  total: z.number().int().nonnegative().optional(),
});
export type RecruitingAccountViewInput = z.infer<typeof RecruitingAccountViewInputSchema>;
export type RecruitingAccountViewOutput = z.infer<typeof RecruitingAccountViewOutputSchema>;
