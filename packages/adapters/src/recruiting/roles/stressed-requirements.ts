/**
 * Only a requirement the recruiter stressed excludes people (P4; user 12-19 15:37 "用户说什么就是什么").
 * The model reads the words and marks each citation's kind: the recruiter's own words are
 * `recruiter_verified`, a job post or file line is `original_material` (P9: code checks the field,
 * never the words). A must-have the agent writes with no recruiter-verified citation is saved as a
 * preference, so a JD's qualification list never becomes a wall of must-haves (stage 12-19: a
 * pasted job post saved six must-haves the recruiter never asked for). Page edits do not pass
 * here: they save the recruiter's own words directly.
 */

type Loose = Record<string, unknown>;
const loose = (value: unknown): value is Loose =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stressed(criterion: Loose): boolean {
  return (
    Array.isArray(criterion.sourceRefs) &&
    criterion.sourceRefs.some((ref) => loose(ref) && ref.kind === "recruiter_verified")
  );
}

/**
 * The role-save arguments with each unstressed must-have saved as a preference, and the
 * statements that changed, which the tool result gives the agent as a fact.
 */
export function keepOnlyStressedMustHaves(args: Loose): { args: Loose; asPreference: string[] } {
  const asPreference: string[] = [];
  const soften = (criterion: unknown): unknown => {
    if (!loose(criterion) || criterion.priority !== "hard" || stressed(criterion)) return criterion;
    const { confirmationRequired: _dropped, ...rest } = criterion;
    const expression = loose(criterion.expression) ? criterion.expression : {};
    asPreference.push(
      typeof expression.statement === "string" ? expression.statement : String(criterion.id),
    );
    return { ...rest, priority: "preferred" };
  };
  let next: Loose = args;
  if (Array.isArray(args.criteria)) next = { ...args, criteria: args.criteria.map(soften) };
  else if (loose(args.criteria) && Array.isArray(args.criteria.upsert))
    next = { ...args, criteria: { ...args.criteria, upsert: args.criteria.upsert.map(soften) } };
  if (!asPreference.length) return { args, asPreference };
  // A rule written for a softened requirement flags instead of rejecting.
  const softened = new Set(
    (Array.isArray(next.criteria)
      ? next.criteria
      : loose(next.criteria) && Array.isArray(next.criteria.upsert)
        ? next.criteria.upsert
        : []
    ).flatMap((item: unknown) =>
      loose(item) && item.priority === "preferred" ? [item.id] : [],
    ),
  );
  if (loose(next.brief) && Array.isArray(next.brief.rules))
    next = {
      ...next,
      brief: {
        ...next.brief,
        rules: next.brief.rules.map((rule) =>
          loose(rule) && softened.has(rule.criterionId) && rule.effect === "reject"
            ? { ...rule, effect: "flag" }
            : rule,
        ),
      },
    };
  return { args: next, asPreference };
}
