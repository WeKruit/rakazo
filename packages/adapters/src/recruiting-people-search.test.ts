import { beforeEach, describe, expect, it, vi } from "vitest";
import { peopleFromSearch } from "./recruiting/candidates/profiles.js";
import { savedSearchPeople, saveRecruitingPeopleSearch } from "./recruiting-tools.js";

const db = vi.hoisted(() => ({
  listRunToolResults: vi.fn(),
  saveRecruitingCandidatePeopleSearch: vi.fn(async (..._args: unknown[]) => ({ saved: true })),
}));
vi.mock("@rakazo/domain/candidates", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/candidates")>()),
  listRunToolResults: db.listRunToolResults,
}));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  saveRecruitingCandidatePeopleSearch: db.saveRecruitingCandidatePeopleSearch,
}));

const ENDPOINT = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa";

it("binds a full profile only to its own field and canonical person's native citations", () => {
  const url = "https://www.linkedin.com/in/example-first";
  const other = "https://www.linkedin.com/in/example-second";
  const body = "Original profile\nAll sections, in order.";
  const person = {
    name: "Same Name",
    linkedin_url: url,
    evidence: "Exa's explanation",
    source_profile_text: body,
    _profile_text: "unattributed internal field",
  };
  function read(field: string, citations: string[]) {
    return peopleFromSearch(
      {
        structuredContent: {
          id: "agent_run_profile_binding",
          status: "completed",
          output: {
            structured: { people: [person, { ...person, linkedin_url: other }] },
            grounding: [{ field, citations: citations.map((url) => ({ url })) }],
          },
        },
      },
      ENDPOINT,
      "agent_run",
    );
  }
  expect(
    read("structured.people[0].source_profile_text", [
      "https://uk.linkedin.com/in/example-first?trk=profile",
    ]).map((p) => p._profile_text),
  ).toEqual([body, undefined]);
  for (const citations of [[], [other], [url, other], [url, "https://example.test/about"]])
    expect(
      read("structured.people[0].source_profile_text", citations).every(
        (p) => p._profile_text === undefined,
      ),
    ).toBe(true);
  expect(read("structured.people[0].evidence", [url])[0]).toMatchObject({
    snippet: "Exa's explanation",
  });
  expect(read("structured.people[0].evidence", [url])[0]?._profile_text).toBeUndefined();
});
const context = {
  userId: "user-1",
  spaceId: "space-1",
  runId: "run-1",
  signal: new AbortController().signal,
} as never;
const trusted = {
  actor: { userId: "user-1", spaceId: "space-1" },
  runId: "run-1",
  effectId: "save-2",
  effectRequest: {},
} as never;

function call(effectId: string, minute: number, name: string) {
  return {
    effectId,
    toolName: "web_search_exa",
    endpoint: ENDPOINT,
    createdAt: new Date(2026, 9, 26, 3, minute),
    result: {
      content: [
        { type: "text", text: `Title: ${name}\nURL: https://www.linkedin.com/in/${name}\n` },
      ],
    },
  };
}

type Save = { id?: string; createdAt: Date; idempotencyKey: string; result: unknown };

const updateMany = vi.fn(async (..._args: unknown[]) => ({ count: 1 }));

function deps(
  previousSave: Date | null,
  autoSaves: Save[] = [],
  role?: { asked: string; held: string[] },
) {
  const saves: Save[] = [
    ...(previousSave ? [{ createdAt: previousSave, idempotencyKey: "explicit", result: {} }] : []),
    ...autoSaves,
  ];
  const held = role?.held.map((name) => `linkedin:/in/${name}`) ?? [];
  return {
    prisma: {
      externalEffect: {
        findMany: vi.fn(async () => saves),
        updateMany,
      },
      run: {
        findFirst: vi.fn(async () =>
          role ? { threadId: "thread-1", thread: { activeRecruitingRoleId: "role-1" } } : null,
        ),
      },
      message: {
        findMany: vi.fn(async () => [
          { createdAt: new Date(2026, 9, 26, 3, 0), blocks: [{ kind: "text", text: role?.asked }] },
        ]),
      },
      recruitingCandidate: {
        count: vi.fn(async () => held.length),
        findMany: vi.fn(async ({ where }: { where: { candidateKey: { in: string[] } } }) =>
          where.candidateKey.in
            .filter((key) => held.includes(key))
            .map((candidateKey) => ({
              candidateKey,
            })),
        ),
      },
      // Everyone held was saved after the ask, by this search.
      recruitingCandidateOccurrence: {
        findMany: vi.fn(
          async ({
            where,
          }: {
            where: { pageId?: { in: string[] }; page?: { observedAt: { lt?: Date } } };
          }) =>
            // The rows an autosave saved, each the person's own saved row.
            where.pageId
              ? autoSaves
                  .filter((save) => save.id && where.pageId!.in.includes(save.id))
                  .map((save) => ({
                    pageId: save.id,
                    rowIndex: 0,
                    name: `Saved ${save.id}`,
                    title: null,
                    company: null,
                    location: null,
                    reason: "Why the search returned them",
                    email: null,
                    shown: { snippet: "From the saved row" },
                  }))
              : where.page?.observedAt.lt
                ? []
                : held.map((candidateKey) => ({ candidateKey })),
        ),
      },
      recruitingCalibrationRound: { findFirst: vi.fn(async () => null) },
    },
    artifacts: { put: vi.fn(async () => ({ id: "artifact-1" })) },
  } as never;
}

describe("saveRecruitingPeopleSearch", () => {
  beforeEach(() => {
    db.saveRecruitingCandidatePeopleSearch.mockClear();
    updateMany.mockClear();
    // Newest first, as the run's tool results are listed.
    db.listRunToolResults.mockResolvedValue([
      call("search-2", 5, "second"),
      call("search-1", 1, "first"),
    ]);
  });

  const saved = () =>
    (
      db.saveRecruitingCandidatePeopleSearch.mock.calls[0]![4] as {
        rows: Array<{ row: { name: string } }>;
      }
    ).rows.map(({ row }) => row.name);

  function nativeRun(status: string, people: unknown[]) {
    const source = { name: "Source author", linkedin_url: "https://linkedin.com/in/source-author" };
    const body = {
      id: "agent_run_large",
      status,
      output: {
        text: "Title: Progress mention\nURL: https://linkedin.com/in/progress-mention",
        structured: { sources: [source], people },
      },
    };
    return {
      ...call("native-search", 1, "ignore"),
      toolName: "agent_run",
      recruitingExaSource: true,
      result: {
        content: [{ type: "text", text: JSON.stringify(body) }],
        recruitingSearchBinding: {
          runId: body.id,
          roleId: "role-1",
          requestId: "request-1",
          creationKey: "creation-1",
          createdAt: "2026-11-30T00:00:00.000Z",
          maxPeople: 1001,
          candidateKeys: [],
          requirementsRevision: 1,
          hardCriteria: [],
        },
      },
    };
  }

  it.each(["running", "failed", "cancelled"])(
    "keeps the %s provider's partial output and source previews out of Results",
    async (status) => {
      db.listRunToolResults.mockResolvedValue([
        nativeRun(status, [
          { name: "Provisional", linkedin_url: "https://linkedin.com/in/provisional" },
        ]),
      ]);
      await expect(
        saveRecruitingPeopleSearch(deps(null), trusted, {} as never, context),
      ).rejects.toThrow(/No people with a name/);
      expect(db.saveRecruitingCandidatePeopleSearch).not.toHaveBeenCalled();
    },
  );

  it("saves all 1,001 authorized final people from one native run and no preview or source author", async () => {
    const people = Array.from({ length: 1001 }, (_, index) => ({
      name: `Candidate ${index}`,
      linkedin_url: `https://linkedin.com/in/candidate-${index}`,
      hard_criteria: [],
    }));
    db.listRunToolResults.mockResolvedValue([nativeRun("completed", people)]);
    await saveRecruitingPeopleSearch(deps(null), trusted, {} as never, context);
    expect(saved()).toEqual(people.map((person) => person.name));
  });

  it("leaves inconsistent native receipt copies out of Results", async () => {
    const person = { name: "Provisional", linkedin_url: "https://linkedin.com/in/provisional" };
    const receipt = nativeRun("completed", [person]);
    db.listRunToolResults.mockResolvedValue([
      {
        ...receipt,
        result: {
          ...receipt.result,
          structuredContent: { id: "agent_run_large", status: "running" },
        },
      },
    ]);
    await expect(
      saveRecruitingPeopleSearch(deps(null), trusted, {} as never, context),
    ).rejects.toThrow(/No people with a name/);
    expect(db.saveRecruitingCandidatePeopleSearch).not.toHaveBeenCalled();
  });

  it("saves every search of the run on its first save", async () => {
    await saveRecruitingPeopleSearch(deps(null), trusted, {} as never, context);
    expect(saved()).toEqual(["first", "second"]);
  });

  it("saves only the searches made after the run's previous save", async () => {
    await saveRecruitingPeopleSearch(
      deps(new Date(2026, 9, 26, 3, 3)),
      trusted,
      {} as never,
      context,
    );
    expect(saved()).toEqual(["second"]);
  });

  it("starts the saved page's profile projection at once instead of waiting for the sweep", async () => {
    db.saveRecruitingCandidatePeopleSearch.mockResolvedValueOnce({
      saved: true,
      sourceEffectId: "page-1",
      profileFactsVersion: 1,
    } as never);
    const enqueue = vi.fn(async () => undefined);
    await saveRecruitingPeopleSearch(
      { ...(deps(null) as object), jobs: { enqueue } } as never,
      trusted,
      {} as never,
      context,
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "recruiting_profile.project", payload: { pageEffectId: "page-1" } }),
    );
  });

  it("saves just the one search that returned when the server saves it as it returns", async () => {
    await saveRecruitingPeopleSearch(deps(null), trusted, {} as never, context, "search-2");
    expect(saved()).toEqual(["second"]);
  });

  it("saves a person once when two searches return the same LinkedIn profile", async () => {
    const twice = call("search-2", 5, "first");
    twice.result.content[0]!.text = "Title: first\nURL: https://linkedin.com/in/first/\n";
    db.listRunToolResults.mockResolvedValue([twice, call("search-1", 1, "first")]);
    await saveRecruitingPeopleSearch(deps(null), trusted, {} as never, context);
    expect(saved()).toEqual(["first"]);
  });

  // An autosave's result names who it saved and where; the person's row holds the rest.
  const autoSave = (search: string, minute: number, key: string): Save => ({
    id: `autosave-${search}`,
    createdAt: new Date(2026, 9, 26, 3, minute),
    idempotencyKey: `people-search-autosave:${search}`,
    result: { candidateRows: [{ rowIndex: 0, candidateKey: key, alreadyInPool: false }] },
  });

  it("returns the rows already saved as searches returned instead of saving them again", async () => {
    const saving = deps(null, [
      autoSave("search-1", 2, "first"),
      autoSave("search-2", 6, "second"),
    ]);
    const result = await saveRecruitingPeopleSearch(saving, trusted, {} as never, context);
    expect(db.saveRecruitingCandidatePeopleSearch).not.toHaveBeenCalled();
    // The save names who it holds; each person is read back from their saved row.
    expect(result).toEqual({
      status: "saved",
      newPeople: 2,
      candidateRows: [
        { rowIndex: 0, candidateKey: "first", alreadyInPool: false, pageId: "autosave-search-1" },
        { rowIndex: 0, candidateKey: "second", alreadyInPool: false, pageId: "autosave-search-2" },
      ],
    });
    expect(await savedSearchPeople((saving as { prisma: never }).prisma, result)).toMatchObject([
      {
        candidateKey: "first",
        name: "Saved autosave-search-1",
        reason: "Why the search returned them",
        snippet: "From the saved row",
      },
      { candidateKey: "second", name: "Saved autosave-search-2" },
    ]);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "save-2", status: "executing" } }),
    );
  });

  it("saves only the searches the server did not save yet and lists both", async () => {
    db.saveRecruitingCandidatePeopleSearch.mockResolvedValueOnce({
      status: "saved",
      candidateRows: [{ candidateKey: "second", alreadyInPool: false }],
    } as never);
    const result = await saveRecruitingPeopleSearch(
      deps(null, [autoSave("search-1", 2, "first")]),
      trusted,
      {} as never,
      context,
    );
    expect(saved()).toEqual(["second"]);
    expect(result).toMatchObject({
      newPeople: 2,
      candidateRows: [{ candidateKey: "first" }, { candidateKey: "second" }],
    });
  });
});
