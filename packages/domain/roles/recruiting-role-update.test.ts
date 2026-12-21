import { RecruitingRoleToolInputSchema } from "@rakazo/contracts";
import { validateRecruitingBrief } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { mergeRecruitingRoleUpdate } from "./recruiting.js";

const source = (id: string, quote: string) => ({
  id,
  kind: "original_material" as const,
  anchor: { kind: "message" as const, messageId: "message", locator: "blocks[0].text" },
  readState: "read" as const,
  readAt: "2026-10-22T00:00:00.000Z",
  quote,
});
const criterion = (id: string, priority: "hard" | "preferred", statement: string) => ({
  id,
  priority,
  expression: { kind: "atom" as const, id: `${id}-atom`, statement },
  sourceRefs: [source(`${id}-source`, statement)],
  definitionQuestions: [],
});
const current = {
  role: {
    id: "role",
    spaceId: "space",
    userId: "human",
    sourceThreadId: "thread",
    title: "Senior Backend Engineer",
    revision: 3,
    currentRevisionId: "revision-3",
  },
  revision: {
    id: "revision-3",
    roleId: "role",
    revision: 3,
    brief: null,
    sourceRefs: [source("jd", "Senior Backend Engineer")],
    criteria: [criterion("go", "hard", "Go or Rust"), criterion("kafka", "preferred", "Kafka")],
    preferences: ["Fintech background"],
    definitionQuestions: ["Salary range?"],
    createdAt: "2026-10-22T00:00:00.000Z",
  },
} as unknown as Parameters<typeof mergeRecruitingRoleUpdate>[0];
const intent = { basis: "direct" as const, quote: "Make Kafka required" };

describe("partial recruiting role update", () => {
  it("rebinds an edited rule even when a sibling still uses the old evidence", () => {
    const shared = source("shared", "Go and Kafka");
    const saved = {
      ...current,
      revision: {
        ...current.revision,
        criteria: current.revision.criteria.map((item) => ({ ...item, sourceRefs: [shared] })),
        brief: {
          fields: [], searchFilters: [], questions: [],
          rules: current.revision.criteria.map((c) => ({
            criterionId: c.id, origin: "jd" as const,
            effect: c.priority === "hard" ? "reject" as const : "flag" as const,
            sourceRefIds: c.id === "kafka" ? [shared.id, "jd"] : [shared.id],
          })),
        },
      },
    };
    const merged = mergeRecruitingRoleUpdate(saved, {
      operation: "update", roleId: "role", expectedRevision: 3, intent,
      criteria: { upsert: [criterion("kafka", "hard", "Kafka streaming")] },
    });
    expect(merged.brief?.rules).toEqual([
      { criterionId: "go", origin: "jd", effect: "reject", sourceRefIds: ["shared"] },
      { criterionId: "kafka", origin: "user_instruction", effect: "reject", sourceRefIds: ["kafka-source", "jd"] },
    ]);
  });

  it("retains the saved verification method when the role is renamed or its notes change", () => {
    const saved = {
      ...current,
      revision: {
        ...current.revision,
        criteria: current.revision.criteria.map((c) => ({
          ...c,
          verificationMethod: "profile" as const,
        })),
      },
    };
    const edited = mergeRecruitingRoleUpdate(saved, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      title: "Backend Lead",
      preferences: ["Customer experience"],
    });
    expect(edited.criteria).toEqual(saved.revision.criteria);
  });

  it("parses a changed-fields-only update", () => {
    expect(
      RecruitingRoleToolInputSchema.parse({
        operation: "update",
        roleId: "role",
        expectedRevision: 3,
        intent,
        criteria: { upsert: [criterion("kafka", "hard", "Kafka")] },
      }).operation,
    ).toBe("update");
  });

  it("changes only the supplied fields of the expected revision", () => {
    const merged = mergeRecruitingRoleUpdate(current, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      criteria: { upsert: [criterion("kafka", "hard", "Kafka")], remove: [] },
    });
    expect(merged).toMatchObject({
      operation: "revise",
      roleId: "role",
      expectedRevision: 3,
      title: "Senior Backend Engineer",
      preferences: ["Fintech background"],
      definitionQuestions: ["Salary range?"],
      intent,
    });
    expect(merged.criteria.map((item) => [item.id, item.priority])).toEqual([
      ["go", "hard"],
      ["kafka", "hard"],
    ]);
    expect(merged.sourceRefs.map((ref) => ref.id)).toEqual(["jd"]);
  });

  it("replaces the ideals only when the update supplies them", () => {
    const ideals = {
      people: [],
      companies: ["Ramp"],
      industries: [],
      backgrounds: [],
    };
    const withIdeals = { ...current, revision: { ...current.revision, ideals } };
    const kept = mergeRecruitingRoleUpdate(withIdeals, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      title: "Backend Lead",
    });
    expect(kept).toMatchObject({ ideals });
    const replaced = mergeRecruitingRoleUpdate(withIdeals, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      ideals: { people: [], companies: [], industries: ["Fintech"], backgrounds: [] },
    });
    expect(replaced).toMatchObject({
      ideals: { companies: [], industries: ["Fintech"] },
      criteria: current.revision.criteria,
    });
  });

  it("adds, removes and replaces by ID without reordering kept criteria", () => {
    const merged = mergeRecruitingRoleUpdate(current, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      criteria: { upsert: [criterion("pg", "hard", "Postgres")], remove: ["kafka"] },
      preferences: [],
    });
    expect(merged.criteria.map((item) => item.id)).toEqual(["go", "pg"]);
    expect(merged.preferences).toEqual([]);
  });

  // Staging 2026-11-27: an update that only added a requirement was refused for its missing rule.
  it("keeps a saved brief's rules in step with the criteria the update leaves", () => {
    const rule = (criterionId: string, effect: "reject" | "flag") => ({
      criterionId,
      origin: "jd" as const,
      effect,
      sourceRefIds: [`${criterionId}-source`],
    });
    const briefed = {
      ...current,
      revision: {
        ...current.revision,
        brief: {
          fields: [],
          searchFilters: [],
          questions: [],
          rules: [rule("go", "reject"), rule("kafka", "flag")],
        },
      },
    } as unknown as typeof current;
    const merged = mergeRecruitingRoleUpdate(briefed, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      criteria: {
        upsert: [criterion("pg", "preferred", "Postgres"), criterion("kafka", "hard", "Kafka")],
        remove: ["go"],
      },
    });
    expect(merged.brief?.rules).toEqual([
      rule("kafka", "reject"),
      { ...rule("pg", "flag"), origin: "user_instruction" },
    ]);
  });
  it("keeps a saved brief citing sources the update still holds", () => {
    const briefed = {
      ...current,
      revision: {
        ...current.revision,
        brief: {
          fields: [
            {
              key: "location",
              state: "known",
              value: "Seattle",
              origin: "jd",
              consequential: false,
              sourceRefIds: ["go-source"],
            },
          ],
          searchFilters: [],
          questions: [],
          rules: [
            { criterionId: "go", origin: "jd", effect: "reject", sourceRefIds: ["go-source"] },
            { criterionId: "kafka", origin: "jd", effect: "flag", sourceRefIds: ["kafka-source"] },
          ],
        },
      },
    } as unknown as typeof current;
    const said = {
      ...criterion("kafka", "preferred", "Kafka"),
      sourceRefs: [source("said", "Kafka")],
    };
    const merged = mergeRecruitingRoleUpdate(briefed, {
      operation: "update",
      roleId: "role",
      expectedRevision: 3,
      intent,
      criteria: { upsert: [said], remove: ["go"] },
    });
    // The changed requirement's rule cites what the requirement now cites.
    expect(merged.brief?.rules).toEqual([
      { criterionId: "kafka", origin: "user_instruction", effect: "flag", sourceRefIds: ["said"] },
    ]);
    // A kept fact keeps its saved source, though the requirement that carried it is gone.
    expect(merged.sourceRefs.map((ref) => ref.id)).toEqual(["jd", "go-source"]);
  });
  it("keeps a supplied brief citing a source the changed requirement no longer carries", () => {
    // liveBS 12-21: making a JD requirement a must-have replaced its JD citation with the
    // recruiter's words, and the new brief's fact still citing the JD line was refused.
    const said = { ...criterion("go", "hard", "Go or Rust"), sourceRefs: [source("said", "Go")] };
    const fact = (sourceRefIds: string[], remove: string[]) => ({
      fields: [
        { key: "skills_needed", state: "known", value: "Go", origin: "jd", consequential: true, sourceRefIds },
      ],
      searchFilters: [],
      questions: [],
      rules: [
        { criterionId: "go", origin: "user_instruction", effect: "reject", sourceRefIds: ["said"] },
        ...(remove.includes("kafka")
          ? []
          : [{ criterionId: "kafka", origin: "jd", effect: "flag", sourceRefIds: ["kafka-source"] }]),
      ],
    });
    const update = (sourceRefIds: string[], remove: string[] = []) =>
      mergeRecruitingRoleUpdate(current, {
        operation: "update", roleId: "role", expectedRevision: 3, intent,
        criteria: { upsert: [said], remove },
        brief: fact(sourceRefIds, remove) as never,
      });
    const merged = update(["go-source"]);
    expect(merged.sourceRefs.map((ref) => ref.id)).toEqual(["jd", "go-source"]);
    expect(() => validateRecruitingBrief(merged.brief!, merged)).not.toThrow();
    // Only what the supplied brief cites is kept; a removed requirement's citation stays gone.
    expect(update(["jd"]).sourceRefs.map((ref) => ref.id)).toEqual(["jd"]);
    const revived = update(["kafka-source"], ["kafka"]);
    expect(revived.sourceRefs.map((ref) => ref.id)).toEqual(["jd"]);
    expect(() => validateRecruitingBrief(revived.brief!, revived)).toThrow(/kafka-source/);
  });
});
