import { z } from "zod";
import { RecruitingBriefDraftSchema, RecruitingCampaignDetailsSchema } from "./recruiting.js";

export const RecruitingSequenceStepSchema = z.strictObject({
  /** Same rule as the agent's emails: a blank follow-up subject replies in the first email's thread. */
  subject: z.string().max(500),
  body: z.string().min(1).max(20_000),
  delay_days: z.number().int().min(0).max(366),
});
export const RecruitingSequenceDraftSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  /** The role's own page edits only the emails; it leaves the mailbox and hours as saved. */
  eaccount: z.email().max(254).optional(),
  steps: z.array(RecruitingSequenceStepSchema).min(1).max(10),
  timezone: z.string().min(1).max(64).optional(),
  send_hours: z.enum(["weekdays_9_to_5", "any_time"]).optional(),
});
const Scope = z.strictObject({ roleId: z.string().min(1), serverId: z.string().min(1) });
export const RecruitingSequenceInputSchema = z.discriminatedUnion("operation", [
  /** Without a server, the role's own mail server: the page reads it beside the campaign, not after. */
  Scope.extend({ operation: z.literal("read"), serverId: z.string().min(1).optional() }),
  Scope.extend({
    operation: z.literal("create"),
    clientNonce: z.string().min(1).max(200),
    draft: RecruitingSequenceDraftSchema,
  }),
  Scope.extend({
    operation: z.literal("save"),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    campaignId: z.uuid(),
    draft: RecruitingSequenceDraftSchema,
    /** The recruiter confirmed on the page that the change goes to everyone not reached yet. */
    confirmChange: z.literal(true).optional(),
  }),
  Scope.extend({ operation: z.literal("pause"), campaignId: z.uuid() }),
  Scope.extend({ operation: z.literal("preview_send_now"), campaignId: z.uuid() }),
  /** Sends people already confirmed and waiting in a sending campaign now; the page's dialog press is the confirmation. */
  Scope.extend({
    operation: z.literal("send_now"),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    campaignId: z.uuid(),
    clientNonce: z.string().min(1).max(200),
    recipients: z.array(z.email().max(254)).min(1).max(1000),
  }),
  Scope.extend({
    operation: z.literal("response"),
    campaignId: z.uuid(),
    email: z.email(),
    response: z.enum(["none", "interested", "not_interested"]),
  }),
]);
export type RecruitingSequenceInput = z.infer<typeof RecruitingSequenceInputSchema>;
export type RecruitingSequenceDraft = z.infer<typeof RecruitingSequenceDraftSchema>;
export const RecruitingSequenceOutputSchema = z.strictObject({
  sendNowPreview: z
    .strictObject({
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      emails: z
        .array(
          z.strictObject({
            email: z.email(),
            name: z.string().nullable(),
            subject: z.string(),
            body: z.string(),
          }),
        )
        .min(1)
        .max(1000),
    })
    .optional(),
  sourceRevision: z.number().int().nonnegative().optional(),
  observedAt: z.iso.datetime().optional(),
  roleId: z.string(),
  response: z
    .strictObject({
      email: z.email(),
      interest: z.number().int().nullable(),
      state: z.enum(["saved", "pending"]),
    })
    .optional(),
  roleTitle: z.string(),
  roleBrief: RecruitingBriefDraftSchema.nullable().optional(),
  mailboxes: z.array(z.string()),
  campaigns: z.array(z.strictObject({ id: z.uuid(), name: z.string() })).optional(),
  /** The role's email saved before any sending mailbox existed; it becomes the campaign's. */
  savedEmail: z.array(RecruitingSequenceStepSchema).optional(),
  /** The person the role's page fills its emails in for, so they read as that person gets them. */
  example: z
    .strictObject({
      first_name: z.string().optional(),
      last_name: z.string().optional(),
      company_name: z.string().optional(),
    })
    .optional(),
  /** An unsent email this writer cannot edit in place, and that saving the whole email replaces it. */
  state: z.string().max(500).optional(),
  campaign: z
    .strictObject({
      id: z.uuid(),
      name: z.string(),
      status: z.number().int().nullable(),
      editable: z.boolean(),
      recipientEmails: z.array(z.strictObject({ email: z.email(), subject: z.string(), body: z.string() })).optional(),
      revision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      observedDetails: RecruitingCampaignDetailsSchema.optional(),
      stopOnReply: z.boolean().nullable().optional(),
      eaccount: z.string().nullable(),
      steps: z.array(RecruitingSequenceStepSchema),
      timezone: z.string().nullable(),
      send_hours: z.enum(["weekdays_9_to_5", "any_time"]).nullable(),
    })
    .nullable(),
});
export type RecruitingSequenceOutput = z.infer<typeof RecruitingSequenceOutputSchema>;

/** The candidate page's "don't contact again" control for one person of the conversation's role. */
export const CandidateContactInputSchema = z.strictObject({
  roleId: z.string().min(1),
  candidateKey: z.string().min(1).max(500),
  action: z.enum(["read", "stop", "allow_again"]),
});
export type CandidateContactInput = z.infer<typeof CandidateContactInputSchema>;
export const CandidateContactOutputSchema = z.strictObject({
  candidateKey: z.string(),
  /** The addresses the role's records hold for this person. */
  addresses: z.array(z.string()),
  /** The subset stopped for this recruiter across roles. */
  stoppedAddresses: z.array(z.string()),
  /** Additional addresses held or passed for this role only. */
  roleStoppedAddresses: z.array(z.string()).optional(),
  /** Whether every one of them is stopped for good. */
  stopped: z.boolean(),
});
export type CandidateContactOutput = z.infer<typeof CandidateContactOutputSchema>;

/**
 * The candidate page's Find email, for one person or the people ticked in the role's table: the
 * same lookup the agent's find_emails runs, on this conversation's contact-lookup connection.
 */
export const CandidateEmailLookupInputSchema = z.strictObject({
  roleId: z.string().min(1),
  candidateKeys: z.array(z.string().min(1).max(500)).min(1).max(50),
  /** One press: the same press arriving again returns its stored answer, never a second lookup. */
  clientNonce: z.string().min(8).max(100),
});
export type CandidateEmailLookupInput = z.infer<typeof CandidateEmailLookupInputSchema>;
export const CandidateEmailLookupOutputSchema = z.strictObject({
  people: z.array(
    z.strictObject({
      candidateKey: z.string(),
      emails: z.array(
        z.strictObject({
          address: z.string(),
          type: z.enum(["work", "personal"]).nullable(),
          status: z.string().nullable(),
          origin: z.enum(["profile", "saved"]).optional(),
        }),
      ),
      /**
       * found; none_found; still_looking (asking again reads the same lookup, unpaid); no_profile;
       * over_monthly_limit (the account's lookups for this month are used up; not looked up, unpaid).
       */
      outcome: z.enum(["found", "not_looked_up", "none_found", "still_looking", "no_profile", "over_monthly_limit"]),
    }),
  ),
  /** People sent to at least one paid source by this press. */
  paidLookups: z.number().int().nonnegative(),
});
export type CandidateEmailLookupOutput = z.infer<typeof CandidateEmailLookupOutputSchema>;
