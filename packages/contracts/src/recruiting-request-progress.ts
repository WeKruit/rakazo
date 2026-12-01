import * as z from "zod";

export const RecruitingRequestProgressSchema = z.object({
  requestId: z.string().min(1).nullable(),
  target: z.number().int().positive().nullable(),
  counted: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative().nullable(),
  /** The native creation receipt on the current request, while it is still being collected. */
  activeSearchRunId: z.string().nullable().optional(),
  unconfirmedSearch: z.literal(true).optional(),
  stopped: z.boolean(),
  providerRefusal: z.string().optional(),
  limit: z.enum(["cost", "time", "account", "provider"]).optional(),
});

export type RecruitingRequestProgress = z.infer<typeof RecruitingRequestProgressSchema>;
