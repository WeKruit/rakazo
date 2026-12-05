import { NOT_CHECKED } from "./recruiting-round-check.js";

const ASSESSED = {
  strong: "Met",
  partial: "Partial",
  // The names judgements saved before the four levels carry; they stay as they were judged (P2).
  medium: "Partial",
  weak: "Partial",
  silent: "Unknown",
  not_checked: NOT_CHECKED,
  opposite: "Gap",
};

/**
 * The verdicts as the person's "Requirements assessment" in Results: one line per requirement,
 * the verdict and then the requirement in the recruiter's words, which is the line's name there.
 * A turned-down reason is listed only when the profile shows it.
 */
export function criteriaAssessment(
  criteria: ReadonlyArray<{ statement: string; level: string; avoid?: boolean; place?: string }>,
): string {
  return criteria
    .filter((item) => !item.avoid || item.level === "opposite")
    .map(
      (item) =>
        `${ASSESSED[item.level as keyof typeof ASSESSED] ?? "Unknown"} - ${item.statement.replace(/\s*\n\s*/g, " ")}${item.place ? ` (${placeWords(item.place)})` : ""}`,
    )
    .join("\n");
}

/** A place tag as people read it: "there_before" is "there before". */
const placeWords = (tag: string) => tag.replace(/_/g, " ");
