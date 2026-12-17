import * as z from "zod";

export const MIN_SEARCH_RUN_USD = 0.012;
const budgetTerms = {
  requestId: z.string().min(1),
  currency: z.literal("USD"),
  previousTotalUsd: z.number().finite().nonnegative().nullable(),
  totalUsd: z.number().finite().nonnegative(),
};
export const RecruitingSearchBudgetProposalSchema = z.strictObject({
  ...budgetTerms,
  roleId: z
    .string()
    .min(1)
    .optional()
    .describe("In Kruit main chat, the role owning this request."),
  question: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      "Write the ordinary question in the recruiter's language. Insert {{totalCredits}} once for the cumulative amount. Follow it with the localized word for product credits. The product converts the proposed cumulative amount to credits; keep internal currency and cost figures private.",
    ),
});
export const RecruitingSearchBudgetInputSchema = z.strictObject({
  ...budgetTerms,
  authorizationQuote: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("Exact words of the current recruiter. Interpret their full message."),
  amountExpression: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .optional()
    .describe(
      "Exact original amount phrase in the recruiter's words, including words or localized numerals. For a proposal acceptance use amountSourceMessageId instead.",
    ),
  currencyExpression: z
    .string()
    .min(1)
    .max(50)
    .optional()
    .describe("Original currency phrase when the entire human reply is an amount in words."),
  amountUsd: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe("USD value of the amountExpression, before computing any cumulative total."),
  change: z
    .enum(["total", "additional"])
    .optional()
    .describe("Meaning of the human's amount in context. An addition applies once."),
  amountSourceMessageId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "For acceptance of a previous specific proposal, the original bot message that presented it.",
    ),
});
export const RecruitingRequestBudgetSchema = z.object({
  approvedTotalUsd: z.number().nullable(),
  settledUsd: z.number(),
  reservedUsd: z.number(),
  firstStartedAt: z.string().nullable(),
});
export type RecruitingRequestBudget = z.infer<typeof RecruitingRequestBudgetSchema>;
/** Public spend state for recruiting updates; accounting amounts remain on the financial receipt. */
export function recruitingSearchBudgetStatus(budget: RecruitingRequestBudget | undefined) {
  if (!budget) return "unconfirmed";
  if (budget.approvedTotalUsd == null) return "no_request_ceiling";
  if (budget.settledUsd + 1e-8 >= budget.approvedTotalUsd) return "ceiling_spent";
  return budget.reservedUsd > 0 ? "funds_reserved" : "below_ceiling";
}

export const RecruitingSearchReadIssueSchema = z.object({
  reason: z.enum(["access", "unknown_run", "rate_limited", "temporary", "unrecognized"]),
  lastStatus: z.string(),
  lastConfirmedAt: z.string().datetime(),
  retryAt: z.string().datetime(),
  /** What the service actually answered on the failed read, brand-neutral and bounded. */
  answer: z.string().optional(),
});
export type RecruitingSearchReadIssue = z.infer<typeof RecruitingSearchReadIssueSchema>;
export const RecruitingRequestProgressSchema = z.object({
  requestId: z.string().min(1).nullable(),
  target: z.number().int().positive().nullable(),
  /** Current saved shortlist for the role, independent of this request. */
  shortlistedCount: z.number().int().nonnegative().optional(),
  /** Verified people already included in a chat round for this request. */
  counted: z.number().int().nonnegative(),
  /** Remaining sourcing need after all verified people in Results, including the unshared ones. */
  remaining: z.number().int().nonnegative().nullable(),
  /** The native creation receipt on the current request, while it is still being collected. */
  activeSearchRunId: z.string().nullable().optional(),
  searchReadIssue: RecruitingSearchReadIssueSchema.optional(),
  sourceProgress: z
    .object({
      started: z.boolean(),
      sources: z.number().int().nonnegative(),
      steps: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /** The provider finished and the session still owes the recruiter its presentation. */
  searchDelivery: z.enum(["pending", "blocked"]).optional(),
  verifiedAwaitingPresentation: z.number().int().nonnegative().optional(),
  unconfirmedSearch: z.literal(true).optional(),
  stopped: z.boolean(),
  searchBudget: RecruitingRequestBudgetSchema.optional(),
  providerRefusal: z.string().optional(),
  /** low_yield: the last two collected rounds each added at most two counted people; paused once
   * until the recruiter answers (maintainer card 2026-12-14). */
  limit: z.enum(["account", "provider", "request_budget", "low_yield"]).optional(),
  /** The first ten are shown and wait for the recruiter's review (or Skip all); until then people
   * found beyond them stay in Results (maintainer 2026-12-14, 2026-12-16). */
  awaitingFirstTenReview: z.literal(true).optional(),
  /** Counted people each collected round of this request added, oldest first (latest three). */
  roundsAdded: z.array(z.number().int().nonnegative()).optional(),
});

export type RecruitingRequestProgress = z.infer<typeof RecruitingRequestProgressSchema>;

export function verifiedRequestCount(
  progress: Pick<RecruitingRequestProgress, "counted" | "verifiedAwaitingPresentation">,
): number {
  return progress.counted + (progress.verifiedAwaitingPresentation ?? 0);
}

/**
 * The request's progress as an agent reads it: `counted` is the one count (P5), and people of it
 * the chat does not show yet are named as such. Stored progress keeps them apart for delivery;
 * an agent shown that split told the recruiter 5 of 13 counted (stage 12-17).
 */
export function agentRequestProgress<T extends Pick<RecruitingRequestProgress, "counted" | "verifiedAwaitingPresentation">>(
  progress: T,
): Omit<T, "verifiedAwaitingPresentation"> & { countedNotShownInChat?: number } {
  const { verifiedAwaitingPresentation, ...rest } = progress;
  return {
    ...rest,
    counted: verifiedRequestCount(progress),
    ...(verifiedAwaitingPresentation ? { countedNotShownInChat: verifiedAwaitingPresentation } : {}),
  };
}
