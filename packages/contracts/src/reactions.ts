import * as z from "zod";

export const MESSAGE_REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮"] as const;
export const MessageReactionSchema = z.enum(MESSAGE_REACTIONS);
export type MessageReaction = z.infer<typeof MessageReactionSchema>;

/** Reactions that rate a reply, so they are also collected as product feedback. */
export const RATING_REACTIONS = { "👍": "up", "👎": "down" } as const satisfies Partial<
  Record<MessageReaction, "up" | "down">
>;
export type FeedbackRating = (typeof RATING_REACTIONS)[keyof typeof RATING_REACTIONS];

/** What a person can say went wrong with a reply they rated down. */
export const FEEDBACK_REASONS = [
  "wrong_facts",
  "ignored_request",
  "weak_candidates",
  "stopped_early",
  "unclear",
  "other",
] as const;
export const FeedbackReasonSchema = z.enum(FEEDBACK_REASONS);
export type FeedbackReason = z.infer<typeof FeedbackReasonSchema>;

/** The reasons and own words a person adds to a rating; both optional. */
export const MessageFeedbackDetailSchema = z.object({
  reasons: z.array(FeedbackReasonSchema).max(FEEDBACK_REASONS.length).default([]),
  note: z.string().trim().max(2000).optional(),
});
export type MessageFeedbackDetail = z.infer<typeof MessageFeedbackDetailSchema>;

const FeedbackRatingSchema = z.enum(["up", "down"]);

/** One rated reply, as the deployment operators read it across accounts. */
export const MessageFeedbackEntrySchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  rating: FeedbackRatingSchema,
  reasons: z.array(FeedbackReasonSchema),
  note: z.string().nullable(),
  accountEmail: z.string().nullable(),
  conversation: z.string().nullable(),
  /** The start of the rated reply, so the entry can be read without opening the account. */
  reply: z.string(),
});
export type MessageFeedbackEntry = z.infer<typeof MessageFeedbackEntrySchema>;

export const MessageFeedbackReportSchema = z.object({
  windowDays: z.number().int(),
  up: z.number().int(),
  down: z.number().int(),
  reasons: z.array(z.object({ reason: FeedbackReasonSchema, count: z.number().int() })),
  entries: z.array(MessageFeedbackEntrySchema),
  /** Opaque token for the next older page; absent on the last page. */
  nextPageToken: z.string().optional(),
});
export type MessageFeedbackReport = z.infer<typeof MessageFeedbackReportSchema>;
