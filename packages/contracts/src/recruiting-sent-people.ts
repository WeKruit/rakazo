import { z } from "zod";

/** One person a role emails or is about to, as the mail service last reported them. */
export const SentPersonSchema = z.strictObject({
  email: z.string(),
  /** The person's name as Contacts knows it. */
  name: z.string().nullable(),
  roleId: z.string().nullable(),
  roleTitle: z.string().nullable(),
  /** The role is archived: its chat is closed until the role is restored. */
  roleArchived: z.boolean(),
  status: z.enum(["waiting", "sent", "replied", "paused", "stopped", "bounced", "unsubscribed"]),
  lastSentAt: z.string().nullable(),
  lastReplyAt: z.string().nullable(),
  nextAt: z.string().nullable(),
  /** The mail service marks this person interested or further along. */
  interested: z.boolean(),
  /** When the mail service last reported this person. */
  observedAt: z.string(),
});
export type SentPerson = z.infer<typeof SentPersonSchema>;

export const ListSentPeopleInput = z.strictObject({
  roleId: z.string().min(1).optional(),
  /** Only people waiting for their email to go out. */
  status: z.literal("waiting").optional(),
  /** Only people the mail service marks interested or further along. */
  interested: z.boolean().optional(),
  offset: z.number().int().min(0).max(100_000).default(0),
  limit: z.number().int().min(1).max(100).default(50),
});
export const ListSentPeopleOutput = z.strictObject({
  items: z.array(SentPersonSchema),
  nextOffset: z.number().int().nullable(),
  /** Over every person the read matches, not only this page. */
  counts: z.strictObject({
    emailed: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    replied: z.number().int().nonnegative(),
    interested: z.number().int().nonnegative(),
  }),
});
