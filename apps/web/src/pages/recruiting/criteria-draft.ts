import type {
  EditRecruitingCriteriaInput,
  RecruitingCriterionExpression,
  RecruitingRoleRevision,
} from "@rakazo/contracts";

export function expressionAtoms(
  expression: RecruitingCriterionExpression,
): EditRecruitingCriteriaInput["criteria"][number]["atoms"] {
  if (expression.kind === "atom")
    return [
      expression.employmentRule
        ? { atomId: expression.id, employmentRule: expression.employmentRule }
        : { atomId: expression.id, statement: expression.statement },
    ];
  if (expression.kind === "not") return expressionAtoms(expression.item);
  return [
    ...new Map(
      expression.items.flatMap(expressionAtoms).map((atom) => [atom.atomId, atom]),
    ).values(),
  ];
}

export function criteriaDraft(
  revision: RecruitingRoleRevision,
): EditRecruitingCriteriaInput["criteria"] {
  return revision.criteria.map((criterion) => ({
    criterionId: criterion.id,
    priority: criterion.priority,
    atoms: expressionAtoms(criterion.expression),
  }));
}

export type CriteriaEdit = {
  roleId: string;
  revision: RecruitingRoleRevision;
  criteria: EditRecruitingCriteriaInput["criteria"];
  searchFilters: NonNullable<EditRecruitingCriteriaInput["searchFilters"]>;
};

export function searchFilterDraft(revision: RecruitingRoleRevision): CriteriaEdit["searchFilters"] {
  return (revision.brief?.searchFilters ?? []).map(({ id, statement, mode }) => ({
    id,
    statement,
    mode,
  }));
}

/**
 * An unsaved page edit moved onto a newer requirements version after its save was refused: the
 * requirements and filters the recruiter changed keep their words, the rest shows the newer
 * version, so Save sends the recruiter's changes against the version they now see.
 */
export function rebaseCriteriaEdit(
  edit: CriteriaEdit,
  latest: RecruitingRoleRevision,
): CriteriaEdit {
  const before = criteriaDraft(edit.revision);
  const changed = new Map(
    edit.criteria
      .filter((criterion, index) => JSON.stringify(criterion) !== JSON.stringify(before[index]))
      .map((criterion) => [criterion.criterionId, criterion]),
  );
  const sameAtoms = (a: CriteriaEdit["criteria"][number], b: CriteriaEdit["criteria"][number]) =>
    a.atoms.map((atom) => atom.atomId).join() === b.atoms.map((atom) => atom.atomId).join();
  const filtersChanged =
    JSON.stringify(edit.searchFilters) !== JSON.stringify(searchFilterDraft(edit.revision));
  return {
    roleId: edit.roleId,
    revision: latest,
    criteria: criteriaDraft(latest).map((criterion) => {
      const mine = changed.get(criterion.criterionId);
      return mine && sameAtoms(mine, criterion) ? mine : criterion;
    }),
    searchFilters: filtersChanged ? edit.searchFilters : searchFilterDraft(latest),
  };
}
