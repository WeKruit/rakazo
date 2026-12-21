import type { RecruitingRoleRevision } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { criteriaDraft, rebaseCriteriaEdit, searchFilterDraft } from "./criteria-draft";

const criterion = (id: string, statement: string) => ({
  id,
  priority: "hard" as const,
  expression: { kind: "atom" as const, id: `${id}-atom`, statement },
  sourceRefs: [],
});
const revision = (n: number, statements: Record<string, string>, filters: string[] = []) =>
  ({
    id: `rev-${n}`,
    revision: n,
    criteria: Object.entries(statements).map(([id, statement]) => criterion(id, statement)),
    brief: {
      searchFilters: filters.map((statement, index) => ({
        id: `f${index}`,
        statement,
        mode: "include",
      })),
    },
  }) as unknown as RecruitingRoleRevision;

describe("rebaseCriteriaEdit", () => {
  it("keeps the recruiter's changed requirements and takes the rest from the newer version", () => {
    const base = revision(1, { go: "Go", city: "New York" }, ["fintech"]);
    const latest = revision(2, { go: "Go, 5 years", city: "New York or remote" }, ["payments"]);
    const draft = criteriaDraft(base);
    const edit = {
      roleId: "role",
      revision: base,
      criteria: [
        { ...draft[0]!, atoms: [{ atomId: "go-atom", statement: "Go and payments" }] },
        draft[1]!,
      ],
      searchFilters: searchFilterDraft(base),
    };
    expect(rebaseCriteriaEdit(edit, latest)).toEqual({
      roleId: "role",
      revision: latest,
      criteria: [edit.criteria[0], criteriaDraft(latest)[1]],
      searchFilters: searchFilterDraft(latest),
    });
  });

  it("keeps edited search filters", () => {
    const base = revision(1, { go: "Go" }, ["fintech"]);
    const latest = revision(2, { go: "Go" }, ["payments"]);
    const searchFilters = [{ id: "f0", statement: "banks", mode: "include" as const }];
    expect(
      rebaseCriteriaEdit(
        { roleId: "role", revision: base, criteria: criteriaDraft(base), searchFilters },
        latest,
      ).searchFilters,
    ).toEqual(searchFilters);
  });
});
