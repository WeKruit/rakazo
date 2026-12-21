import { createHash } from "node:crypto";
import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { RecruitingCandidateSubsetResultSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { RecruiterSeen } from "@rakazo/domain/search";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeRecruitingCandidatesTool,
  peopleToShow,
  retainRecruitingWebMaterial,
} from "./candidates-tool.js";

const db = vi.hoisted(() => ({
  workspace: vi.fn(),
  roleId: vi.fn(),
  today: vi.fn(),
  contacts: vi.fn(),
  report: vi.fn(),
  material: vi.fn(),
  mailMaterials: vi.fn(),
  candidates: vi.fn(),
  sources: vi.fn(),
  round: vi.fn(),
  subsetPopulation: vi.fn(),
  marks: vi.fn(async () => [] as unknown[]),
  seen: vi.fn(async (): Promise<RecruiterSeen> => ({ latestRound: null, people: new Map() })),
  roleCriteria: vi.fn(async () => ({ revision: 1, criteria: [] as { priority: string; statement: string }[], preferences: [] as string[] })),
}));
vi.mock("../../candidate-mail-materials.js", () => ({ readCandidateMailMaterials: db.mailMaterials }));
const overview = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../roles/account.js", () => ({
  readRecruitingAccountView: overview.read,
  listRecruitingAccountContacts: db.contacts,
}));
const lookups = vi.hoisted(() => ({
  saved: vi.fn(async () => new Map()),
  searched: vi.fn(async () => new Map<string, Set<string>>()),
  jobs: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("../search/research.js", async (original) => ({
  ...(await original<object>()),
  lookedUpContacts: async () => ({
    emails: await lookups.saved(),
    searched: await lookups.searched(),
    jobs: await lookups.jobs(),
  }),
}));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  getRecruitingWorkspace: db.workspace,
  readRecruitingSubsetPopulation: db.subsetPopulation,
  getRecruitingWorkspaceRoleId: db.roleId,
  readRecruitingToday: db.today,
  recordRecruitingWebMaterial: db.material,
  listRecruitingCandidates: db.candidates,
  readRolePeople: async () => new Map(),
  listRecruitingCandidateSources: db.sources,
  readRecruitingCalibrationRound: db.round,
  readRecruitingRoleCriteria: db.roleCriteria,
  readRoleReport: db.report,
}));
vi.mock("@rakazo/domain/candidates", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/candidates")>()),
}));
vi.mock("@rakazo/domain/search", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/search")>()),
  readRecruitingResultsMarks: db.marks,
  readRecruiterSeen: db.seen,
}));

const contactReads = vi.hoisted(() => ({
  across: vi.fn(),
  records: vi.fn(async (_p: unknown, _a: unknown, input: { roleId: string }) => new Map<string, unknown>()),
}));
vi.mock("../../recruiting-tools.js", async (original) => ({
  ...(await original<object>()),
  resolveRecruitingContactAcrossRoles: contactReads.across,
}));
vi.mock("./candidate-record.js", async (original) => ({
  ...(await original<object>()),
  readCandidateRecords: contactReads.records,
}));

const actor: Actor = {
  spaceId: "space",
  userId: "owner",
  email: "owner@example.test",
  isDeploymentOwner: false,
};
const context: AdapterContext = {
  spaceId: actor.spaceId,
  userId: actor.userId,
  botId: "bot",
  runId: "run",
  operationId: "operation",
  traceId: "trace",
  signal: new AbortController().signal,
};
const contextArtifact = { artifactId: "context", sha256: "a".repeat(64) };
const trusted = { actor, runId: "run", threadId: "thread", botId: "bot" };
const textSource = {
  id: "resume",
  kind: "original_material",
  anchor: {
    kind: "artifact",
    artifact: { artifactId: "resume", sha256: "b".repeat(64) },
    locator: "resume.txt",
  },
  readState: "read",
  readAt: "2026-10-16T00:00:00.000Z",
  quote: " Engineer ",
  selection: { kind: "artifact_text", start: 0, end: 10 },
} as const;
const workspace = { role: { id: "role" }, revision: { id: "revision" } };

function fixture() {
  const run = {
    ...actor,
    id: "run",
    threadId: "thread",
    botId: "bot",
    bot: { spaceId: actor.spaceId, userId: actor.userId },
  };
  const rows = [contextArtifact, textSource.anchor.artifact].map((ref) => ({
    id: ref.artifactId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    hash: ref.sha256,
    storageKey: `storage:${ref.artifactId}`,
  }));
  const findRun = vi.fn(async () => run);
  const findArtifacts = vi.fn(async () => rows);
  const findSearches = vi.fn(async (): Promise<unknown[]> => []);
  const get = vi.fn<ArtifactStore["get"]>(async (id) => Buffer.from(`bytes:${id}`));
  const put = vi.fn<ArtifactStore["put"]>(async () => ({
    id: "stored-material",
    hash: "not-a-native-sha256",
  }));
  const prisma = {
    run: { findFirst: findRun },
    artifact: { findMany: findArtifacts },
    mcpServer: { findMany: vi.fn(async () => []) },
    recruitingCandidateOccurrence: { findMany: findSearches },
  } as unknown as PrismaClient;
  return {
    findSearches,
    deps: { prisma, artifacts: { get, put } as unknown as ArtifactStore },
    run,
    rows,
    findRun,
    findArtifacts,
    get,
    put,
  };
}

describe("native saved candidate reads", () => {
  it("keeps the saved role contact's address when there is no enrichment receipt", async () => {
    const f = fixture();
    db.candidates.mockResolvedValueOnce({
      roleId: "role", total: 1, nextCursor: null,
      items: [{ candidateKey: "candidate-saved", email: "saved@example.test" }],
    });
    const page = await executeRecruitingCandidatesTool(f.deps, trusted, { operation: "list", roleId: "role" }, context);
    expect(page).toMatchObject({items: [{candidateKey: "candidate-saved", email: "saved@example.test"}]});
  });
  it("returns full rows too large for one result as their identifying fields", async () => {
    const f = fixture();
    const report = "x".repeat(12_000);
    lookups.jobs.mockResolvedValueOnce(new Map([["c0", "lookup-in-progress"]]));
    lookups.saved.mockResolvedValueOnce(new Map([
      ["c1", [{ address: "learned@example.test", type: "work", status: "DELIVERABLE" }]],
    ]));
    db.candidates.mockResolvedValueOnce({
      roleId: "role", total: 6, nextCursor: null,
      items: Array.from({ length: 6 }, (_, i) => ({ candidateKey: `c${i}`, name: `P${i}`, report })),
    });
    const page = (await executeRecruitingCandidatesTool(f.deps, trusted, { operation: "list", roleId: "role" }, context)) as {
      items: Record<string, unknown>[]; detail?: string };
    expect(page.items).toEqual(Array.from({ length: 6 }, (_, i) => ({
      candidateKey: `c${i}`, name: `P${i}`,
      ...(i === 1 ? { email: "learned@example.test" } : { contactLookup: i === 0 ? "still_looking" : "not_looked_up" }),
    })));
    expect(page.detail).toMatch(/identifying fields only/);
    expect(JSON.stringify(page).length).toBeLessThan(40_000);
  });
  function sourceFixture() {
    const f = fixture();
    const snapshot = {
      request: [
        "__rakazoCatalogTool",
        "direct",
        {
          route: {
            connectorId: "mcp",
            resourceId: "saved-connection",
            resourceRevision: 1,
            toolName: "get_rows",
          },
          args: { task_id: "provider-task", cursor: "original-cursor" },
        },
      ],
      providerResult: {
        structuredContent: {
          rows: [
            {
              name: { value: "Selected Person", source_id: "profile" },
              concerns: { value: null, evidence: "No code supplied" },
              _sources: { profile: "https://example.test/selected" },
            },
            { name: { value: "Neighbor Person" } },
          ],
          next_cursor: null,
        },
      },
    };
    const bytes = Buffer.from(JSON.stringify(snapshot));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const source = {
      crmImports: [],
      providerTaskId: "provider-task",
      roleRevisionId: "old-revision",
      effectId: "source-effect",
      rowIndex: 0,
      artifactRef: { artifactId: "original-page", sha256: hash },
      requestCursor: "original-cursor",
      outputId: null,
      observedAt: "2026-10-17T00:00:00.000Z",
    };
    const page = {
      roleId: "role",
      candidateKey: "candidate-one",
      total: 3,
      nextCursor: "next-source",
      items: [source],
    };
    const findFirst = vi.fn(async () => ({
      id: "original-page",
      spaceId: actor.spaceId,
      userId: actor.userId,
      storageKey: "stored",
      botId: "bot",
      hash,
      size: bytes.length,
    }));
    Object.assign(f.deps.prisma.artifact, { findFirst });
    f.get.mockResolvedValue(bytes);
    db.sources.mockResolvedValue(page);
    return { ...f, source, page, findFirst };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    db.workspace.mockResolvedValue(workspace);
    // The candidate tool reads only the current role id; keep it in step with the snapshot mock.
    db.roleId.mockImplementation(
      async (...args: unknown[]) =>
        ((await db.workspace(...args)) as typeof workspace | null)?.role.id ?? null,
    );
  });

  it("distinguishes a Contacts index being built from an empty page or export", async () => {
    const f = fixture();
    const read = (exportFile = false) => executeRecruitingCandidatesTool(
      f.deps, trusted, { operation: "contacts", export: exportFile }, context,
    );
    const empty = { items: [], total: 0, nextCursor: null };
    db.contacts.mockResolvedValue({ ...empty, preparing: true });
    for (const result of [await read(), await read(true)]) {
      expect(result).toMatchObject({ operation: "contacts", preparing: true });
      expect(result).not.toHaveProperty("total");
      expect(result).not.toHaveProperty("csv");
    }
    db.contacts.mockResolvedValue(empty);
    expect(await read()).toMatchObject({ ...empty, operation: "contacts" });
    expect(await read(true)).toMatchObject({ exported: 0, csv: expect.any(String) });
  });

  it("reads Today in the active role and accepts a named role from the account", async () => {
    const f = fixture();
    const read = (roleId?: string, replyCursor?: string) => executeRecruitingCandidatesTool(
      f.deps, trusted, { operation: "today", roleId, replyCursor }, context,
    );
    const today = { now: [{ kind: "reply", providerMessageId: "reply-51" }] };
    db.today.mockResolvedValue(today);
    expect(await read()).toEqual(today);
    expect(db.today).toHaveBeenCalledWith(f.deps.prisma, actor, { roleId: "role" });
    await expect(read("selected")).rejects.toThrow();
    expect(db.today).toHaveBeenCalledTimes(1);
    db.roleId.mockResolvedValueOnce(null);
    expect(await read("selected", "next")).toEqual(today);
    expect(db.today).toHaveBeenLastCalledWith(f.deps.prisma, actor, { roleId: "selected", replyCursor: "next" });
  });

  it("opens a saved role reply with its original reference even when there is no published subset", async () => {
    db.roleId.mockResolvedValue(null);
    const original = {
      references: { roleId: "named", roleRevisionId: "v", threadId: "source-thread",
        groupId: "role-group", replyMessageId: "actual-message" },
      latestRoleReply: { messageId: "actual-message", text: "The role's original answer." },
    };
    db.report.mockResolvedValueOnce(original).mockResolvedValueOnce(null);
    const f = fixture();
    const read = () => executeRecruitingCandidatesTool(
      f.deps, trusted, { operation: "latest_report", roleId: "named" }, context,
    );
    expect(await read()).toEqual({ operation: "latest_report", original });
    expect(await read()).toEqual({ operation: "latest_report", original: null });
    expect(db.candidates).not.toHaveBeenCalled();
  });

  it("reads candidates with the current role id instead of the full role snapshot", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce("role");
    db.candidates.mockResolvedValue({ roleId: "role", items: [], total: 0, nextCursor: null });
    await executeRecruitingCandidatesTool(f.deps, trusted, { operation: "list" }, context);
    expect(db.roleId).toHaveBeenCalledWith(f.deps.prisma, actor, { threadId: "thread" });
    expect(db.workspace).not.toHaveBeenCalled();
    expect(db.candidates).toHaveBeenCalledWith(f.deps.prisma, actor, { roleId: "role", limit: 6 });
  });

  describe("evidence subset", () => {
    const people = Array.from({ length: 10 }, (_, i) => ({
      candidateKey: `person-${i + 1}`,
      name: `Person ${i + 1}`,
    }));
    const matchedKeys = people.slice(0, 8).map((person) => person.candidateKey);
    const otherKeys = people.slice(8).map((person) => person.candidateKey);
    const selection = {
      operation: "subset",
      criterion: "documented production upgrades",
      roleId: "role",
      roleRevisionId: "revision",
      round: 1,
      matchedKeys,
      otherKeys,
    };
    beforeEach(() => {
      db.subsetPopulation.mockResolvedValue(people);
    });
    it("counts the eight distinct selected people from the same round and revision", async () => {
      const f = fixture();
      const receipt = await executeRecruitingCandidatesTool(
        f.deps,
        trusted,
        {
          ...selection,
          matchedKeys: [...matchedKeys, matchedKeys[0]],
          otherKeys: [...otherKeys, otherKeys[0]],
        },
        context,
      );
      expect(RecruitingCandidateSubsetResultSchema.parse(receipt)).toMatchObject({
        roleId: "role",
        roleRevisionId: "revision",
        round: 1,
        criterion: selection.criterion,
        members: people.slice(0, 8),
        otherReviewed: people.slice(8),
        count: 8,
        complete: true,
        populationCount: 10,
        unresolvedKeys: [],
      });
      expect(db.subsetPopulation).toHaveBeenCalledWith(f.deps.prisma, actor, {
        roleId: "role",
        roleRevisionId: "revision",
        round: 1,
      });
    });
    it("returns unread people and withholds the final count, including on a role-wide question", async () => {
      const { round: _round, ...roleSelection } = selection;
      const result = await executeRecruitingCandidatesTool(
        fixture().deps,
        trusted,
        {
          ...roleSelection,
          otherKeys: [otherKeys[0]],
        },
        context,
      );
      expect(result).toMatchObject({
        members: people.slice(0, 8),
        otherReviewed: [people[8]],
        count: null,
        complete: false,
        populationCount: 10,
        unresolvedKeys: [otherKeys[1]],
      });
      expect(result).not.toHaveProperty("round");
    });
    it("can report zero when every reviewed record lacks the requested evidence", async () => {
      const result = await executeRecruitingCandidatesTool(
        fixture().deps,
        trusted,
        {
          ...selection,
          matchedKeys: [],
          otherKeys: people.map((p) => p.candidateKey),
        },
        context,
      );
      expect(result).toMatchObject({
        count: 0,
        complete: true,
        members: [],
        otherReviewed: people,
        unresolvedKeys: [],
      });
    });
    it("can read an explicitly selected role from the account conversation", async () => {
      db.roleId.mockResolvedValueOnce(null);
      const result = await executeRecruitingCandidatesTool(
        fixture().deps,
        trusted,
        selection,
        context,
      );
      expect(result).toMatchObject({ count: 8, roleId: selection.roleId });
    });
    it.each([
      { matchedKeys: ["foreign"] },
      { matchedKeys: [otherKeys[0]] },
      { roleId: "another-role" },
    ])("rejects foreign, conflicting or mis-scoped selections", async (override) => {
      await expect(
        executeRecruitingCandidatesTool(
          fixture().deps,
          trusted,
          { ...selection, ...override },
          context,
        ),
      ).rejects.toThrow();
    });
  });

  it("marks each listed person with what the recruiter already saw of them", async () => {
    // Staging 11-14: lists, rounds and replies each guessed who was already shown, and a pool page
    // brought back people from round one and people the recruiter had turned down.
    const f = fixture();
    db.roleId.mockResolvedValueOnce("role");
    db.candidates.mockResolvedValue({
      roleId: "role",
      items: [
        { candidateKey: "shown" },
        { candidateKey: "rejected" },
        { candidateKey: "fresh" },
        { candidateKey: "found" },
      ],
      total: 4,
      nextCursor: null,
    });
    db.seen.mockResolvedValueOnce({
      latestRound: {
        round: 1,
        recordedAt: new Date("2026-11-14T03:00:00Z"),
        people: 10,
        accepted: false,
      },
      people: new Map([
        ["shown", { round: 1, seenBeforeLatestRound: true }],
        ["rejected", { round: 1, seenBeforeLatestRound: true, verdict: "not_fit" }],
        ["fresh", { seenBeforeLatestRound: false }],
        ["found", { seenBeforeLatestRound: true }],
      ]),
    });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list" },
      context,
    );
    expect(db.seen).toHaveBeenCalledWith(f.deps.prisma, actor, {
      roleId: "role",
      candidateKeys: ["shown", "rejected", "fresh", "found"],
    });
    expect(result).toMatchObject({
      latestRound: { round: 1, people: 10, accepted: false },
      items: [
        { candidateKey: "shown", shownInRound: 1, alreadySeen: "shown in round 1" },
        {
          candidateKey: "rejected",
          shownInRound: 1,
          alreadySeen: "shown in round 1",
          recruiterVerdict: "not_fit",
        },
        { candidateKey: "fresh" },
        // Staging 11-15: a person found before round 1 but never shown was called "in the first ten".
        {
          candidateKey: "found",
          alreadySeen: "found before round 1 and never shown in a round: not a repeat of any round",
        },
      ],
    });
    expect((result as { items: object[] }).items[3]).not.toHaveProperty("shownInRound");
    expect((result as { items: object[] }).items[2]).not.toHaveProperty("alreadySeen");
  });

  // Staging 2d92e0d2 and branch plays 11-25: the brief list took its grade from the ranking, which
  // only the default sort carries and which a brief change marks outdated, so the lead's
  // `sort:"tier", brief:true` read returned no grade for anyone it had already had checked.
  it("delivers the original fetched with a brief candidate page without recalculating it", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce(null);
    const originalRoleReport = { references: { roleId: "named", roleRevisionId: "rev", replyMessageId: "message",
      threadId: "thread", groupId: "group", roleChatLinks: { latestReply: "/app/g/group?m=message" } },
      latestRoleReply: { messageId: "message", text: "The role's own report." } };
    db.candidates.mockResolvedValueOnce({ roleId: "named", roleRevisionId: "rev", items: [], total: 0,
      nextCursor: null, reportReferences: originalRoleReport.references, originalRoleReport });
    db.seen.mockResolvedValueOnce({ latestRound: null, people: new Map() });
    const result = await executeRecruitingCandidatesTool(f.deps, trusted,
      { operation: "list", roleId: "named", brief: true }, context);
    expect(result).toMatchObject({ originalRoleReport });
    expect(db.candidates).toHaveBeenCalledWith(f.deps.prisma, actor, { roleId: "named", limit: 200 }, undefined, true);
  });

  // Round AR PM: a 20-row full list came to 107,699 characters, over the model's tool-result limit,
  // so the role saw only a saved-file notice and could not name the people it was asked to post.
  it("pages full rows a few at a time so a list fits in one tool result", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce(null);
    db.candidates.mockResolvedValueOnce({ roleId: "named", roleRevisionId: "rev", items: [], total: 0, nextCursor: null });
    await executeRecruitingCandidatesTool(f.deps, trusted,
      { operation: "list", roleId: "named", state: "ineligible", limit: 20 }, context);
    expect(db.candidates.mock.calls[0]![2]).toMatchObject({ roleId: "named", limit: 6 });
  });

  // ref-12: Kruit described another role's criteria from memory and named a replaced comparison.
  it("gives a list read from outside the role that role's saved requirements", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce(null);
    const roleCriteria = { revision: 4, criteria: [{ priority: "hard", statement: "Operated distributed storage in production" }],
      preferences: ["Checksum scrubbing for silent corruption"] };
    db.roleCriteria.mockResolvedValueOnce(roleCriteria);
    db.candidates.mockResolvedValueOnce({ roleId: "named", roleRevisionId: "rev", items: [], total: 0, nextCursor: null });
    db.seen.mockResolvedValueOnce({ latestRound: null, people: new Map() });
    const result = await executeRecruitingCandidatesTool(f.deps, trusted,
      { operation: "list", roleId: "named", brief: true }, context);
    expect(result).toMatchObject({ roleCriteria });
    expect(db.roleCriteria).toHaveBeenCalledWith(f.deps.prisma, actor, "named");
  });

  it("returns only proven Exa grades in the brief list, including score, reason and source", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce("role");
    db.candidates.mockResolvedValueOnce({
      roleId: "role",
      items: [
        { candidateKey: "a", name: "A", match: { rank: null, tier: "Strong", score: 90 } },
        {
          candidateKey: "b",
          name: "B",
          company: "Example",
          shortlisted: true,
          qualification: { state: "pending", reason: "Awaiting sourced evidence for the current requirements." },
          ranking: {
            source: "exa",
            state: "current",
            grade: "Promising",
            score: 70,
            reason: "Confirmed duties",
            providerEffectId: "native-receipt",
          },
          match: { rank: null, tier: "Promising", score: 70 },
        },
        { candidateKey: "c", name: "C", match: { rank: null, tier: null, score: null } },
      ],
      total: 3,
      nextCursor: null,
    });
    db.seen.mockResolvedValueOnce({ latestRound: null, people: new Map() });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list", sort: "tier", brief: true },
      context,
    );
    expect(result).toMatchObject({
      matchingPopulation: { people: 3, shortlisted: 1, currentCompanies: [{ company: null, people: 2 }, { company: "Example", people: 1 }] },
      items: [
        { candidateKey: "a", grade: null },
        {
          candidateKey: "b",
          currentCompany: "Example",
          shortlisted: true,
          grade: "Promising",
          score: 70,
          gradeReason: "Confirmed duties",
          gradeSourceEffectId: "native-receipt",
          qualification: "pending",
        },
        { candidateKey: "c", grade: null },
      ],
    });
  });

  // Staging 11-15: "shown in round 2" on the latest round's own people read as nine repeats.
  it("says the latest round's people are in it, not repeats", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce("role");
    db.candidates.mockResolvedValueOnce({
      roleId: "role",
      items: [{ candidateKey: "first" }, { candidateKey: "latest" }],
      total: 2,
      nextCursor: null,
    });
    db.seen.mockResolvedValueOnce({
      latestRound: { round: 2, recordedAt: new Date(), people: 10, accepted: false },
      people: new Map([
        ["first", { round: 1, seenBeforeLatestRound: true }],
        ["latest", { round: 2, seenBeforeLatestRound: false }],
      ]),
    });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list" },
      context,
    );
    expect(result).toMatchObject({
      items: [
        { candidateKey: "first", shownInRound: 1, alreadySeen: "shown in round 1" },
        {
          candidateKey: "latest",
          shownInRound: 2,
          alreadySeen: "in round 2, the latest round, and in no earlier round: not a repeat",
        },
      ],
    });
  });

  it("reads a named role's round from the global conversation", async () => {
    // Staging 11-14: global Kruit was told to read the round with the roleId, the schema refused
    // the key, and it listed the newest saved people instead of the round as the new ten.
    const f = fixture();
    db.roleId.mockResolvedValueOnce(null);
    const round = { round: 2, candidates: [{ candidateKey: "c1" }] };
    db.round.mockResolvedValue({ roleId: "role-named", round });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "round", roleId: "role-named" },
      context,
    );
    expect(db.round).toHaveBeenCalledWith(f.deps.prisma, actor, {
      threadId: "thread",
      roleId: "role-named",
    });
    expect(result).toMatchObject({ status: "found", round });
  });

  it("gives the link that opens the role's Results with the round", async () => {
    // fosp x5 11-20: asked to open Results and see the marks, Kruit had no link to give and
    // wrote an HTML file instead.
    const f = fixture();
    const findFirst = vi.fn(async () => ({ sourceThread: { groupId: "group-role" } }));
    Object.assign(f.deps.prisma, { recruitingRole: { findFirst } });
    db.round.mockResolvedValue({ roleId: "role-named", round: { round: 1, candidates: [] } });
    const result = await executeRecruitingCandidatesTool(
      { ...f.deps, webOrigin: "https://app.example.test" },
      trusted,
      { operation: "round", roleId: "role-named" },
      context,
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "role-named" } }),
    );
    expect(result).toMatchObject({
      resultsPage: "https://app.example.test/app/g/group-role?view=results",
    });
  });

  it("says which mark Results shows for each person in the round", async () => {
    // fosp x5 11-20: Kruit read an empty decision as unmarked, but Results shows the recruiter's
    // "not a fit" as passed.
    const f = fixture();
    const candidates = [
      { candidateKey: "turned-down", recruiterVerdict: "not_fit" },
      { candidateKey: "held", decision: "hold", recruiterVerdict: "not_fit" },
      { candidateKey: "new" },
    ];
    db.round.mockResolvedValue({ roleId: "role-named", round: { round: 1, candidates } });
    const result = (await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "round", roleId: "role-named" },
      context,
    )) as { round: { candidates: Array<{ onResults?: string }> } };
    expect(result.round.candidates.map((person) => person.onResults)).toEqual([
      "not a fit",
      "on hold",
      undefined,
    ]);
  });

  it("says with the round that it repeats no one and what the recruiter said about the last one", async () => {
    // Staging 11-15: global Kruit called two round-1 people repeats in round 2, and could not find
    // the feedback the recruiter gave in the role's chat.
    const f = fixture();
    const findRounds = vi.fn(async () => [
      { round: 1, createdAt: new Date("2026-11-15T02:04:00Z") },
    ]);
    const findEffects = vi.fn(async () => [
      {
        request: {
          target: "candidate",
          fit: "not_fit",
          intent: { quote: "garrett is a software engineer, not data eng" },
        },
      },
    ]);
    Object.assign(f.deps.prisma, {
      recruitingCalibrationRound: { findMany: findRounds },
      externalEffect: { findMany: findEffects },
    });
    db.roleId.mockResolvedValueOnce(null);
    const round = {
      round: 2,
      createdAt: "2026-11-15T02:07:00.000Z",
      candidates: [{ candidateKey: "c1" }],
    };
    db.round.mockResolvedValue({ roleId: "role-named", round });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "round", roleId: "role-named" },
      context,
    );
    expect(result).toMatchObject({
      status: "found",
      round: {
        round: 2,
        repeats: expect.stringContaining("none"),
        feedbackBeforeThisRound: [
          { said: "garrett is a software engineer, not data eng", fit: "not_fit" },
        ],
      },
    });
  });

  it("says who Results marks on the role, whichever round is read", async () => {
    // fosp x5 11-20 (1ae3a9c3): asked about round 1's turned-down people, Kruit read round 2.
    const f = fixture();
    db.roleId.mockResolvedValueOnce(null);
    db.round.mockResolvedValue({
      roleId: "role-named",
      round: {
        round: 2,
        createdAt: "2026-11-20T20:52:00.000Z",
        candidates: [{ candidateKey: "c9" }],
      },
    });
    db.marks.mockResolvedValueOnce([
      { candidateKey: "c3", name: "Person C", round: 1, mark: "not a fit" },
      { candidateKey: "c4", name: null, mark: "on hold" },
    ]);
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "round", roleId: "role-named" },
      context,
    );
    expect(result).toMatchObject({
      status: "found",
      markedOnResults: ["Person C (round 1): not a fit", "c4: on hold"],
    });
    expect(db.marks).toHaveBeenCalledWith(f.deps.prisma, actor, { roleId: "role-named" });
  });

  it.each([
    ["list", "succeeded"],
    ["list", "error"],
    ["sources", "succeeded"],
    ["sources", "error"],
  ] as const)("logs only settled safe read metadata for %s/%s", async (operation, outcome) => {
    const previousLogger = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "candidate-read-check", sinks: [sink] }));
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try {
      const f = fixture();
      const failure = new Error("private candidate URL and database diagnostic");
      const page = {
        candidateKey: "private-candidate",
        items: operation === "list" ? [{ candidateKey: "private result" }] : [],
      };
      let entered!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let resolveRead!: (value: unknown) => void;
      let rejectRead!: (error: Error) => void;
      const result = new Promise((resolve, reject) => {
        resolveRead = resolve;
        rejectRead = reject;
      });
      const reader = operation === "list" ? db.candidates : db.sources;
      reader.mockImplementation(() => {
        entered();
        return result;
      });
      const paging = outcome === "succeeded" ? { limit: 2, cursor: "private-cursor" } : {};
      const pending = executeRecruitingCandidatesTool(
        f.deps,
        trusted,
        operation === "list"
          ? { operation, query: "private query https://example.test/profile", ...paging }
          : { operation, candidateKey: "private-candidate", ...paging },
        context,
      );
      await reading;
      expect(sink.events).toHaveLength(0);
      clock = 17.6;
      if (outcome === "succeeded") {
        resolveRead(page);
        expect(await pending).toMatchObject(page);
      } else {
        rejectRead(failure);
        await expect(pending).rejects.toBe(failure);
      }
      expect(sink.events).toEqual([
        {
          timestamp: expect.any(String),
          level: "info",
          message: "recruiting.candidates.read.timing",
          "service.name": "candidate-read-check",
          operation,
          limit: paging.limit ?? null,
          hasCursor: paging.cursor !== undefined,
          durationMs: 18,
          authorizeMs: 0,
          queryMs: outcome === "succeeded" ? 18 : null,
          reportReadMs: operation === "sources" && outcome === "succeeded" ? 0 : null,
          itemCount: outcome === "succeeded" ? page.items.length : null,
          outcome,
        },
      ]);
    } finally {
      now.mockRestore();
      installLogger(previousLogger);
    }
  });

  it.each(["Example Candidate", "https://www.linkedin.com/in/example-candidate"])(
    "passes %s to the existing current-role list without choosing a match or changing totals",
    async (query) => {
      const f = fixture();
      const page = {
        roleId: "role",
        items: [
          { candidateKey: "candidate-one", name: "Example Candidate" },
          { candidateKey: "candidate-two", name: "Example Candidate" },
        ],
        total: 7,
        nextCursor: "next-page",
      };
      db.candidates.mockResolvedValue(page);
      const result = await executeRecruitingCandidatesTool(
        f.deps,
        trusted,
        // Branch a2d787f8: show (whether Kruit posts the page) reached the saved-people read,
        // which refused it, and Kruit told the recruiter it would drop the parameter.
        { operation: "list", query, limit: 2, cursor: "opaque+/=", show: true },
        context,
      );
      expect(result).toEqual({
        ...page,
        items: page.items.map((item) => ({ ...item, contactLookup: "not_looked_up" })),
        people: expect.any(Object),
      });
      expect(db.workspace).toHaveBeenCalledWith(f.deps.prisma, actor, { threadId: "thread" });
      expect(db.candidates).toHaveBeenCalledWith(f.deps.prisma, actor, {
        roleId: "role",
        query,
        limit: 2,
        cursor: "opaque+/=",
      });
      expect(db.sources).not.toHaveBeenCalled();
      expect(f.findArtifacts).not.toHaveBeenCalled();
      expect(f.get).not.toHaveBeenCalled();
      expect(f.put).not.toHaveBeenCalled();
      expect(db.material).not.toHaveBeenCalled();
    },
  );

  it("reads the current résumé from the same role profile as the recruiter for one named person", async () => {
    const f = fixture();
    const person = { candidateKey: "linkedin:one", name: "One", resumeUrl: null };
    const page = { roleId: "role", items: [person], total: 1, nextCursor: null };
    const source = { kind: "url", url: "https://resume.example.test/submitted" };
    const resume = { category: "resume", currentResume: true, source, materialReceiptId: "receipt",
      sourceId: "mailbox", providerMessageId: "letter" };
    db.mailMaterials.mockResolvedValue({ status: "available", items: [
      { ...resume, currentResume: false, source: { kind: "url", url: "https://resume.example.test/old" } }, resume,
    ] });
    const read = (args = {}) => executeRecruitingCandidatesTool(f.deps, trusted, {
      operation: "list", query: "One", limit: 1, ...args,
    }, context);
    db.candidates.mockResolvedValue(page);
    expect(await read()).toMatchObject({ items: [{
      candidateKey: person.candidateKey, resumeUrl: null, roleCandidateProfile: {
        materialsStatus: "available", currentResume: { source, materialReceiptId: "receipt", providerMessageId: "letter" },
      },
    }] });
    expect(db.mailMaterials).toHaveBeenCalledWith(f.deps.prisma, actor, {
      roleId: "role", candidateKeys: ["sourced:linkedin:one"],
    });
    db.mailMaterials.mockClear();
    db.candidates.mockResolvedValue({ ...page, total: 2, nextCursor: "another" });
    expect(await read()).not.toHaveProperty("items.0.roleCandidateProfile");
    db.candidates.mockResolvedValue(page);
    expect(await read({ query: undefined })).not.toHaveProperty("items.0.roleCandidateProfile");
    db.roleId.mockResolvedValueOnce(null);
    expect(await read({ roleId: "role" })).not.toHaveProperty("items.0.roleCandidateProfile");
    expect(db.mailMaterials).not.toHaveBeenCalled();
  });

  it("tells the agent to list without the query when a filtered list matches no one", async () => {
    const f = fixture();
    db.candidates.mockResolvedValue({ roleId: "role", items: [], total: 0, nextCursor: null });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list", query: "Data Engineer 6", limit: 3 },
      context,
    );
    expect(result).toMatchObject({
      items: [],
      next: "No saved person matched this query.",
    });
  });

  it("shows each listed person's email saved by an earlier contact lookup", async () => {
    const f = fixture();
    const linkedinUrl = "https://www.linkedin.com/in/example-person";
    db.candidates.mockResolvedValue({
      roleId: "role",
      items: [
        { candidateKey: "candidate-one", name: "Example Person", linkedinUrl },
        { candidateKey: "candidate-two", name: "Other Person" },
        { candidateKey: "candidate-three", name: "Third Person" },
      ],
      total: 3,
      nextCursor: null,
    });
    lookups.saved.mockResolvedValueOnce(
      new Map([
        [
          "linkedin:/in/example-person",
          [
            {
              address: "maybe@example.test",
              type: "personal",
              status: "CATCH_ALL",
              provider: "fullenrich",
            },
            {
              address: "person@example.test",
              type: "work",
              status: "DELIVERABLE",
              provider: "fullenrich",
            },
          ],
        ],
      ]),
    );
    // Simulated 11-16 on 245ab70b (team-has-no-email, 2/10): "who has no email" had only a
    // missing field to go on, so the team guessed the wrong person.
    lookups.searched.mockResolvedValueOnce(new Map([["candidate-two", new Set(["fullenrich"])]]));
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list" },
      context,
    );
    expect(result).toMatchObject({
      items: [
        { candidateKey: "candidate-one", email: "person@example.test", contactLookup: { address: "person@example.test", type: "work" } },
        { candidateKey: "candidate-two", contactLookup: "none_found" },
        { candidateKey: "candidate-three", contactLookup: "not_looked_up" },
      ],
    });
  });

  it("returns verified selected source reports with unchanged references and pagination", async () => {
    const f = sourceFixture();
    f.page.items.push({ ...f.source });
    const result = await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      {
        operation: "sources",
        candidateKey: "candidate-one",
        cursor: "original-cursor",
        limit: 1,
      },
      context,
    );
    expect(result).toMatchObject({
      ...f.page,
      items: f.page.items.map((source) => ({
        ...source,
        report: {
          fields: [
            {
              label: "Name",
              value: "Selected Person",
              sourceUrls: ["https://example.test/selected"],
            },
            { label: "Concerns", value: null, evidence: "No code supplied", sourceUrls: [] },
          ],
          sourceUrls: ["https://example.test/selected"],
        },
      })),
    });
    expect(JSON.stringify(result)).not.toContain("Neighbor Person");
    expect(f.page.items.every((source) => !("report" in source))).toBe(true);
    expect(db.sources).toHaveBeenCalledWith(f.deps.prisma, actor, {
      roleId: "role",
      candidateKey: "candidate-one",
      cursor: "original-cursor",
      limit: 1,
    });
    expect(db.candidates).not.toHaveBeenCalled();
    expect(f.findFirst).toHaveBeenCalledWith({
      where: { id: "original-page", spaceId: actor.spaceId, userId: actor.userId },
    });
    expect(f.get).toHaveBeenCalledOnce();
  });

  it.each(["artifact-store", "actor", "hash", "bytes", "row", "cursor"])(
    "fails the native read instead of returning metadata-only evidence at the %s boundary",
    async (boundary) => {
      const f = sourceFixture();
      if (boundary === "artifact-store") f.deps.artifacts = undefined as never;
      if (boundary === "actor") f.findFirst.mockResolvedValue(null as never);
      if (boundary === "hash") f.source.artifactRef.sha256 = "0".repeat(64);
      if (boundary === "bytes") f.get.mockResolvedValue(Buffer.from("changed"));
      if (boundary === "row") f.source.rowIndex = 99;
      if (boundary === "cursor") f.source.requestCursor = "different-cursor";
      await expect(
        executeRecruitingCandidatesTool(
          f.deps,
          trusted,
          { operation: "sources", candidateKey: "candidate-one", limit: 1 },
          context,
        ),
      ).rejects.toThrow("Resource not found");
      if (["artifact-store", "actor"].includes(boundary)) expect(f.get).not.toHaveBeenCalled();
    },
  );

  it.each(["list", "sources"])(
    "reports no current role for %s with the open roles to name, without inventing a page",
    async (operation) => {
      const f = fixture();
      const roles = [{ id: "role-1", title: "Data engineer" }];
      const findRoles = vi.fn(async () => roles);
      (f.deps.prisma as unknown as { recruitingRole: unknown }).recruitingRole = {
        findMany: findRoles,
      };
      db.workspace.mockResolvedValue(null);
      expect(
        await executeRecruitingCandidatesTool(
          f.deps,
          trusted,
          operation === "list" ? { operation } : { operation, candidateKey: "candidate-one" },
          context,
        ),
      ).toEqual({
        status: "no_current_role",
        roles,
      });
      // Only the caller's own open roles.
      expect(findRoles).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: actor.userId,
            spaceId: actor.spaceId,
            archivedAt: null,
          }),
        }),
      );
      expect(db.candidates).not.toHaveBeenCalled();
      expect(db.sources).not.toHaveBeenCalled();
    },
  );

  it.each([
    { context: { userId: "foreign" } },
    { context: { spaceId: "foreign" } },
    { context: { runId: "foreign" } },
    { context: { botId: "foreign" } },
    { run: { userId: "foreign" } },
    { run: { spaceId: "foreign" } },
    { run: { threadId: "foreign" } },
    { run: { botId: "foreign" } },
    { run: { bot: { spaceId: "space", userId: "foreign" } } },
  ])("denies foreign run context before listing: %j", async (changed) => {
    const f = fixture();
    Object.assign(f.run, changed.run);
    await expect(
      executeRecruitingCandidatesTool(
        f.deps,
        trusted,
        { operation: "list" },
        {
          ...context,
          ...changed.context,
        },
      ),
    ).rejects.toThrow("Resource not found");
    expect(db.workspace).not.toHaveBeenCalled();
    expect(db.candidates).not.toHaveBeenCalled();
    expect(db.sources).not.toHaveBeenCalled();
  });

  it("preserves current-role and candidate ownership denials from the existing readers", async () => {
    const f = fixture();
    db.workspace.mockRejectedValueOnce(new Error("current role denied"));
    await expect(
      executeRecruitingCandidatesTool(f.deps, trusted, { operation: "list" }, context),
    ).rejects.toThrow("current role denied");
    expect(db.candidates).not.toHaveBeenCalled();
    db.sources.mockRejectedValueOnce(new Error("candidate denied"));
    await expect(
      executeRecruitingCandidatesTool(
        f.deps,
        trusted,
        {
          operation: "sources",
          candidateKey: "foreign",
        },
        context,
      ),
    ).rejects.toThrow("candidate denied");
    expect(f.get).not.toHaveBeenCalled();
  });

  it.each([{ actor: { userId: "foreign" } }, { shortlisted: true }])(
    "rejects model scope or mutation fields before any read: %j",
    async (extra) => {
      const f = fixture();
      await expect(
        executeRecruitingCandidatesTool(
          f.deps,
          trusted,
          {
            operation: "list",
            ...extra,
          },
          context,
        ),
      ).rejects.toThrow();
      expect(f.findRun).not.toHaveBeenCalled();
      expect(db.workspace).not.toHaveBeenCalled();
      expect(db.candidates).not.toHaveBeenCalled();
    },
  );
});

const material = {
  url: "https://example.test/profile",
  title: "Profile",
  text: " Exact fetched résumé text 😀 ",
  truncated: true,
};
const materialPayload = {
  reader: "web_fetch",
  artifact: { artifactId: "material", sha256: "d".repeat(64) },
  url: material.url,
  readAt: "2026-10-16T00:00:00.000Z",
};

describe("native recruiting web material", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.material.mockResolvedValue({
      artifact: { id: "material", hash: materialPayload.artifact.sha256 },
      event: { payload: materialPayload },
      created: true,
    });
  });

  it("retains actual text and truncation in canonical bytes and returns native source receipt", async () => {
    const f = fixture();
    const result = await retainRecruitingWebMaterial(f.deps, trusted, material, context);
    const upload = f.put.mock.calls[0]![0];
    expect(JSON.parse(Buffer.from(upload.bytes).toString("utf8"))).toEqual(material);
    const hash = createHash("sha256").update(upload.bytes).digest("hex");
    expect(upload).toEqual({
      name: `recruiting-material-${hash}.json`,
      mimeType: "application/json",
      bytes: expect.any(Uint8Array),
    });
    expect(f.put.mock.calls[0]?.[1]).toBe(context);
    const { actor: _actor, ...readerContext } = trusted;
    expect(db.material).toHaveBeenCalledWith(f.deps.prisma, actor, readerContext, {
      artifact: {
        name: upload.name,
        mimeType: "application/json",
        size: upload.bytes.byteLength,
        hash,
        storageKey: "stored-material",
        clientNonce: `recruiting-material:run:${hash}`,
      },
      reader: "web_fetch",
      url: material.url,
      readAt: expect.any(String),
    });
    expect(result).toEqual({
      artifact: materialPayload.artifact,
      url: material.url,
      readAt: materialPayload.readAt,
    });
    expect(f.get).not.toHaveBeenCalled();
  });

  it("keeps empty extracted text without a read claim or retained artifact", async () => {
    const f = fixture();
    expect(
      await retainRecruitingWebMaterial(f.deps, trusted, { ...material, text: " \n\t" }, context),
    ).toBeUndefined();
    expect(f.put).not.toHaveBeenCalled();
    expect(db.material).not.toHaveBeenCalled();
  });

  it("reuses the first native read time and nonce for exactly repeated fetched bytes", async () => {
    const f = fixture();
    const first = await retainRecruitingWebMaterial(f.deps, trusted, material, context);
    db.material.mockResolvedValue({ event: { payload: materialPayload }, created: false });
    const repeated = await retainRecruitingWebMaterial(f.deps, trusted, { ...material }, context);
    expect(repeated).toEqual(first);
    expect(db.material.mock.calls[1]?.[3].artifact.clientNonce).toBe(
      db.material.mock.calls[0]?.[3].artifact.clientNonce,
    );
  });

  it("rejects a foreign adapter context before upload or source recording", async () => {
    const f = fixture();
    await expect(
      retainRecruitingWebMaterial(f.deps, trusted, material, { ...context, userId: "other" }),
    ).rejects.toThrow();
    expect(f.findRun).not.toHaveBeenCalled();
    expect(f.put).not.toHaveBeenCalled();
    expect(db.material).not.toHaveBeenCalled();
  });

  it("does not publish a read claim when retaining bytes fails", async () => {
    const f = fixture();
    const failure = new Error("Storage unavailable");
    f.put.mockRejectedValue(failure);
    await expect(retainRecruitingWebMaterial(f.deps, trusted, material, context)).rejects.toBe(
      failure,
    );
    expect(db.material).not.toHaveBeenCalled();
  });

  it("propagates native receipt failure without deleting a possibly reused blob", async () => {
    const f = fixture();
    const failure = new Error("Stale lease");
    db.material.mockRejectedValue(failure);
    await expect(retainRecruitingWebMaterial(f.deps, trusted, material, context)).rejects.toBe(
      failure,
    );
    expect(f.put).toHaveBeenCalledOnce();
  });
});

describe("native cross-role recruiting reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.roleId.mockResolvedValue(null);
    overview.read.mockResolvedValue({
      roles: [{ id: "role", title: "Engineer" }],
      items: [],
      nextCursor: null,
    });
  });

  it.each([
    ["roles", "roles"],
    ["interviews", "interview"],
    ["shortlist", "shortlist"],
    ["replies", "inbox"],
    ["sequences", "sequence"],
  ])("routes %s through the same account reader as the page", async (operation, view) => {
    const f = fixture();
    const connector = { execute: vi.fn() };
    await executeRecruitingCandidatesTool(
      { ...f.deps, connector },
      trusted,
      { operation },
      context,
    );
    expect(overview.read).toHaveBeenCalledWith(
      expect.objectContaining({ prisma: f.deps.prisma, connectors: connector }),
      actor,
      {
        view,
        roleId: undefined,
        since: undefined,
        cursor: undefined,
        itemCursor: undefined,
        campaignId: undefined,
        campaignServerId: undefined,
        campaignLeadCursor: undefined,
        limit: operation === "interviews" ? 50 : 20,
      },
    );
    const guard = overview.read.mock.calls[0]![0].stillAuthorized;
    await expect(guard()).resolves.toBe(true);
    f.run.userId = "foreign";
    await expect(guard()).rejects.toThrow();
  });

  it("returns only the page's roles, not the whole account's role list", async () => {
    const f = fixture();
    overview.read.mockResolvedValue({
      roles: [
        { id: "role", title: "Engineer" },
        { id: "other", title: "Designer" },
      ],
      items: [{ roleId: "role" }],
      nextCursor: "role",
      total: 2,
    });
    const result = await executeRecruitingCandidatesTool(
      { ...f.deps, connector: { execute: vi.fn() } },
      trusted,
      { operation: "sequences" },
      context,
    );
    expect(result).toMatchObject({ roles: [{ id: "role" }], nextCursor: "role", total: 2 });
  });

  it("reads the selected role directory and preserves unknown union coverage and its next page", async () => {
    const f = fixture();
    const directory = {
      items: [],
      total: null,
      nextCursor: "next",
      counts: {},
      crmStatus: "ok",
      crmCountsComplete: false,
    };
    overview.read.mockResolvedValue({ items: [{ roleId: "role", candidates: directory }] });
    const result = await executeRecruitingCandidatesTool(
      { ...f.deps, connector: { execute: vi.fn() } },
      trusted,
      { operation: "directory", roleId: "role", itemCursor: "prior" },
      context,
    );
    expect(overview.read).toHaveBeenLastCalledWith(expect.anything(), actor, {
      view: "contacts",
      roleId: "role",
      limit: 1,
      itemCursor: "prior",
    });
    expect(result).toEqual({ operation: "directory", roleId: "role", ...directory,
      roleCriteria: { revision: 1, criteria: [], preferences: [] },
      evidenceScope: { roleIdsChecked: ["role"], otherRolesChecked: false } });
  });

  it("reads the role directory concise unless the detailed form is asked for (round F 12-09)", async () => {
    // A 50-person directory page was 55,671 characters and was cut off before Kruit could use it.
    const f = fixture();
    const person = {
      key: "sourced:jane", name: "Jane", title: "SRE", location: "Austin", email: null,
      linkedinUrl: "https://www.linkedin.com/in/jane", shortlisted: false, shortlistedAt: null, crm: null,
      sourced: { candidateKey: "jane", contactLookup: "still_looking", score: 90, rank: 1, tier: "Strong", matchSummary: "x".repeat(2_000),
        criteria: [{ label: "Austin", status: "match", evidence: "y".repeat(2_000) }],
        qualification: { state: "verified", reason: "sourced" } },
    };
    const directory = { items: [person], total: 1, nextCursor: null, counts: {}, crmStatus: "ok" };
    overview.read.mockResolvedValue({ items: [{ roleId: "role", candidates: directory }] });
    const read = (detail?: "detailed") =>
      executeRecruitingCandidatesTool({ ...f.deps, connector: { execute: vi.fn() } }, trusted,
        { operation: "directory", roleId: "role", ...(detail ? { detail } : {}) }, context) as Promise<{ items: unknown[] }>;
    expect((await read()).items).toEqual([{ key: "sourced:jane", name: "Jane", title: "SRE", location: "Austin",
      linkedinUrl: "https://www.linkedin.com/in/jane", email: null, shortlisted: false, crm: null,
      sourced: { candidateKey: "jane", contactLookup: "still_looking", tier: "Strong", qualification: "verified" } }]);
    expect((await read("detailed")).items).toEqual([person]);
    // Round BD solo: a detailed page of 78 people (55,645 characters) came back as a saved-file
    // notice, so a page past one result's size answers in concise rows and says so.
    overview.read.mockResolvedValue({
      items: [{ roleId: "role", candidates: { ...directory, items: Array(12).fill(person), total: 12 } }],
    });
    const big = (await read("detailed")) as { items: object[]; detail?: string };
    expect(big.items[0]).not.toHaveProperty("sourced.matchSummary");
    expect(big.detail).toMatch(/^concise: detailed rows for these 12 people/);
  });

  it("pages a read too large for the model's context at the roles that fit", async () => {
    // Staging 11-20 (what-happened-since-yesterday): a sequences read of 20 roles, each with its
    // stored mail, did not fit the model's context and the turn failed with nothing said.
    const f = fixture();
    const mail = "x".repeat(30_000);
    overview.read.mockResolvedValue({
      roles: ["a", "b", "c"].map((id) => ({ id, title: id })),
      items: ["a", "b", "c"].map((roleId) => ({ roleId, mail })),
      nextCursor: null,
      total: 3,
    });
    const result = (await executeRecruitingCandidatesTool(
      { ...f.deps, connector: { execute: vi.fn() } },
      trusted,
      { operation: "sequences" },
      context,
    )) as { items: { roleId: string }[]; roles: { id: string }[]; nextCursor: string | null };
    expect(result.items.map((item) => item.roleId)).toEqual(["a"]);
    expect(result.roles.map((role) => role.id)).toEqual(["a"]);
    expect(result.nextCursor).toBe("a");
  });

  it("lists a named role's people from any conversation, else the linked role", async () => {
    const f = fixture();
    db.candidates.mockResolvedValue({ roleId: "selected", items: [], total: 0, nextCursor: null });
    await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list", roleId: "selected", limit: 3 },
      context,
    );
    expect(db.candidates).toHaveBeenLastCalledWith(f.deps.prisma, actor, {
      roleId: "selected",
      limit: 3,
    });
    // open-zh 12-20: asked to compare people across two roles, the senior role could only read its
    // own and handed the question to Kruit; the answer never came back to the recruiter.
    db.roleId.mockResolvedValue("current");
    await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list", roleId: "selected" },
      context,
    );
    expect(db.candidates).toHaveBeenLastCalledWith(f.deps.prisma, actor, { roleId: "selected", limit: 6 });
    await executeRecruitingCandidatesTool(f.deps, trusted, { operation: "list" }, context);
    expect(db.candidates).toHaveBeenLastCalledWith(f.deps.prisma, actor, { roleId: "current", limit: 6 });
  });

  it("turns a numbered page into an offset of whole pages", async () => {
    const f = fixture();
    db.candidates.mockResolvedValue({ roleId: "selected", items: [], total: 0, nextCursor: null });
    await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "list", roleId: "selected", page: 3 },
      context,
    );
    expect(db.candidates).toHaveBeenLastCalledWith(f.deps.prisma, actor, {
      roleId: "selected",
      limit: 6,
      offset: 12,
    });
  });

  it("reads a named role's saved sources where no role is linked", async () => {
    const f = fixture();
    db.sources.mockResolvedValue({ roleId: "selected", items: [], nextCursor: null });
    await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "sources", candidateKey: "candidate", roleId: "selected" },
      context,
    );
    expect(db.sources).toHaveBeenLastCalledWith(f.deps.prisma, actor, {
      roleId: "selected",
      candidateKey: "candidate",
    });
  });

  it("uses the current role by default and honors an explicit owned role filter", async () => {
    const f = fixture();
    db.roleId.mockResolvedValue("current");
    overview.read.mockResolvedValue({ roles: [], items: [], nextCursor: null });
    const deps = { ...f.deps, connector: { execute: vi.fn() } };
    // simulated 2026-12-05 (sourcing-reference-profiles): a role read its own role and called it
    // the account's only role.
    const own = await executeRecruitingCandidatesTool(deps, trusted, { operation: "shortlist" }, context);
    expect(overview.read.mock.calls.at(-1)![2].roleId).toBe("current");
    expect(own).toHaveProperty("coverage");
    const selected = await executeRecruitingCandidatesTool(
      deps,
      trusted,
      { operation: "shortlist", roleId: "selected" },
      context,
    );
    expect(overview.read.mock.calls.at(-1)![2].roleId).toBe("selected");
    expect(selected).not.toHaveProperty("coverage");
    db.roleId.mockResolvedValue(null);
    const across = await executeRecruitingCandidatesTool(deps, trusted, { operation: "shortlist" }, context);
    expect(across).not.toHaveProperty("coverage");
  });

  it("gives each role in a list read from outside the roles its saved requirements (simulated 2026-12-06, ref-13)", async () => {
    const f = fixture();
    overview.read.mockResolvedValue({ roles: [{ id: "r1", title: "Storage" }], items: [{ roleId: "r1" }], nextCursor: null });
    const roleCriteria = { revision: 2, criteria: [{ priority: "hard", statement: "Ran storage clusters" }], preferences: [] };
    db.roleCriteria.mockResolvedValueOnce(roleCriteria);
    const result = (await executeRecruitingCandidatesTool(
      { ...f.deps, connector: { execute: vi.fn() } }, trusted, { operation: "roles" }, context,
    )) as { roles: unknown[] };
    expect(result.roles).toEqual([{ id: "r1", title: "Storage", roleCriteria }]);
    expect(db.roleCriteria).toHaveBeenCalledWith(f.deps.prisma, actor, "r1");
  });

  it("says whether an empty role list is the account's whole record (simulated 2026-11-16, push-back)", async () => {
    const f = fixture();
    overview.read.mockResolvedValue({ roles: [], items: [], nextCursor: null });
    const findMany = vi.fn(async (_query: unknown) => [] as { title: string; archivedAt: Date }[]);
    const deps = {
      ...f.deps,
      prisma: { ...f.deps.prisma, recruitingRole: { findMany } } as unknown as PrismaClient,
      connector: { execute: vi.fn() },
    };
    const none = (await executeRecruitingCandidatesTool(
      deps,
      trusted,
      { operation: "roles" },
      context,
    )) as { closedRoles?: unknown[]; note?: string };
    expect(none.closedRoles).toEqual([]);
    expect(findMany.mock.calls[0]![0]).toMatchObject({
      where: { userId: actor.userId, spaceId: actor.spaceId },
    });
    findMany.mockResolvedValueOnce([
      { title: "Java", archivedAt: new Date("2026-11-15T09:00:00Z") },
    ]);
    const closed = (await executeRecruitingCandidatesTool(
      deps,
      trusted,
      { operation: "roles" },
      context,
    )) as { closedRoles?: unknown[]; note?: string };
    expect(closed.closedRoles).toEqual([{ title: "Java", closedAt: "2026-11-15T09:00:00.000Z" }]);
    expect(closed.note).not.toBe(none.note);
  });

  it.each([
    { status: "not_checked" },
    { status: "failed" },
    { status: "unsupported" },
    { connectionChanged: true },
    { connections: [{ status: "needs_connection", checkIssue: null }] },
    { connections: [{ status: "configured", checkIssue: { status: "failed" } }] },
    { partial: true },
    { nextCursor: "next-mail" },
  ])(
    "does not present unavailable or incomplete replies as a complete zero (%j)",
    async (unknown) => {
      const f = fixture();
      overview.read.mockResolvedValue({
        roles: [{ id: "role", title: "Engineer" }],
        items: [
          {
            roleId: "role",
            correspondence: {
              status: "empty",
              connectionChanged: false,
              connections: [],
              partial: false,
              nextCursor: null,
              emails: [],
              ...unknown,
            },
          },
        ],
        nextCursor: null,
      });
      const deps = { ...f.deps, connector: { execute: vi.fn() } };
      expect(
        await executeRecruitingCandidatesTool(deps, trusted, { operation: "replies" }, context),
      ).toMatchObject({ counts: { messages: 0, complete: false } });
    },
  );

  it("reports a verified complete empty inbox as zero", async () => {
    const f = fixture();
    overview.read.mockResolvedValue({
      roles: [{ id: "role", title: "Engineer" }],
      items: [
        {
          roleId: "role",
          correspondence: {
            status: "empty",
            connectionChanged: false,
            connections: [{ status: "configured", checkIssue: null }],
            partial: false,
            nextCursor: null,
            emails: [],
          },
        },
      ],
      nextCursor: null,
    });
    expect(
      await executeRecruitingCandidatesTool(
        { ...f.deps, connector: { execute: vi.fn() } },
        trusted,
        { operation: "replies" },
        context,
      ),
    ).toMatchObject({
      counts: { messages: 0, complete: true },
      // A one-off email outside a role is not in this read; its reply is in the mailbox.
      note: expect.stringContaining("search_contact_emails"),
    });
  });

  it("counts only received mail and keeps page completeness explicit", async () => {
    const f = fixture();
    overview.read.mockResolvedValue({
      roles: [{ id: "role", title: "Engineer" }],
      items: [
        {
          roleId: "role",
          correspondence: {
            emails: [
              { sender: "candidate@example.test", direction: "received" },
              { sender: "candidate@example.test", crm: { direction: "received" } },
              { sender: "recruiter@example.test", direction: "sent" },
              { sender: "unknown@example.test" },
            ],
          },
        },
      ],
      nextCursor: "next-role",
    });
    const result = await executeRecruitingCandidatesTool(
      { ...f.deps, connector: { execute: vi.fn() } },
      trusted,
      { operation: "replies" },
      context,
    );
    expect(result).toMatchObject({
      counts: { messages: 2, people: 1, complete: false },
      nextCursor: "next-role",
    });
  });
});

describe("resolve across roles", () => {
  // Branch play 12-16 (answer-only-the-named-roles): Kruit's read of roles A and B had no record per
  // role, so it said Dana's pass in B was "not in the records" and offered to record it again.
  it("gives each match its record in its own role, as a read in one role does", async () => {
    const f = fixture();
    db.roleId.mockResolvedValueOnce(null);
    const dana = { name: "Dana Wu", email: "dana@example.test" };
    contactReads.across.mockResolvedValueOnce({
      scope: "all_user_roles",
      status: "ambiguous",
      matches: [
        { ...dana, roleId: "role-a", roleTitle: "A" },
        { ...dana, roleId: "role-b", roleTitle: "B" },
      ],
      crm: [],
    });
    const pass = { email: dana.email, decision: { operation: "pass", at: "2026-12-16T16:07:00.000Z" } };
    contactReads.records.mockImplementation(async (_p, _a, input) =>
      new Map(input.roleId === "role-b" ? [[dana.email, pass]] : []),
    );
    const result = (await executeRecruitingCandidatesTool(
      f.deps,
      trusted,
      { operation: "resolve", nameOrEmail: "Dana", roleIds: ["role-a", "role-b"] },
      context,
    )) as unknown as { matches: { roleId: string; record: unknown }[] };
    expect(result.matches.map((match) => [match.roleId, match.record])).toEqual([
      ["role-a", null],
      ["role-b", pass],
    ]);
  });
});

describe("peopleToShow", () => {
  // Staging 11-15: asked for "only the new ones", Kruit's page relisted five of round 1's ten.
  it("never relists people shown in a round, turned down or already listed", () => {
    const items = [
      { candidateKey: "a", shownInRound: 1, alreadySeen: "shown in round 1" },
      { candidateKey: "b" },
      { candidateKey: "c", alreadySeen: "found before round 2 and never shown in a round" },
      { candidateKey: "d", recruiterVerdict: "not_fit" as const },
      { candidateKey: "e" },
    ];
    expect(peopleToShow(items, { size: 10, listed: new Set(["e"]) })).toEqual({
      shown: [items[1], items[2]],
      inRounds: 1,
    });
  });
});
