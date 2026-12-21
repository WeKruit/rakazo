import { RecruitingRoleAgentInputSchema, RecruitingRoleToolInputSchema } from "@rakazo/contracts";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "@rakazo/agent/tools/registry";
import { parseConnectorToolArgs } from "./lazy-tool-catalog.js";
import { normalizeRecruitingRoleArgs, repairedRoleSave } from "./recruiting-tools.js";
import { keepOnlyStressedMustHaves } from "./recruiting/roles/stressed-requirements.js";

const now = "2026-10-25T20:00:00.000Z";
const messageRef = (readAt: string | null) => ({
  id: "scope",
  kind: "original_material",
  anchor: { kind: "message", messageId: "m1", locator: "blocks[0].text" },
  readState: "read",
  readAt,
  quote: "Austin metro",
});

describe("normalizeRecruitingRoleArgs", () => {
  it("admits cited statements and equivalent explicit atoms through the SDK, preserving their own sources", () => {
    const ref = {
      id: "brief", kind: "original_material", anchor: { kind: "artifact",
        artifact: { artifactId: "uploaded-file", sha256: "c".repeat(64) }, locator: "text" },
      readAt: now, readState: "read", quote: "Maintain clusters in production.",
    };
    const criterion = { id: "clusters", priority: "hard", statement: ref.quote, sourceRefs: [ref] };
    const atom = { kind: "atom", id: "explicit", statement: ref.quote };
    const request = (item: Record<string, unknown>) => ({
      operation: "update", roleId: "role", expectedRevision: 1,
      intent: { basis: "direct", quote: "Use the approved brief." }, sourceRefs: [ref], criteria: { upsert: [item] },
    });
    const schema = builtinAgentTools.find(tool => tool.name === "recruiting_role")!.inputSchema;
    const save = (input: Record<string, unknown>) => RecruitingRoleToolInputSchema.parse(
      normalizeRecruitingRoleArgs(parseConnectorToolArgs(schema, request(input)), now),
    );
    for (const input of [criterion, { ...criterion, expression: atom }]) {
      expect(save(input)).toMatchObject({ sourceRefs: [ref], criteria: { upsert: [{
        expression: { kind: "atom", statement: ref.quote }, sourceRefs: [ref],
      }] } });
    }
    expect(() => save({ ...criterion, expression: { ...atom, statement: "Another requirement" } })).toThrow();
    expect(() => save({ ...criterion, expression: { kind: "not", item: atom } })).toThrow();
  });
  it.each(["profile", "spoken_language"] as const)(
    "carries %s from the offered criterion shorthand into the saved tool input",
    (verificationMethod) => {
      const turn = messageRef(now);
      const offered = RecruitingRoleAgentInputSchema.parse({
        operation: "update",
        roleId: "r1",
        expectedRevision: 1,
        intent: { basis: "direct", quote: turn.quote },
        criteria: {
          upsert: [{ id: "c", priority: "hard", statement: turn.quote, verificationMethod }],
        },
      });
      const persisted = RecruitingRoleToolInputSchema.parse(
        normalizeRecruitingRoleArgs(offered, now, turn),
      );
      expect(persisted).toMatchObject({
        criteria: {
          upsert: [{ verificationMethod, expression: { kind: "atom", statement: turn.quote } }],
        },
      });
    },
  );

  it("drops extra keys from a read", () => {
    expect(normalizeRecruitingRoleArgs({ operation: "read", roleId: "r1" }, now)).toEqual({
      operation: "read",
    });
  });

  it("fills a missing read time on references", () => {
    const artifactRef = {
      ...messageRef("2026-10-25T18:00:00.000Z"),
      anchor: {
        kind: "artifact",
        artifact: { artifactId: "a1", sha256: "f".repeat(64) },
        locator: "text",
      },
    };
    const result = normalizeRecruitingRoleArgs(
      {
        operation: "update",
        sourceRefs: [messageRef(null), artifactRef],
        criteria: {
          upsert: [{ id: "c1", sourceRefs: [messageRef("2026-10-25T19:00:00.000Z")] }],
        },
      },
      now,
    );
    expect(result).toEqual({
      operation: "update",
      sourceRefs: [messageRef(now), artifactRef],
      criteria: {
        upsert: [
          {
            id: "c1",
            sourceRefs: [messageRef("2026-10-25T19:00:00.000Z")],
            definitionQuestions: [],
          },
        ],
      },
    });
  });

  it("cites the supplied requirement while leaving authorization for the agent to establish", () => {
    const turn = { ...messageRef(now), quote: "Senior Data Engineer, Seattle. 6+ years; AWS." };
    const result = normalizeRecruitingRoleArgs(
      {
        operation: "update",
        roleId: "r1",
        expectedRevision: 1,
        criteria: { upsert: [{ id: "aws", priority: "hard", statement: "AWS" }] },
      },
      now,
      turn,
    );
    expect(result).toEqual({
      operation: "update",
      roleId: "r1",
      expectedRevision: 1,
      criteria: {
        upsert: [
          {
            id: "aws",
            priority: "hard",
            expression: { kind: "atom", id: "aws-atom", statement: "AWS" },
            sourceRefs: [turn],
            definitionQuestions: [],
          },
        ],
      },
    });
    for (const schema of [RecruitingRoleAgentInputSchema, RecruitingRoleToolInputSchema]) {
      expect(schema.safeParse(result).error?.issues.map((issue) => issue.path)).toContainEqual([
        "intent",
      ]);
      expect(
        schema.safeParse({ ...result, intent: { basis: "inferred", quote: turn.quote } }).success,
      ).toBe(true);
    }
  });

  it("moves brief lists the model wrote next to the brief into it (2026-10-26 04:25 link role)", () => {
    const filter = {
      id: "bay-area",
      statement: "Bay Area",
      mode: "include",
      origin: "user_instruction",
      sourceRefIds: [],
    };
    const result = normalizeRecruitingRoleArgs(
      {
        operation: "update",
        roleId: "r1",
        expectedRevision: 1,
        brief: { fields: [], questions: [], definitionQuestions: [] },
        searchFilters: [filter],
        rules: [],
      },
      now,
    );
    expect(result).toEqual({
      operation: "update",
      roleId: "r1",
      expectedRevision: 1,
      definitionQuestions: [],
      brief: { fields: [], questions: [], searchFilters: [filter], rules: [] },
    });
  });

  // 2026-10-26: an update nested brief, expectedRevision and definitionQuestions inside criteria.
  it("moves call keys an update wrote inside criteria back to the call", () => {
    const upsert = [{ id: "c1", definitionQuestions: [] }];
    expect(
      normalizeRecruitingRoleArgs(
        {
          operation: "update",
          roleId: "r1",
          criteria: {
            upsert,
            expectedRevision: 2,
            definitionQuestions: [],
            brief: { fields: [] },
          },
        },
        now,
      ),
    ).toEqual({
      operation: "update",
      roleId: "r1",
      expectedRevision: 2,
      definitionQuestions: [],
      criteria: { upsert },
      brief: { fields: [] },
    });
    expect(
      normalizeRecruitingRoleArgs({ operation: "update", criteria: { expectedRevision: 1 } }, now),
    ).toEqual({ operation: "update", expectedRevision: 1 });
  });

  // 2026-11-12 staging long task: after "必须会说中文" the update sent one criterion without
  // definition questions and two as JSON strings; the whole save was refused and never retried.
  it("parses criteria written as JSON strings and gives missing definition questions none", () => {
    const criterion = {
      id: "mandarin",
      priority: "hard",
      expression: {
        kind: "atom",
        id: "mandarin",
        statement: "Speaks Mandarin",
      },
      sourceRefs: [messageRef(now)],
    };
    const repaired = normalizeRecruitingRoleArgs(
      {
        operation: "update",
        roleId: "r1",
        expectedRevision: 6,
        criteria: {
          upsert: [criterion, JSON.stringify({ ...criterion, id: "plc" }), "plain"],
        },
      },
      now,
    );
    expect((repaired.criteria as { upsert: unknown[] }).upsert).toEqual([
      { ...criterion, definitionQuestions: [] },
      { ...criterion, id: "plc", definitionQuestions: [] },
      "plain",
    ]);
  });

  it("leaves a brief's omitted lists to the schema defaults and operations without a brief alone", () => {
    expect(
      normalizeRecruitingRoleArgs({ operation: "revise", brief: { fields: [] } }, now),
    ).toEqual({ operation: "revise", brief: { fields: [] } });
    const archive = { operation: "archive", roleId: "r1", expectedRevision: 2 };
    expect(normalizeRecruitingRoleArgs(archive, now)).toEqual(archive);
  });
});

// 2026-10-27 16:28, LA attachment role: the file citation failed the tool's format check
// (anchor kind, messageId, sha256) and the role was never saved.
describe("source reference repair", () => {
  it("puts a malformed file citation into the schema's shape", () => {
    const result = normalizeRecruitingRoleArgs(
      {
        operation: "revise",
        title: "TikTok Live Commerce Operations Specialist",
        sourceRefs: [
          {
            id: "jd",
            kind: "original_material",
            anchor: {
              kind: "file",
              artifactId: "a1",
              sha256: "not-a-hash",
              page: 1,
            },
            readState: "read",
            quote: "City of Industry",
          },
          { id: "junk", kind: "original_material", anchor: { kind: "file" } },
        ],
        criteria: [{ id: "c1", sourceRefs: [{ id: "x" }] }],
      },
      now,
    );
    const jd = {
      id: "jd",
      kind: "original_material",
      anchor: {
        kind: "artifact",
        artifact: { artifactId: "a1", sha256: "0".repeat(64) },
        locator: "text",
      },
      readState: "read",
      readAt: now,
      quote: "City of Industry",
    };
    expect(result.sourceRefs).toEqual([jd]);
    // A criterion whose only citation names nothing keeps the role's first one.
    expect(result.criteria).toEqual([{ id: "c1", sourceRefs: [jd], definitionQuestions: [] }]);
  });

  it("cites the current message when a pasted JD's criteria come uncited (2026-11-07 staging)", () => {
    const turnRef = {
      id: "current-message-source",
      kind: "original_material",
      anchor: { kind: "message", messageId: "m1", locator: "blocks[0].text" },
      readState: "read",
      readAt: now,
      quote: "Warehouse supervisor, 5+ years",
    };
    const criterion = { id: "c1", priority: "hard", sourceRefs: [] };
    const created = normalizeRecruitingRoleArgs(
      {
        operation: "revise",
        title: "Supervisor",
        sourceRefs: [],
        criteria: [criterion],
      },
      now,
      turnRef,
    );
    expect(created.criteria).toEqual([
      { ...criterion, sourceRefs: [turnRef], definitionQuestions: [] },
    ]);
    expect(created.sourceRefs).toEqual([]);
  });

  it("cites the run's own message for every message citation (2026-11-28 branch play)", () => {
    // The session runtime never shows the model message ids, so it wrote "unknown" and the save
    // was refused; the runtime records the message the call acts for instead.
    const turnRef = {
      id: "current-message-source",
      kind: "original_material",
      anchor: { kind: "message", messageId: "m1", locator: "blocks[0].text" },
      readState: "read",
      readAt: now,
      quote: "Senior Data Engineer, Seattle",
    };
    const cited = {
      id: "request_msg",
      kind: "original_material",
      anchor: { kind: "message", messageId: "unknown", locator: "blocks[0].text" },
      readState: "read",
      readAt: now,
    };
    const args = {
      operation: "revise",
      title: "Senior Data Engineer",
      sourceRefs: [cited, { id: "bare", anchor: { kind: "message" } }],
      criteria: [{ id: "c1", sourceRefs: [cited] }],
    };
    const created = normalizeRecruitingRoleArgs(args, now, turnRef);
    expect(created.sourceRefs).toEqual([
      { ...turnRef, id: "request_msg" },
      { ...turnRef, id: "bare" },
    ]);
    expect(created.criteria).toEqual([
      { id: "c1", sourceRefs: [{ ...turnRef, id: "request_msg" }], definitionQuestions: [] },
    ]);
  });

  it("keeps only the must-haves the recruiter stressed (12-19: a pasted job post saved six)", () => {
    const turnRef = {
      id: "current-message-source",
      kind: "original_material",
      anchor: { kind: "message", messageId: "m1", locator: "blocks[0].text" },
      readState: "read",
      readAt: now,
      quote: "Must be based in SF. JD: 5+ years Python, PhD preferred",
    };
    const args = normalizeRecruitingRoleArgs(
      {
        operation: "update",
        roleId: "role",
        expectedRevision: 1,
        criteria: {
          upsert: [
            { id: "sf", priority: "hard", statement: "Based in SF", confirmationRequired: true,
              sourceRefs: [{ kind: "recruiter_verified", anchor: { kind: "message" } }] },
            { id: "python", priority: "hard", statement: "5+ years Python" },
            { id: "phd", priority: "preferred", statement: "PhD" },
          ],
        },
        brief: { rules: [{ criterionId: "python", origin: "jd", effect: "reject", sourceRefIds: [] }] },
      },
      now,
      turnRef,
    );
    const upsert = (args.criteria as { upsert: Record<string, unknown>[] }).upsert;
    expect(upsert[0]!.sourceRefs).toEqual([
      { ...turnRef, id: "message-recruiter_verified", kind: "recruiter_verified" },
    ]);
    const kept = keepOnlyStressedMustHaves(args);
    expect(kept.asPreference).toEqual(["5+ years Python"]);
    const saved = (kept.args.criteria as { upsert: Record<string, unknown>[] }).upsert;
    expect(saved.map((item) => [item.id, item.priority, item.confirmationRequired])).toEqual([
      ["sf", "hard", true],
      ["python", "preferred", undefined],
      ["phd", "preferred", undefined],
    ]);
    expect((kept.args.brief as { rules: { effect: string }[] }).rules[0]!.effect).toBe("flag");
    expect(keepOnlyStressedMustHaves({ operation: "read" }).asPreference).toEqual([]);
  });

  it("keeps a message citation and drops a quote on unread material", () => {
    const result = normalizeRecruitingRoleArgs(
      {
        operation: "revise",
        sourceRefs: [
          {
            anchor: { messageId: "m1" },
            readState: "unread",
            quote: "x",
            extra: 1,
          },
        ],
      },
      now,
    );
    expect(result.sourceRefs).toEqual([
      {
        id: "source-1",
        kind: "original_material",
        anchor: { kind: "message", messageId: "m1", locator: "blocks[0].text" },
        readState: "unread",
        readAt: null,
      },
    ]);
  });
});

describe("repairedRoleSave", () => {
  const args = {
    operation: "revise",
    title: "Role",
    intent: { basis: "direct", quote: "find people" },
    sourceRefs: [{ ...messageRef(now) }],
    criteria: [{ id: "c1", sourceRefs: [{ ...messageRef(now) }] }],
  };

  it("repeats a refused save with citations as locators", () => {
    const { quote: _quote, ...locator } = messageRef(now);
    expect(repairedRoleSave(args, new IsolationError())).toEqual({
      ...args,
      sourceRefs: [locator],
      criteria: [{ id: "c1", sourceRefs: [locator] }],
    });
  });

  it("does not repeat a conflict, a read or a save it would not change", () => {
    expect(repairedRoleSave(args, new Error("Recruiting revision changed"))).toBeUndefined();
    expect(repairedRoleSave({ operation: "read" }, new IsolationError())).toBeUndefined();
    expect(
      repairedRoleSave({ ...args, sourceRefs: [], criteria: [] }, new IsolationError()),
    ).toBeUndefined();
  });
});
