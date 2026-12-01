import * as z from "zod";

export const RecruitingRequestProgressSchema = z.object({
  requestId: z.string().min(1).nullable(),
  target: z.number().int().positive().nullable(),
  counted: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative().nullable(),
  /** The native creation receipt on the current request, while it is still being collected. */
  activeSearchRunId: z.string().nullable().optional(),
  /** The provider finished and the session still owes the recruiter its presentation. */
  searchDelivery: z.enum(["pending", "blocked"]).optional(),
  verifiedAwaitingPresentation: z.number().int().nonnegative().optional(),
  unconfirmedSearch: z.literal(true).optional(),
  stopped: z.boolean(),
  providerRefusal: z.string().optional(),
  limit: z.enum(["cost", "time", "account", "provider"]).optional(),
});

export type RecruitingRequestProgress = z.infer<typeof RecruitingRequestProgressSchema>;

export function verifiedRequestCount(
  progress: Pick<RecruitingRequestProgress, "counted" | "verifiedAwaitingPresentation">,
): number {
  return progress.counted + (progress.verifiedAwaitingPresentation ?? 0);
}
