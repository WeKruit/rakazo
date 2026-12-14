import * as z from "zod";

/** The provider's grade and its existing directory filter key. */
export const recruitingGradeFilters = [
  { grade: "Strong", group: "strong_match" },
  { grade: "Promising", group: "worth_talking" },
  { grade: "Partial", group: "partial" },
  { grade: "Uncertain", group: "uncertain" },
] as const;

export const RecruitingCandidateRankingGroupSchema = z.enum([
  "strong_match",
  "worth_talking",
  "partial",
  "uncertain",
  "unreviewed",
  "unscored",
]);
export const RecruitingCandidateRankingSchema = z.strictObject({
  source: z.enum(["exa", "reviewer", "provider", "none"]),
  state: z.enum(["current", "unreviewed"]),
  roleRevisionId: z.string().nullable(),
  sourceEffectId: z.string().nullable(),
  grade: z.string().nullable(),
  score: z.number().nullable(),
  group: RecruitingCandidateRankingGroupSchema,
  reason: z.string().nullable().optional(),
  providerEffectId: z.string().optional(),
});
export type RecruitingCandidateRanking = z.infer<typeof RecruitingCandidateRankingSchema>;

/**
 * Presentation of saved grades only. Source "reviewer" is a person's newest saved tier, whoever
 * gave it (the search grades the people it returns); "provider" is a bare score with no tier. A
 * person keeps their grade when the role's requirements change, never marked stale (big-ask
 * 11-25: one loosened requirement showed all 123 people as needing a new review and hid the 70
 * Strong/Promising), until a re-check of them gives a new one (maintainer's card 12-14).
 */
export function recruitingCandidateRanking(input: {
  source: RecruitingCandidateRanking["source"];
  grade: string | null;
  score: number | null;
  roleRevisionId: string | null;
  sourceEffectId: string | null;
  currentRoleRevisionId: string;
  reason?: string | null;
  providerEffectId?: string;
}): RecruitingCandidateRanking {
  const { source, grade, score, roleRevisionId, sourceEffectId } = input;
  const state = source === "exa" || source === "reviewer" ? "current" : "unreviewed";
  const filter =
    state === "current" && recruitingGradeFilters.find((entry) => entry.grade === grade);
  const group = (filter && filter.group) || (score === null ? "unscored" : "unreviewed");
  return {
    source,
    state,
    roleRevisionId,
    sourceEffectId,
    grade,
    score,
    group,
    ...(input.providerEffectId
      ? { providerEffectId: input.providerEffectId, reason: input.reason ?? null }
      : {}),
  };
}
