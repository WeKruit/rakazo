import { describe, expect, it, vi } from "vitest";
import { fillRecruitingRoleArgs } from "./recruiting-role-fill.js";

const actor = { spaceId: "space-1", userId: "user-1", email: "", isDeploymentOwner: false };
const hash = "a".repeat(64);
const receipt = {
  reader: "web_fetch",
  artifact: { artifactId: "artifact-1", sha256: hash },
  url: "https://jobs.example.com/role/1",
  readAt: "2026-10-26T03:38:20.000Z",
};
const human = (id: string, text: string) => ({
  id,
  role: "user",
  botId: null,
  clientNonce: null,
  externalTranscriptFor: null,
  blocks: [{ kind: "text", text }],
});

function prisma({
  activeRoleId = null as string | null,
  events = [receipt] as unknown[],
  messages = [] as unknown[],
} = {}) {
  return {
    thread: {
      findUniqueOrThrow: vi.fn(async () => ({
        spaceId: "space-1",
        userId: "user-1",
        activeRecruitingRoleId: activeRoleId,
      })),
    },
    artifact: { findMany: vi.fn(async () => [{ id: "artifact-1", hash }]) },
    event: { findMany: vi.fn(async () => events.map((payload) => ({ payload }))) },
    message: {
      findMany: vi.fn(async () => messages),
    },
    recruitingRole: { findFirst: vi.fn(async () => null) },
    recruitingRoleRevision: { findUnique: vi.fn(async () => null) },
  } as never;
}

// The link-intake source as the model wrote it on 2026-10-26 (url, time, fingerprint, locator off).
const jd = {
  id: "jd",
  kind: "original_material",
  readState: "read",
  url: "https://jobs.example.com/role/1/",
  readAt: "2026-10-26T03:38:20Z",
  quote: "Build simulation",
  anchor: { kind: "artifact", artifact: { artifactId: "artifact-1", sha256: "b".repeat(64) } },
};
const criterion = (id: string, priority: "hard" | "preferred", sourceRefs: unknown[] = [jd]) => ({
  id,
  priority,
  expression: { kind: "atom", id: `${id}-atom`, statement: id },
  sourceRefs,
  definitionQuestions: [],
});
const context = { threadId: "thread-1" };

describe("fillRecruitingRoleArgs", () => {
  it("uses the exact saved excerpt without restoring dropped requirements on a full revision", async () => {
    const db = prisma({ activeRoleId: "role-1" }) as unknown as {
      recruitingRole: { findFirst: () => Promise<unknown> };
      recruitingRoleRevision: { findUnique: () => Promise<unknown> };
    };
    const excerpt = (id: string, quote: string) => ({
      id, quote, kind: "original_material", readState: "read", readAt: receipt.readAt,
      anchor: { kind: "message", messageId: "previous", locator: "blocks[0].text" },
    });
    const a = excerpt("one", "Go"), b = excerpt("two", "Kafka");
    db.recruitingRole.findFirst = async () => ({ currentRevisionId: "rev-2" });
    db.recruitingRoleRevision.findUnique = async () => ({
      sourceRefs: [], criteria: [criterion("a", "hard", [a]), criterion("b", "hard", [b])],
    });
    const run = { id: "run", threadId: context.threadId, sourceMessageId: "new", botId: "bot" };
    const revised = await fillRecruitingRoleArgs(db as never, actor, { ...context, run }, {
      operation: "revise", criteria: [criterion("a", "hard", [{ ...a, quote: "wrong" }])],
      brief: { rules: [] },
    });
    expect(revised).toMatchObject({
      criteria: [{ id: "a", sourceRefs: [a] }],
      brief: { rules: [{ criterionId: "a", sourceRefIds: ["one"] }] },
    });
  });

  it("takes a read page's fingerprint, locator, url and time from the server's own records", async () => {
    const args = { operation: "revise", sourceRefs: [jd], criteria: [] };
    const filled = await fillRecruitingRoleArgs(prisma(), actor, context, args);
    expect(filled.sourceRefs).toEqual([
      {
        ...jd,
        url: receipt.url,
        readAt: receipt.readAt,
        anchor: {
          kind: "artifact",
          artifact: { artifactId: "artifact-1", sha256: hash },
          locator: "text",
        },
      },
    ]);
  });

  it("stamps an uploaded file's read time itself and keeps the saved one (reference-file 12-06)", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-06T07:48:17.000Z") });
    try {
      const { url: _url, ...page } = jd;
      const upload = { ...page, readAt: "2026-12-06T07:48:30.000Z" };
      const first = await fillRecruitingRoleArgs(prisma({ events: [] }), actor, context, {
        operation: "revise",
        sourceRefs: [upload],
        criteria: [],
      });
      expect((first.sourceRefs as { readAt: string }[])[0]?.readAt).toBe(
        "2026-12-06T07:48:17.000Z",
      );
      vi.setSystemTime(new Date("2026-12-06T07:50:30.000Z"));
      const db = prisma({ activeRoleId: "role-1", events: [] }) as unknown as {
        recruitingRole: { findFirst: () => Promise<unknown> };
        recruitingRoleRevision: { findUnique: () => Promise<unknown> };
      };
      db.recruitingRole.findFirst = async () => ({ currentRevisionId: "rev-2" });
      db.recruitingRoleRevision.findUnique = async () => ({
        sourceRefs: first.sourceRefs,
        criteria: [],
      });
      const again = await fillRecruitingRoleArgs(db as never, actor, context, {
        operation: "update",
        sourceRefs: [upload],
      });
      expect((again.sourceRefs as { id: string; readAt: string }[])[0]).toMatchObject({
        id: "jd",
        readAt: "2026-12-06T07:48:17.000Z",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a mistyped file id as the one real file the save cites (staging 2026-11-26, jd-upload-pdf)", async () => {
    const typo = {
      ...jd,
      id: "jd-2",
      anchor: { kind: "artifact", artifact: { artifactId: "artifact-f1", sha256: hash } },
    };
    const filled = await fillRecruitingRoleArgs(prisma(), actor, context, {
      operation: "revise",
      sourceRefs: [jd, typo],
      criteria: [],
    });
    expect(
      (filled.sourceRefs as { anchor: { artifact: { artifactId: string } } }[]).map(
        (source) => source.anchor.artifact.artifactId,
      ),
    ).toEqual(["artifact-1", "artifact-1"]);
  });

  it("acts on the conversation's role when the model mistypes its id", async () => {
    const args = { operation: "update", roleId: "d8399cf9-93e7-407f-b2a5-af4d7f4520da" };
    const filled = await fillRecruitingRoleArgs(
      prisma({ activeRoleId: "d8399cf9-93e7-409f-b2a5-af4d7f4520da" }),
      actor,
      context,
      args,
    );
    expect(filled.roleId).toBe("d8399cf9-93e7-409f-b2a5-af4d7f4520da");
  });

  it("cites the recruiter's message for an invented id and the JD for a JD fact", async () => {
    const brief = {
      searchFilters: [],
      questions: [],
      rules: [],
      fields: [
        {
          key: "salary",
          value: "$150k",
          origin: "user_instruction",
          state: "known",
          sourceRefIds: ["human-salary"],
        },
        {
          key: "location",
          value: "Atlanta",
          origin: "jd",
          state: "known",
          sourceRefIds: ["jd-location"],
        },
      ],
    };
    const filled = await fillRecruitingRoleArgs(
      prisma({ messages: [human("m2", "Atlanta onsite"), human("m1", "Budget is $150k")] }),
      actor,
      context,
      { operation: "revise", sourceRefs: [jd], criteria: [], brief },
    );
    const fields = (filled.brief as { fields: { sourceRefIds: string[] }[] }).fields;
    expect(fields.map((field) => field.sourceRefIds)).toEqual([["human-message:m1"], ["jd"]]);
  });

  it("adds the rule each criterion's priority implies when the brief leaves it out", async () => {
    const brief = { searchFilters: [], questions: [], fields: [], rules: [] };
    const filled = await fillRecruitingRoleArgs(prisma(), actor, context, {
      operation: "revise",
      sourceRefs: [jd],
      criteria: [criterion("years", "hard"), criterion("chinese", "preferred")],
      brief,
    });
    expect((filled.brief as { rules: unknown[] }).rules).toEqual([
      { criterionId: "years", origin: "jd", effect: "reject", sourceRefIds: ["jd"] },
      { criterionId: "chinese", origin: "jd", effect: "flag", sourceRefIds: ["jd"] },
    ]);
  });

  it("leaves reads, binds and references it cannot resolve unchanged", async () => {
    expect(await fillRecruitingRoleArgs(prisma(), actor, context, { operation: "read" })).toEqual({
      operation: "read",
    });
    const message = {
      id: "m",
      kind: "user_instruction",
      anchor: { kind: "message", messageId: "x" },
    };
    const args = { operation: "revise", sourceRefs: [message], criteria: [] };
    expect(await fillRecruitingRoleArgs(prisma({ events: [] }), actor, context, args)).toEqual(
      args,
    );
  });

  it("cites and rules a brief that leaves out every citation and rule", async () => {
    const filled = await fillRecruitingRoleArgs(
      prisma({ messages: [human("m2", "仅旧金山湾区"), human("m1", "不要求特定语言")] }),
      actor,
      context,
      {
        operation: "revise",
        sourceRefs: [jd],
        criteria: [criterion("sim", "hard")],
        brief: {
          fields: [
            {
              key: "language",
              value: "不要求特定语言",
              origin: "user_instruction",
              state: "known",
            },
            { key: "focus", value: "Simulation", origin: "jd", state: "known" },
            { key: "salary", value: null, origin: "jd", state: "missing" },
          ],
          searchFilters: [
            { id: "bay", statement: "仅旧金山湾区", mode: "include", origin: "user_instruction" },
          ],
        },
      },
    );
    const brief = filled.brief as Record<string, { sourceRefIds?: string[] }[]>;
    expect(brief.fields!.map((field) => field.sourceRefIds)).toEqual([
      ["human-message:m1"],
      ["jd"],
      [],
    ]);
    expect(brief.searchFilters![0]!.sourceRefIds).toEqual(["human-message:m2"]);
    expect(brief.rules).toEqual([
      { criterionId: "sim", origin: "jd", effect: "reject", sourceRefIds: ["jd"] },
    ]);
  });

  // 2026-10-26: roles with several page excerpts, or a JD pasted as a message, left JD facts uncited.
  it("cites the matching excerpt among several, and a pasted JD message, for an uncited JD fact", async () => {
    const title = { ...jd, id: "jd-title" };
    const duties = { ...jd, id: "jd-duties", quote: "Own sim-to-real evaluation" };
    const field = (value: string) => ({
      key: "core_duties",
      value,
      origin: "jd",
      state: "known",
      consequential: false,
      sourceRefIds: [],
    });
    const brief = (value: string) => ({ fields: [field(value)] });
    const paged = await fillRecruitingRoleArgs(prisma(), actor, context, {
      operation: "revise",
      sourceRefs: [title, duties],
      criteria: [],
      brief: brief("sim-to-real"),
    });
    expect(
      (paged.brief as { fields: { sourceRefIds: string[] }[] }).fields[0]!.sourceRefIds,
    ).toEqual(["jd-duties"]);
    const pasted = {
      id: "human-message:m1",
      kind: "original_material",
      quote: "Research Scientist, Simulation",
      anchor: { kind: "message", messageId: "m1" },
    };
    const typed = await fillRecruitingRoleArgs(prisma({ events: [] }), actor, context, {
      operation: "revise",
      sourceRefs: [pasted],
      criteria: [],
      brief: brief("Simulation research"),
    });
    expect(
      (typed.brief as { fields: { sourceRefIds: string[] }[] }).fields[0]!.sourceRefIds,
    ).toEqual(["human-message:m1"]);
  });

  // 2026-10-26: an update reused a saved source ID for a different quote and was rejected.
  it("gives a reused source ID on a different reference a fresh ID", async () => {
    const saved = { ...jd, id: "jd-quote-role", quote: "Build simulation" };
    const db = prisma({ activeRoleId: "role-1" }) as unknown as {
      recruitingRole: { findFirst: ReturnType<typeof vi.fn> };
      recruitingRoleRevision: { findUnique: ReturnType<typeof vi.fn> };
    };
    db.recruitingRole.findFirst.mockResolvedValue({ currentRevisionId: "rev-1" });
    const savedFilled = (
      await fillRecruitingRoleArgs(db as never, actor, context, {
        operation: "revise",
        sourceRefs: [saved],
        criteria: [],
      })
    ).sourceRefs as unknown[];
    db.recruitingRoleRevision.findUnique.mockResolvedValue({
      sourceRefs: savedFilled,
      criteria: [],
    });
    const other = { ...saved, quote: "Own sim-to-real evaluation" };
    const filled = await fillRecruitingRoleArgs(db as never, actor, context, {
      operation: "update",
      roleId: "role-1",
      criteria: {
        upsert: [criterion("ownership", "hard", [other]), criterion("sim", "hard", [saved])],
      },
    });
    const upsert = (
      filled.criteria as { upsert: { sourceRefs: { id: string; quote: string }[] }[] }
    ).upsert;
    expect(upsert.map((item) => item.sourceRefs[0]!.id)).toEqual([
      "jd-quote-role-2",
      "jd-quote-role",
    ]);
    expect(upsert[0]!.sourceRefs[0]!.quote).toBe(other.quote);
  });

  // 2026-10-26: an intake update asked a brief question about a field it had not defined.
  it("moves a question on a near-miss field key to that field and drops one on a missing field", async () => {
    const filled = await fillRecruitingRoleArgs(prisma(), actor, context, {
      operation: "revise",
      sourceRefs: [jd],
      criteria: [],
      brief: {
        fields: [
          { key: "location", value: null, origin: "jd", state: "missing", sourceRefIds: [] },
        ],
        questions: [
          { id: "q1", fieldKey: "Locations", question: "Where?", answeredBySourceRefId: null },
          { id: "q2", fieldKey: "salary_range", question: "Pay?", answeredBySourceRefId: null },
        ],
      },
    });
    expect((filled.brief as { questions: unknown[] }).questions).toEqual([
      { id: "q1", fieldKey: "location", question: "Where?", answeredBySourceRefId: null },
    ]);
  });
});
