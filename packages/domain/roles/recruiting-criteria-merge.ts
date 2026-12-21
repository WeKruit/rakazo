import type {
  EditRecruitingCriteriaInput,
  RecruitingCriterion,
  RecruitingCriterionExpression,
  RecruitingRoleRevision,
} from "@rakazo/contracts";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";

type CriterionEdit = EditRecruitingCriteriaInput["criteria"][number];
type FilterEdit = NonNullable<EditRecruitingCriteriaInput["searchFilters"]>[number];

function atomsOf(
  expression: RecruitingCriterionExpression,
): Extract<RecruitingCriterionExpression, { kind: "atom" }>[] {
  if (expression.kind === "atom") return [expression];
  if (expression.kind === "not") return atomsOf(expression.item);
  return expression.items.flatMap(atomsOf);
}

/** Whether a page edit leaves this criterion as it was (same priority and every atom unchanged). */
function editKeeps(criterion: RecruitingCriterion, edit: CriterionEdit): boolean {
  if (
    criterion.priority !== edit.priority ||
    (edit.verificationMethod !== undefined &&
      edit.verificationMethod !== criterion.verificationMethod)
  )
    return false;
  const atoms = new Map(edit.atoms.map((atom) => [atom.atomId, atom]));
  const own = atomsOf(criterion.expression);
  if (new Set(own.map((atom) => atom.id)).size !== atoms.size) return false;
  return own.every((atom) => {
    const edited = atoms.get(atom.id);
    if (!edited) return false;
    return atom.employmentRule
      ? "employmentRule" in edited &&
          stableJsonValue(atom.employmentRule) === stableJsonValue(edited.employmentRule)
      : "statement" in edited && edited.statement === atom.statement;
  });
}

const filters = (revision: RecruitingRoleRevision): FilterEdit[] =>
  (revision.brief?.searchFilters ?? []).map(({ id, statement, mode }) => ({ id, statement, mode }));

/**
 * A page edit saved on an older requirements version, carried onto the current one when nothing
 * it changes has changed since: a three-way merge, as git merges a branch and Kubernetes
 * server-side apply refuses only fields another writer changed. Parts the edit leaves as they were
 * are dropped, so another writer's change to them stays. The result is the edit to apply to the
 * current version, or the requirements both sides changed.
 */
export function carryCriteriaEdit(
  input: EditRecruitingCriteriaInput,
  base: RecruitingRoleRevision,
  current: RecruitingRoleRevision,
): { edit: EditRecruitingCriteriaInput } | { bothChanged: string[] } {
  const bothChanged: string[] = [];
  const criteria = input.criteria.filter((edit) => {
    const before = base.criteria.find((criterion) => criterion.id === edit.criterionId);
    if (before && editKeeps(before, edit)) return false;
    const now = current.criteria.find((criterion) => criterion.id === edit.criterionId);
    if (!before || !now || stableJsonValue(before) !== stableJsonValue(now))
      bothChanged.push(edit.criterionId);
    return true;
  });
  const filtersEdited =
    input.searchFilters !== undefined &&
    stableJsonValue(input.searchFilters) !== stableJsonValue(filters(base));
  if (filtersEdited && stableJsonValue(filters(base)) !== stableJsonValue(filters(current)))
    bothChanged.push("search filters");
  if (bothChanged.length) return { bothChanged };
  const { searchFilters: _filters, ...rest } = input;
  return {
    edit: {
      ...rest,
      expectedRevision: current.revision,
      criteria,
      ...(filtersEdited ? { searchFilters: input.searchFilters } : {}),
    },
  };
}
