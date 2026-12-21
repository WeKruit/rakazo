import type { EditRecruitingCriteriaInput, RecruitingRoleRevision } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { carryCriteriaEdit } from "./recruiting-criteria-merge.js";

const criterion = (id: string, statement: string, priority: "hard" | "preferred" = "hard") => ({
  id,
  priority,
  expression: { kind: "atom" as const, id: `${id}-atom`, statement },
  sourceRefs: [],
});
const revision = (
  n: number,
  criteria: readonly unknown[],
  filters: { id: string; statement: string; mode: "include" | "exclude" | "prefer" }[] = [],
) =>
  ({
    revision: n,
    criteria,
    brief: { searchFilters: filters.map((filter) => ({ ...filter, origin: "jd" })) },
  }) as unknown as RecruitingRoleRevision;
const edit = (
  id: string,
  statement: string,
  priority: "hard" | "preferred" = "hard",
): EditRecruitingCriteriaInput["criteria"][number] => ({
  criterionId: id,
  priority,
  atoms: [{ atomId: `${id}-atom`, statement }],
});
const input = (
  criteria: EditRecruitingCriteriaInput["criteria"],
  searchFilters?: EditRecruitingCriteriaInput["searchFilters"],
): EditRecruitingCriteriaInput => ({
  threadId: "thread",
  roleId: "role",
  expectedRevision: 1,
  criteria,
  ...(searchFilters ? { searchFilters } : {}),
});

describe("carryCriteriaEdit", () => {
  const base = revision(1, [criterion("go", "Go"), criterion("city", "New York")]);

  it("carries an explicit verification-method change when only a different requirement was edited", () => {
    const change = { ...edit("go", "Go"), verificationMethod: "profile" as const };
    const newer = revision(2, [criterion("go", "Go"), criterion("city", "Boston")]);
    expect(carryCriteriaEdit(input([change]), base, newer)).toMatchObject({
      edit: { criteria: [change], expectedRevision: 2 },
    });
  });
  it("carries a page edit onto a version where another requirement changed, keeping both", () => {
    const current = revision(2, [criterion("go", "Go"), criterion("city", "New York or remote")]);
    expect(
      carryCriteriaEdit(
        input([edit("go", "Go and payments"), edit("city", "New York")]),
        base,
        current,
      ),
    ).toEqual({
      // The page sent "city" as it was; it is dropped so the newer "or remote" stays.
      edit: { ...input([edit("go", "Go and payments")]), expectedRevision: 2 },
    });
  });

  it("names the requirement both sides changed", () => {
    const current = revision(2, [criterion("go", "Go, 5 years"), criterion("city", "New York")]);
    expect(carryCriteriaEdit(input([edit("go", "Go and payments")]), base, current)).toEqual({
      bothChanged: ["go"],
    });
  });

  it("counts a priority change as a change", () => {
    const current = revision(2, [
      criterion("go", "Go", "preferred"),
      criterion("city", "New York"),
    ]);
    expect(carryCriteriaEdit(input([edit("go", "Go and payments")]), base, current)).toMatchObject({
      bothChanged: ["go"],
    });
    expect(
      carryCriteriaEdit(input([edit("city", "Boston"), edit("go", "Go")]), base, current),
    ).toMatchObject({ edit: { criteria: [edit("city", "Boston")], expectedRevision: 2 } });
  });

  it("keeps search filters only when they were edited, and refuses when both edited them", () => {
    const filter = { id: "f", statement: "fintech", mode: "include" as const };
    const withFilter = revision(1, base.criteria, [filter]);
    const changedElsewhere = revision(2, base.criteria, [{ ...filter, statement: "payments" }]);
    expect(
      carryCriteriaEdit(
        input([edit("go", "Go and payments")], [filter]),
        withFilter,
        changedElsewhere,
      ),
    ).toEqual({ edit: { ...input([edit("go", "Go and payments")]), expectedRevision: 2 } });
    expect(
      carryCriteriaEdit(
        input([], [{ ...filter, statement: "banks" }]),
        withFilter,
        changedElsewhere,
      ),
    ).toEqual({ bothChanged: ["search filters"] });
  });

  it("refuses an edit of a requirement removed since", () => {
    const current = revision(2, [criterion("city", "New York")]);
    expect(carryCriteriaEdit(input([edit("go", "Go and payments")]), base, current)).toEqual({
      bothChanged: ["go"],
    });
  });
});
