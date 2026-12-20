import { useLingui } from "@lingui/react/macro";
import type { RecruitingCandidate } from "@rakazo/contracts";

/** The role ranking already identifies the original search receipt. Historical report fields
 * remain evidence and never stand in for that ranking. */
export function useRoleMatchGrade(ranking: RecruitingCandidate["ranking"]) {
  const { t } = useLingui();
  const original = ranking?.source === "exa" && ranking.grade ? ranking : null;
  const label = t`Role match grade`;
  const summary = original
    ? [label, original.grade, original.score].filter((value) => value != null).join(" · ")
    : t`No search grade recorded`;
  return { original, label, summary };
}
