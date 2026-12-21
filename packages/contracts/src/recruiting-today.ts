import * as z from "zod";
import { RecruitingReminderSchema } from "./recruiting.js";

const At = z.iso.datetime();
const ReminderItem = z.strictObject({
  kind: z.literal("reminder"),
  reminder: RecruitingReminderSchema,
  roleTitle: z.string().nullable(),
});

/**
 * One list of what the recruiter has to act on, read the same way by Home and Kruit; its count is
 * the length of `now`. A source that could not be read is named in `unavailable`, never counted
 * as zero.
 */
export const RecruitingTodayOutputSchema = z.strictObject({
  /** The bounded reply queue has more waiting threads in this scope. */
  hasMoreReplies: z.boolean(),
  now: z.array(
    z.discriminatedUnion("kind", [
      ReminderItem,
      /** A person wrote last in a role's email thread and the recruiter has not said it is handled. */
      z.strictObject({
        kind: z.literal("reply"),
        roleId: z.string(),
        roleTitle: z.string(),
        threadKey: z.string(),
        providerMessageId: z.string().nullable(),
        from: z.string().nullable(),
        subject: z.string().nullable(),
        at: At,
      }),
      /**
       * An outside action the recruiter approved (an email, an invitation) whose provider answer
       * was a failure, with no later success of the same kind in that conversation and not
       * cleared by the recruiter. The card says why.
       */
      z.strictObject({
        kind: z.literal("failed_send"),
        effectId: z.string(),
        messageId: z.string(),
        groupId: z.string(),
        groupName: z.string(),
        roleId: z.string().nullable(),
        title: z.string().nullable(),
        at: At,
      }),
      /** A card waiting in a conversation: a send to approve or a question to answer. One per card. */
      z.strictObject({
        kind: z.literal("card"),
        card: z.enum(["approval", "question"]),
        messageId: z.string(),
        groupId: z.string(),
        groupName: z.string(),
        roleId: z.string().nullable(),
        title: z.string().nullable(),
        at: At,
      }),
    ]),
  ),
  /** Open reminders not due yet, soonest first; those waiting on a reply carry `noReply`. */
  later: z.array(ReminderItem),
  /** The recruiter's starred people with no open reminder: who has no next step yet. */
  starredWithoutNextStep: z.array(
    z.strictObject({
      candidateKey: z.string(),
      /** null = kept warm across roles. */
      roleId: z.string().nullable(),
      roleTitle: z.string().nullable(),
      /** The role conversation that opens the person (their starred role, or one they are in). */
      groupId: z.string().nullable(),
      name: z.string().nullable(),
      reason: z.string().nullable(),
      starredAt: At,
    }),
  ),
  unavailable: z.array(z.enum(["reminders", "mail", "cards", "sends", "starred"])),
  checkedAt: At,
});
export type RecruitingTodayOutput = z.infer<typeof RecruitingTodayOutputSchema>;
export type RecruitingTodayItem = RecruitingTodayOutput["now"][number];

export const MarkRecruitingThreadHandledInput = z.strictObject({
  threadKey: z.string().min(1).max(8192),
  /** The latest incoming message the recruiter saw; a newer one raises the thread again. */
  throughIncomingAt: At,
});
export type MarkRecruitingThreadHandledInput = z.infer<typeof MarkRecruitingThreadHandledInput>;

export const ClearRecruitingFailedSendInput = z.strictObject({ effectId: z.string().min(1).max(200) });
export type ClearRecruitingFailedSendInput = z.infer<typeof ClearRecruitingFailedSendInput>;
