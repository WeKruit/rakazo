import { createHash } from "node:crypto";
import type { RecruitingSourceRef } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { receiptQuery, receiptScope } from "../../testing/receipt-query.js";
import { readPublicProfiles, readStatedFacts, withPublicProfiles } from "../candidates/profile-contents.js";
import { callPeopleSearchRun } from "@rakazo/providers/exa";
import {
  AGENT_RUN_PEOPLE_SCHEMA,
  bestLookedUpEmail,
  classifyRecruitingResearchResult,
  createRecruitingCandidateReportReader,
  foldContactLookups,
  lookedUpContacts,
  prepareAgentRun,
  profileLookupArgs,
  projectRecruitingCandidateReport,
  recordAgentRunCost,
  requireRoleForPeopleSearch,
  SEARCH_RETURNED_NOBODY,
  searchSchemaForAgent,
  searchThatFoundNobody,
} from "./research.js";

describe("people's own profiles", () => {
  const contents = {
    results: [
      {
        url: "https://linkedin.com/in/ada",
        title: "Ada Lovelace",
        image: "https://media.licdn.com/dms/image/ada.jpg",
        text: "# Ada Lovelace\nControls engineer\nCommissioned Siemens PLCs.",
        summary: JSON.stringify({
          facts: [
            { section: "skills", value: "Siemens S7 PLC commissioning" },
            { section: "hobbies", value: "not a profile section" },
          ],
          education: [{ school: "UT Austin", degree: "BSc", start: "2014", end: "2018" }, { degree: "no school" }],
        }),
        entities: [
          {
            properties: {
              name: "Ada Lovelace",
              location: "Austin, Texas",
              workHistory: [
                { title: "Controls Engineer", company: { name: "Acme" }, dates: { from: "2022-02-01", to: null } },
              ],
              educationHistory: [
                { degree: "BSc Electrical Engineering", institution: { name: "UT Austin" }, dates: { from: "2014-09-01", to: "2018-06-01" } },
              ],
              research: {
                notableWorks: [
                  { title: "Fault detection in PLC networks", venue: "IEEE Access", year: 2021, doi: "10.1109/access.2021.1" },
                  { title: "A work without a source" },
                ],
              },
            },
          },
        ],
      },
    ],
    costDollars: { total: 0.002 },
  };
  const reader = (fetch: typeof globalThis.fetch) => (urls: readonly string[]) =>
    readPublicProfiles(urls, { fetch, apiKey: "key" });

  it("are read by profile link when a search is saved, without asking the search to write them", async () => {
    expect(AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.required).not.toEqual(
      expect.arrayContaining(["education"]),
    );
    const fetch = vi.fn(async () => new Response(JSON.stringify(contents)));
    const createMany = vi.fn(async () => ({ count: 1 }));
    const rows = [
      { row: { name: "Ada Lovelace", linkedin_url: "https://www.linkedin.com/in/ada", _profile: { headline: "Engineer", profileImageUrl: null, experience: [], education: [] } } as Record<string, unknown> },
      { row: { name: "Kept", linkedin_url: "https://www.linkedin.com/in/kept", _profile_text: "already read" } as Record<string, unknown> },
    ];
    await withPublicProfiles({ usageRecord: { createMany } } as never, { userId: "u", spaceId: "s", runId: "r" }, "effect-1", rows, reader(fetch as never));

    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.urls).toEqual(["https://www.linkedin.com/in/ada"]);
    const ada = rows[0]!.row;
    expect(ada._profile_text).toContain("Commissioned Siemens PLCs");
    expect(ada._profile).toMatchObject({
      headline: "Engineer",
      experience: [expect.objectContaining({ title: "Controls Engineer", company_name: "Acme" })],
      education: [expect.objectContaining({ school_name: "UT Austin" })],
      profileEvidence: [
        {
          section: "publications",
          value: "Fault detection in PLC networks · IEEE Access · 2021",
          sourceUrls: ["https://doi.org/10.1109/access.2021.1"],
        },
      ],
    });
    expect(rows[1]!.row).toEqual({ name: "Kept", linkedin_url: "https://www.linkedin.com/in/kept", _profile_text: "already read" });
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ costUsd: 0.002, callId: "credits:people-search:contents:effect-1" })],
      skipDuplicates: true,
    });
  });

  it("carry the facts each profile states, citing that profile", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(contents)));
    const { facts, costUsd } = await readStatedFacts(["https://www.linkedin.com/in/ada"], { fetch: fetch as never, apiKey: "key" });
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ text: false, summary: { schema: { required: ["facts"] } } });
    expect(facts.get("linkedin:/in/ada")).toEqual({
      evidence: [{ section: "skills", value: "Siemens S7 PLC commissioning", sourceUrls: ["https://linkedin.com/in/ada"] }],
      education: [{
        school_name: "UT Austin", degree: "BSc", field_of_study: null, school_url: null, school_logo_url: null,
        start_date: "2014", end_date: "2018",
      }],
    });
    expect(costUsd).toBe(0.002);
  });

  it("leave the rows as the search returned them when the read fails", async () => {
    const fetch = vi.fn(async () => new Response("busy", { status: 503 }));
    const createMany = vi.fn();
    const row = { name: "Ada Lovelace", linkedin_url: "https://www.linkedin.com/in/ada" };
    await withPublicProfiles({ usageRecord: { createMany } } as never, { userId: "u", spaceId: "s", runId: "r" }, "effect-1", [{ row }], reader(fetch as never));
    expect(row).toEqual({ name: "Ada Lovelace", linkedin_url: "https://www.linkedin.com/in/ada" });
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("people-search agent runs", () => {
  const actor = { userId: "owner", spaceId: "space", runId: "run-1" };
  const server = {
    id: "people-search",
    revision: 1,
    transport: "streamable_http",
    endpoint: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa",
  };
  const route = {
    connectorId: "mcp",
    resourceId: server.id,
    resourceRevision: 1,
    toolName: "agent_run",
  };
  const started = {
    request: ["__rakazoCatalogTool", "direct", { route, args: { query: "Find people" } }],
    result: {
      content: [
        { type: "text", text: JSON.stringify({ id: "agent_run_mine", status: "running" }) },
      ],
    },
  };
  function fixture(
    roleId: string | null = "role-1",
    spend?: { capUsd: number; ledgerUsd: number },
    request = { target: 10, calibrated: false },
  ) {
    return {
      user: { findUnique: vi.fn(async () => null) },
      $queryRaw: vi.fn(async (query: Parameters<typeof receiptScope>[0]) => {
        if (Array.isArray(query)) return spend ? [{ owner: false, lookupsUsd: 0, ...spend }] : []; // accountSpend uses a tagged SQL template.
        if (query.sql.includes("WITH roles AS"))
          return [{ roleId, requestId: "request-1", criteria: [], sampleShown: 0, ...request, stopped: false }];
        if (query.sql.includes("AS revision, v.criteria")) return [{ revision: 1, criteria: [] }];
        return receiptQuery((scope) =>
          scope.userId === actor.userId && scope.spaceId === actor.spaceId ? [started] : [],
        )(query);
      }),
      run: {
        findFirst: vi.fn(async () => ({
          threadId: "thread-1",
          thread: { activeRecruitingRoleId: roleId },
        })),
      },
      recruitingCandidate: {
        findMany: vi.fn(async () => [
          { candidateKey: "linkedin:/in/saved-person" },
          { candidateKey: "email:someone" },
        ]),
        count: vi.fn(async () => 2),
      },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async (_query?: unknown): Promise<Array<{ candidateKey: string }>> => []),
      },
      recruitingCalibrationRound: {
        findFirst: vi.fn(async (): Promise<{ approvedAt: Date | null } | null> => null),
      },
      // Searches still running at the provider, by their countdowns.
      externalEffect: {
        findMany: vi.fn(
          async (): Promise<Array<{ idempotencyKey: string; request: unknown }>> => [],
        ),
      },
      message: {
        findFirst: vi.fn(async (): Promise<{ createdAt: Date } | null> => null),
        // The recruiter's recent messages, newest first.
        findMany: vi.fn(async (): Promise<Array<{ createdAt: Date; blocks: unknown }>> => []),
      },
      recruitingRoleRevision: {
        findFirst: vi.fn(async (): Promise<{ createdAt: Date } | null> => null),
      },
    };
  }
  const prepare = (db: ReturnType<typeof fixture>, args: Record<string, unknown>) =>
    prepareAgentRun(db as never, actor, server, "agent_run", args);

  it("resumes only a run this person started", async () => {
    const db = fixture();
    await expect(prepare(db, { runId: "agent_run_mine" })).resolves.toEqual({
      runId: "agent_run_mine",
    });
    await expect(prepare(db, { runId: "agent_run_other" })).rejects.toThrow(/agent_run_mine/);
    await expect(
      prepare(db, { query: "More like these", previousRunId: "agent_run_other" }),
    ).rejects.toThrow(/previousRunId/);
    const scope = receiptScope(db.$queryRaw.mock.calls[0]![0]);
    expect(scope).toMatchObject({ spaceId: "space", userId: "owner" });
    expect(scope.threadId).toBe("thread-1");
  });

  it("continues only a completed run, including completion saved by a later status read", async () => {
    const previousRunId = "agent_run_mine";
    const args = { query: "More like these", previousRunId };
    await expect(prepare(fixture(), args)).rejects.toThrow(/completed/);
    for (const status of ["failed", "cancelled", "completed"]) {
      const db = fixture();
      const read = {
        request: ["__rakazoCatalogTool", "direct", { route, args: { runId: previousRunId } }],
        result: { content: [{ type: "text", text: JSON.stringify({ id: previousRunId, status }) }] },
      };
      db.$queryRaw.mockImplementationOnce(receiptQuery(() => [read, started]) as never);
      if (status === "completed")
        await expect(prepare(db, args)).resolves.toMatchObject({ previousRunId });
      else await expect(prepare(db, args)).rejects.toThrow(/completed/);
    }
  });

  it("stops reading older runs once the named run is found", async () => {
    const db = fixture();
    const page = Array.from({ length: 20 }, () => started);
    db.$queryRaw.mockImplementation(receiptQuery(() => page) as never);
    await expect(prepare(db, { runId: "agent_run_mine" })).resolves.toEqual({
      runId: "agent_run_mine",
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(receiptScope(db.$queryRaw.mock.calls[0]![0]).limit).toBe(20);
  });

  it("finds a role's first people on the low effort tier and later ones on the automatic tier", async () => {
    const db = fixture();
    const first = await prepare(db, { query: "Find 10 people" });
    expect(first).toMatchObject({ effort: "low" });
    expect(first).not.toHaveProperty("budget");
    db.recruitingCalibrationRound.findFirst.mockResolvedValue({ approvedAt: null });
    const later = await prepare(db, { query: "Find 10 more people" });
    expect(later).not.toHaveProperty("effort");
    expect(later).toMatchObject({ budget: { maxCostDollars: 100 } });
    // A tier the agent chose is kept.
    db.recruitingCalibrationRound.findFirst.mockResolvedValue(null);
    expect(await prepare(db, { query: "Find", effort: "auto" })).toMatchObject({ effort: "auto" });
  });

  it("returns people and leaves out people already in the role", async () => {
    const db = fixture();
    db.recruitingCalibrationRound.findFirst.mockResolvedValue({ approvedAt: null });
    await expect(
      prepare(db, { query: "Find 50 people", input: { exclusion: [{ name: "Given" }] } }),
    ).resolves.toEqual({
      query: expect.stringContaining("Requested list size for this search: 10 distinct people"),
      budget: { maxCostDollars: 100 },
      outputSchema: {
        ...AGENT_RUN_PEOPLE_SCHEMA,
        properties: {
          people: {
            ...AGENT_RUN_PEOPLE_SCHEMA.properties.people,
            maxItems: 10,
            items: {
              ...AGENT_RUN_PEOPLE_SCHEMA.properties.people.items,
              properties: {
                ...AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties,
                // No saved hard requirement, so no finding can be returned.
                hard_criteria: {
                  ...AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties.hard_criteria,
                  maxItems: 0,
                },
              },
            },
          },
        },
      },
      input: {
        exclusion: [
          { name: "Given" },
          { linkedin_url: "https://www.linkedin.com/in/saved-person" },
        ],
      },
    });
    expect(db.recruitingCandidate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { roleId: "role-1", role: { id: "role-1", spaceId: "space", userId: "owner" } },
      }),
    );
    // The agent's own format would drop the grade Results shows.
    await expect(
      prepare(fixture(null), { query: "Find", outputSchema: { type: "object" } }),
    ).resolves.toEqual({
      query: "Find",
      budget: { maxCostDollars: 100 },
      outputSchema: AGENT_RUN_PEOPLE_SCHEMA,
    });
  });

  it("binds each person's findings to the supplied requirement IDs", async () => {
    // 12-05 Modal run: Exa answered "personal_production_operation" for the requirement sent as
    // "operated-dist-storage-prod", so no finding matched and nobody counted.
    const criteria = [
      {
        id: "operated-dist-storage-prod",
        priority: "hard",
        expression: { kind: "atom", statement: "Operated storage" },
      },
      { id: "on-call", priority: "hard", expression: { kind: "atom", statement: "Was on call" } },
      { id: "nice", priority: "soft", expression: { kind: "atom", statement: "Likes Go" } },
    ];
    const db = fixture();
    const role = db.$queryRaw.getMockImplementation()!;
    db.$queryRaw.mockImplementation((async (query: Parameters<typeof receiptScope>[0]) => {
      if (!Array.isArray(query) && query.sql.includes("WITH roles AS"))
        return [
          {
            roleId: "role-1",
            requestId: "request-1",
            criteria,
            target: 10,
            calibrated: false,
            stopped: false,
          },
        ];
      if (!Array.isArray(query) && query.sql.includes("AS revision, v.criteria"))
        return [{ revision: 1, criteria }];
      return role(query);
    }) as never);
    const prepared = (await prepare(db, { query: "Find storage engineers" })) as {
      outputSchema: {
        properties: {
          people: { items: { properties: { hard_criteria: Record<string, unknown> } } };
        };
      };
    };
    const findings = prepared.outputSchema.properties.people.items.properties.hard_criteria as {
      minItems: number;
      maxItems: number;
      items: { properties: { id: { enum: string[] } } };
    };
    expect(findings.items.properties.id.enum).toEqual(["operated-dist-storage-prod", "on-call"]);
    expect([findings.minItems, findings.maxItems]).toEqual([2, 2]);
    // The shared schema itself is unchanged for other callers.
    expect(
      AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties.hard_criteria.items.properties.id,
    ).toEqual({ type: "string" });
  });

  it("excludes everyone already saved for the role, however many", async () => {
    const db = fixture();
    const saved = Array.from({ length: 600 }, (_, index) => ({
      candidateKey: `linkedin:/in/person-${index}`,
    }));
    db.recruitingCandidate.findMany.mockResolvedValue(saved);
    const prepared = (await prepare(db, { query: "Find 10 people" })) as {
      input: { exclusion: unknown[] };
    };
    expect(prepared.input.exclusion).toHaveLength(600);
    expect(db.recruitingCandidate.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ take: expect.anything() }),
    );
  });

  it("allows native large-list effort within the authorized cost", async () => {
    const db = fixture(null);
    expect(AGENT_RUN_PEOPLE_SCHEMA.properties.people).not.toHaveProperty("maxItems");
    await expect(prepare(db, { query: "Find", effort: "auto" })).resolves.toMatchObject({
      effort: "auto",
      budget: { maxCostDollars: 100 },
      outputSchema: AGENT_RUN_PEOPLE_SCHEMA,
    });
    await expect(
      prepare(db, { query: "Find 5,000 people", effort: "ultra", budget: { maxCostDollars: 50 } }),
    ).resolves.toMatchObject({
      effort: "ultra",
      budget: { maxCostDollars: 50 },
      outputSchema: AGENT_RUN_PEOPLE_SCHEMA,
    });
    await expect(
      prepare(db, { query: "Find", effort: "auto", budget: { maxCostDollars: 1.5 } }),
    ).resolves.toMatchObject({ budget: { maxCostDollars: 1.5 } });
    await expect(
      prepare(db, { query: "Find", effort: "auto", budget: { maxCostDollars: 0.5 } }),
    ).rejects.toThrow(/budget/i);
    // Fixed-price efforts take no budget; one the agent sent anyway is dropped.
    const low = await prepare(db, { query: "Find", effort: "low", budget: { maxCostDollars: 3 } });
    expect(low).not.toHaveProperty("budget");
  });

  it.each([
    [10, 1, 1],
    [1, undefined, 1],
    [3, 20, 3],
  ] as const)("sends role target %i and requested batch %s to the provider with capacity %i", async (target, requestedPeople, expected) => {
    const db = fixture("role-1", undefined, { target, calibrated: false });
    const args = await prepare(db, { query: "Find storage engineers", requestedPeople });
    const transport = vi.fn<typeof fetch>(async () => Response.json({ id: "agent_run_one", status: "running" }));
    await callPeopleSearchRun(args, { apiKey: "synthetic", fetch: transport });
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe("https://api.exa.ai/agent/runs");
    expect(init?.method).toBe("POST");
    const wire = JSON.parse(String(init?.body));
    expect(wire.outputSchema.properties.people.maxItems).toBe(expected);
    expect(wire.query).toContain(`Requested list size for this search: ${expected} distinct people`);
    expect(wire).not.toHaveProperty("requestedPeople");
  });

  it("passes the authorized outstanding list size to Exa after calibration", async () => {
    const db = fixture("role-1", undefined, { target: 1001, calibrated: true });
    const args = await prepare(db, { query: "Find people matching the brief", effort: "ultra" });
    expect(args).toMatchObject({
      effort: "ultra",
      budget: { maxCostDollars: 100 },
      outputSchema: { properties: { people: { maxItems: 1001 } } },
    });
    expect(String(args.query)).toContain("1001");
  });

  it("caps automatic effort at the account balance and refuses uncovered fixed effort before discovery", async () => {
    const db = fixture("role-1", { capUsd: 2, ledgerUsd: 0.75 });
    expect(await prepare(db, { query: "find", effort: "auto" })).toMatchObject({
      budget: { maxCostDollars: 1.25 },
    });
    const exhausted = fixture("role-1", { capUsd: 2, ledgerUsd: 1.99 });
    await expect(
      prepare(exhausted, {
        query: "recheck",
        effort: "low",
        recheckCandidateKeys: ["linkedin:/in/saved-person"],
      }),
    ).rejects.toThrow(/budget/);
    await expect(prepare(exhausted, { query: "find" })).rejects.toThrow(/budget/);
    expect(exhausted.recruitingCandidate.findMany).not.toHaveBeenCalled();
  });

  it("rejects an invalid targeted search before dispatch and identifies how to recover", async () => {
    const db = fixture();
    const args = { query: "recheck", effort: "low" };
    const keys = Array.from({ length: 21 }, (_, i) => `linkedin:/in/key-${i}`);
    for (const recheckCandidateKeys of [keys, ["crm:key"], ["linkedin:/in/"]]) {
      await expect(prepare(db, { ...args, recheckCandidateKeys })).rejects.toThrow(/list.*split.*20/i);
    }
    expect(db.recruitingCandidate.findMany).not.toHaveBeenCalled();
    db.recruitingCandidate.findMany.mockResolvedValue([]);
    await expect(prepare(db, { ...args, recheckCandidateKeys: keys.slice(0, 1) })).rejects.toThrow(/not saved.*list/i);
  });

  it("asks a re-check for the search's grade of the people it names", async () => {
    // Maintainer's card 12-14: a re-check's grade replaces the earlier one, so the re-check
    // must return one (it returned only findings, and a 3-of-4 person kept an old 0).
    const db = fixture("role-1");
    db.recruitingCandidate.findMany.mockResolvedValue([{ candidateKey: "linkedin:/in/saved-person" }]);
    const args = await prepare(db, {
      query: "recheck",
      effort: "low",
      recheckCandidateKeys: ["linkedin:/in/saved-person"],
    });
    expect(args).toMatchObject({
      outputSchema: {
        properties: {
          people: { items: { required: expect.arrayContaining(["match_score", "match_tier"]) } },
        },
      },
    });
  });

  it("runs people searches only inside a saved role", async () => {
    // Staging 14d33ed1: a role chat searched before its role was saved. (The main chat is not
    // offered the people search at all.)
    const inChat = (groupId: string, roleId: string | null = null) => ({
      run: {
        findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: roleId, groupId } })),
      },
    });
    const check = (db: unknown, tool: string, args: Record<string, unknown>) =>
      requireRoleForPeopleSearch(db as never, actor, server, tool, args);
    const people = { query: "Senior SRE Austin", requestedPeople: 1 };
    await expect(check(inChat("role-abc", "role-1"), "agent_run", { query: "Find exactly one" })).rejects.toThrow(/requestedPeople/);
    await expect(check(inChat("role-abc"), "agent_run", people)).rejects.toThrow(/Not searched/);
    // A saved role, a company search, reading a running agent run, or another chat go ahead.
    await expect(check(inChat("role-abc", "role-1"), "agent_run", people)).resolves.toBeUndefined();
    await expect(
      check(inChat("role-abc"), "web_search_exa", { query: "Austin SaaS companies" }),
    ).resolves.toBeUndefined();
    await expect(check(inChat("role-abc"), "agent_run", { runId: "r1" })).resolves.toBeUndefined();
    await expect(check(inChat("team-x"), "agent_run", people)).resolves.toBeUndefined();
  });

  it("finds people only through the agent run: the web search has no people index for the agent", () => {
    // Staging 9be9b522: ten people found through that index reached Results with no grade.
    const schema = {
      type: "object",
      properties: {
        query: { type: "string" },
        category: { type: "string", enum: ["company", "people", "news"] },
      },
    };
    expect(searchSchemaForAgent(server, "web_search_advanced_exa", schema)).toEqual({
      type: "object",
      properties: {
        query: { type: "string" },
        category: { type: "string", enum: ["company", "news"] },
      },
    });
    // One person's profile lookup reads that index, picked by the server.
    const lookup = { query: "https://www.linkedin.com/in/someone", numResults: 1 };
    expect(profileLookupArgs(server, "web_search_advanced_exa", lookup)).toEqual({
      ...lookup,
      category: "people",
    });
    const company = { query: "Austin SaaS companies", category: "company" };
    expect(profileLookupArgs(server, "web_search_advanced_exa", company)).toBe(company);
    expect(
      profileLookupArgs(
        { ...server, endpoint: "https://example.com/mcp" },
        "web_search_advanced_exa",
        lookup,
      ),
    ).toBe(lookup);
  });

  it("tells the agent what to ask next when a finished search returned nobody", () => {
    // Plays 11-27: eight searches asked for fully verified people only and each returned no one.
    const finished = (people: unknown[], status = "completed") => {
      const body = { id: "agent_run_1", status, output: { structured: { people } } };
      return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
    };
    expect(searchThatFoundNobody(finished([]), server.endpoint)).toMatchObject({
      people: [],
      note: SEARCH_RETURNED_NOBODY,
    });
    const one = { name: "Ada Fake", linkedin_url: "https://www.linkedin.com/in/ada-fake" };
    expect(searchThatFoundNobody(finished([one]), server.endpoint)).toBeNull();
    expect(searchThatFoundNobody(finished([], "running"), server.endpoint)).toBeNull();
    // Stage 12-14 thin compiler role: the third round returned one person with no LinkedIn
    // profile; the save refused it and the collection retried 25 times while the request held its
    // search slot, so nothing continued.
    expect(searchThatFoundNobody(finished([{ name: "No Profile" }]), server.endpoint)).toMatchObject({
      people: [],
      note: SEARCH_RETURNED_NOBODY,
    });
    const excluded = new Set(["linkedin:/in/ada-fake"]);
    expect(searchThatFoundNobody(finished([one]), server.endpoint, excluded)).toEqual({
      id: "agent_run_1",
      status: "completed",
      people: [],
      note: "This search returned only profiles excluded from this request. No people were saved.",
    });
    const namesake = { ...one, linkedin_url: "https://www.linkedin.com/in/other-ada" };
    expect(searchThatFoundNobody(finished([one, namesake]), server.endpoint, excluded)).toBeNull();
    expect(searchThatFoundNobody(finished([one], "running"), server.endpoint, excluded)).toBeNull();
  });

  it("offers the agent only the options a run keeps: no own format and no people to grade", async () => {
    const schema = {
      type: "object",
      properties: {
        query: { type: "string" },
        effort: { type: "string", enum: ["low", "auto", "ultra"] },
        outputSchema: { type: "object" },
        systemPrompt: { type: "string" },
        input: {
          type: "object",
          properties: { data: { type: "array" }, exclusion: { type: "array" } },
          required: ["data"],
        },
      },
      required: ["query", "outputSchema"],
    };
    expect(searchSchemaForAgent(server, "agent_run", schema)).toEqual({
      type: "object",
      properties: {
        query: { type: "string" },
        requestedPeople: { type: "integer", minimum: 1 },
        effort: { type: "string", enum: ["low", "auto", "ultra"] },
        input: { type: "object", properties: { exclusion: { type: "array" } }, required: [] },
        // The request's target and the round's acceptance travel with the dispatch (2026-12-06).
        searchTarget: expect.objectContaining({ required: ["initialBudget", "asked"] }),
        roundAccepted: expect.objectContaining({ required: ["summary", "intent"] }),
      },
      allOf: [{ anyOf: [{ required: ["runId"] }, { required: ["requestedPeople"] }] }],
      required: ["query"],
    });
    expect(searchSchemaForAgent(server, "web_search_exa", schema)).toBe(schema);
    // People sent to be graded anyway are left out: a run finds and grades in one go.
    const people = [{ name: "Saved", linkedin_url: "https://www.linkedin.com/in/saved-person" }];
    const prepared = await prepare(fixture(null), {
      query: "Find",
      systemPrompt: "Use fresh searches",
      input: { data: people },
    });
    expect(prepared).toEqual({
      query: "Find",
      input: {},
      budget: { maxCostDollars: 100 },
      outputSchema: AGENT_RUN_PEOPLE_SCHEMA,
    });
  });

  it("reads a finished grading run's rows as a page", () => {
    const rows = [{ name: "A", linkedin_url: "https://www.linkedin.com/in/a", match_score: 80 }];
    const result = (status: string, id = "agent_run_1") => ({
      content: [
        { type: "text", text: JSON.stringify({ id, status, output: { structured: { rows } } }) },
      ],
    });
    const read = (raw: unknown) =>
      classifyRecruitingResearchResult(raw, { providerTaskId: "agent_run_1" });
    expect(read(result("completed"))).toMatchObject({ rows, deliveryState: "accepted" });
    expect(read(result("running")).rows).toBeUndefined();
    expect(read(result("completed", "agent_run_2")).rows).toBeUndefined();
  });

  it("records a finished run's cost once, by run", async () => {
    const createMany = vi.fn(async () => ({ count: 1 }));
    const db = { usageRecord: { createMany } };
    const done = (status: string) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({ id: "agent_run_1", status, costDollars: { total: 0.21 } }),
        },
      ],
    });
    const exa = { ...server, slug: "people-search" };
    await recordAgentRunCost(
      db as never,
      { ...actor, botId: "bot", runId: "run" },
      exa,
      "agent_run",
      done("running"),
    );
    expect(createMany).not.toHaveBeenCalled();
    await recordAgentRunCost(
      db as never,
      { ...actor, botId: "bot", runId: "run" },
      exa,
      "agent_run",
      done("completed"),
    );
    expect(createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        expect.objectContaining({
          provider: "people-search",
          unit: "credits",
          quantity: 0.21,
          costUsd: 0.21,
          costSource: "provider-reported",
          callId: "credits:people-search:agent_run_1",
          runId: "run",
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("does not record non-finite or negative provider dollar receipts", async () => {
    const createMany = vi.fn();
    for (const total of ["Infinity", "NaN", -1]) {
      await recordAgentRunCost(
        { usageRecord: { createMany } } as never,
        actor,
        { ...server, slug: "people-search" },
        "agent_run",
        {
          structuredContent: { id: "invalid", status: "completed", costDollars: { total } },
        },
      );
    }
    expect(createMany).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", "0.25", 0.25],
    ["cancelled", 0, 0],
  ])("settles %s only from its explicit final amount", async (status, total, expected) => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    for (const costDollars of [{}, { total: null }, { total: "" }, { total }]) {
      await recordAgentRunCost(
        { usageRecord: { createMany } } as never,
        actor,
        { ...server, slug: "people-search" },
        "agent_run",
        {
          structuredContent: { id: "agent_run_cost", status, costDollars },
        },
      );
    }
    expect(createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        expect.objectContaining({
          costUsd: expected,
          callId: "credits:people-search:agent_run_cost",
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("leaves other tools and services unchanged", async () => {
    const db = fixture();
    const args = { query: "x" };
    await expect(prepareAgentRun(db as never, actor, server, "web_search_exa", args)).resolves.toBe(
      args,
    );
    await expect(
      prepareAgentRun(
        db as never,
        actor,
        { ...server, endpoint: "https://mcp.example.com/mcp" },
        "agent_run",
        args,
      ),
    ).resolves.toBe(args);
  });
});

const _source: RecruitingSourceRef = {
  id: "human-message:human",
  kind: "original_material",
  anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
  readState: "read",
  readAt: "2026-10-15T00:00:00.000Z",
  quote: "Search this round",
};
const _roleText =
  "<recruiting_role>Synthetic role: implemented geometry; 5+ years.</recruiting_role>";
const mcp = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const _sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("stored result page observations", () => {
  it("keeps a page that names another task, or holds no rows, unknown", () => {
    for (const body of [
      { task_id: "other", rows: [] },
      { task_id: "task", state: "working", done: true, rows: [] },
      { task_id: "task", message: "Completed" },
    ])
      expect(
        classifyRecruitingResearchResult(mcp(body), { providerTaskId: "task" }).deliveryState,
      ).toBe("unknown");
  });

  it("retains malformed rows alongside valid candidates for explicit unresolved indexing", () => {
    const rows = [{ name: { value: "Example", source_id: "source" } }, null, "malformed"];
    expect(
      classifyRecruitingResearchResult(mcp({ rows }), { providerTaskId: "task" }),
    ).toMatchObject({ deliveryState: "accepted", rows });
  });

  it("preserves changing raw cells, sources, opaque cursors and real output IDs", () => {
    const rows = [
      {
        name: { value: "Synthetic Person", source_id: "s1" },
        geometry: { value: null, source_id: "s1" },
        _sources: { s1: "https://example.test/profile" },
      },
    ];
    const body = { rows, next_cursor: "  opaque/游标==  ", output_id: "actual-output" };
    const raw = mcp(body);
    const before = JSON.stringify(raw);
    const first = classifyRecruitingResearchResult(raw, { providerTaskId: "task" });
    expect(first).toMatchObject({
      deliveryState: "accepted",
      providerTaskId: "task",
      rows,
      nextCursor: body.next_cursor,
      outputId: "actual-output",
    });
    expect(JSON.stringify(raw)).toBe(before);
    const changed = classifyRecruitingResearchResult(
      mcp({
        ...body,
        rows: [{ ...rows[0], geometry: { value: "New material", source_id: "s1" } }],
      }),
      { providerTaskId: "task" },
    );
    expect(changed.rows).not.toEqual(first.rows);
    expect(changed.nextCursor).toBe(first.nextCursor);
  });

  it("reads a stored refusal as rejected only for its own task", () => {
    expect(
      classifyRecruitingResearchResult(mcp({ error: "out_of_credits", task_id: "known-task" }), {
        providerTaskId: "known-task",
      }),
    ).toMatchObject({ deliveryState: "rejected", providerTaskId: "known-task" });
    expect(
      classifyRecruitingResearchResult(
        mcp({ error: "out_of_credits", task_id: "unrelated-task" }),
        {
          providerTaskId: "known-task",
        },
      ),
    ).toMatchObject({ deliveryState: "unknown", providerTaskId: "known-task" });
  });
});

describe("retained candidate report projection", () => {
  it.each([
    ["rule_hr7_project_evidence", "Project evidence"],
    ["round3_project_evidence", "Project evidence"],
    ["rule_of_thumb", "Rule of thumb"],
    ["round_trip_support", "Round trip support"],
  ])("labels %s without changing the supplied report cell", (key, label) => {
    const cell = {
      value: "  Round 5: reported finding.\nUnchanged conclusion.  ",
      evidence: "Original supporting quote.",
      reasoning: "Original provider explanation.",
      source_id: "reference",
    };
    const row = { [key]: cell, _sources: { reference: "https://example.test/evidence" } };
    const original = structuredClone(row);
    expect(projectRecruitingCandidateReport(row)).toEqual({
      fields: [
        {
          label,
          value: cell.value,
          evidence: cell.evidence,
          reasoning: cell.reasoning,
          sourceUrls: [row._sources.reference],
        },
      ],
      sourceUrls: [row._sources.reference],
    });
    expect(row).toEqual(original);
  });

  it("keeps supplied values, unknowns and report notes while resolving only real source links", () => {
    expect(
      projectRecruitingCandidateReport({
        name: { value: "Synthetic Person", source_id: "profile" },
        years_swe_approx: { value: 6 },
        geometry: {
          value: null,
          absent: true,
          evidence: "No implementation supplied",
          reasoning: "Needs a code sample",
          source_id: "missing",
        },
        interests: { value: ["systems", true, 2, null] },
        sources: {
          value: [
            "https://example.test/project",
            "javascript:alert(1)",
            "https://user:pass@example.test/private",
          ],
        },
        _sources: {
          profile: "https://example.test/profile",
          missing: "source-without-a-link",
          unused: "https://example.test/unused",
        },
        _internal: "hidden",
        task_id: { value: "private-task" },
        artifactId: "private-artifact",
        shard_ids: ["private-shard"],
        request: { value: "private-request" },
        toolName: "private-tool",
        tool_name: "private-tool",
        connectorId: "private-connector",
        resourceId: "private-resource",
        resourceRevision: 8,
        catalogGroup: "private-catalog",
        clientNonce: "private-nonce",
        arbitrary: { nested: { value: "not report text" } },
      }),
    ).toEqual({
      fields: [
        { label: "Name", value: "Synthetic Person", sourceUrls: ["https://example.test/profile"] },
        { label: "Years swe approx", value: "6", sourceUrls: [] },
        {
          label: "Geometry",
          value: null,
          evidence: "No implementation supplied",
          reasoning: "Needs a code sample",
          sourceUrls: [],
        },
        { label: "Interests", value: "systems\ntrue\n2\nnull", sourceUrls: [] },
        {
          label: "Sources",
          value:
            "https://example.test/project\njavascript:alert(1)\nhttps://user:pass@example.test/private",
          sourceUrls: ["https://example.test/project"],
        },
        {
          label: "Arbitrary",
          value: null,
          structuredValue: { nested: { value: "not report text" } },
          sourceIds: [],
          sourceUrls: [],
          sourceUrlsById: {
            profile: ["https://example.test/profile"],
            missing: [],
            unused: ["https://example.test/unused"],
          },
        },
      ],
      sourceUrls: ["https://example.test/profile", "https://example.test/project"],
    });
  });
  it("keeps annotated and multi-URL report text out of links while retaining exact observations", () => {
    const pages =
      "https://example.test/person ; https://code.example.test/project (identity rejected)";
    const inaccessible = "https://blocked.example.test/person (403 Forbidden)";
    const profile = "https://example.test/person?name=Jane%20Doe#bio";
    expect(
      projectRecruitingCandidateReport({
        pages_read: {
          value: pages,
          evidence: "Original page notes",
          reasoning: "Identity is unresolved",
          source_id: "mixed",
        },
        inaccessible_pages: { value: inaccessible, source_id: "archive" },
        profile: { value: profile },
        _sources: { mixed: pages, archive: "https://archive.example.test/person" },
      }),
    ).toEqual({
      fields: [
        {
          label: "Pages read",
          value: pages,
          evidence: "Original page notes",
          reasoning: "Identity is unresolved",
          sourceUrls: [],
        },
        {
          label: "Inaccessible pages",
          value: inaccessible,
          sourceUrls: ["https://archive.example.test/person"],
        },
        { label: "Profile", value: profile, sourceUrls: [profile] },
      ],
      sourceUrls: ["https://archive.example.test/person", profile],
    });
  });
  it("preserves a supplied absence-only flag and its report explanation", () => {
    expect(
      projectRecruitingCandidateReport({
        robotics_multimodal: {
          absent: true,
          reasoning: "No supporting robotics evidence was supplied",
        },
        code_sample: { absent: false, evidence: "A repository link was supplied" },
        arbitrary: { nested: true, reasoning: "Not a scalar report cell" },
      }),
    ).toEqual({
      fields: [
        {
          label: "Robotics multimodal absent",
          value: "true",
          reasoning: "No supporting robotics evidence was supplied",
          sourceUrls: [],
        },
        {
          label: "Code sample absent",
          value: "false",
          evidence: "A repository link was supplied",
          sourceUrls: [],
        },
        {
          label: "Arbitrary",
          value: null,
          structuredValue: { nested: true, reasoning: "Not a scalar report cell" },
          reasoning: "Not a scalar report cell",
          sourceIds: [],
          sourceUrls: [],
          sourceUrlsById: {},
        },
      ],
      sourceUrls: [],
    });
  });
  it.each([null, "malformed", [], { arbitrary: undefined }])(
    "does not invent an empty report for %j",
    (row) => {
      expect(() => projectRecruitingCandidateReport(row)).toThrow();
    },
  );
});

describe("candidate reports from saved people-search pages", () => {
  // 2026-10-26 02:42: every sources read of a quick-search person failed, because the reader only
  // knew research-task pages.
  it("reads a people-search page's row from its own receipt", async () => {
    const bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        kind: "people_search",
        request: { operation: "save_search", expectedRoleRevision: 3 },
        sources: [{ effectId: "search-1", toolName: "web_search_exa", host: "search.example" }],
        rows: [
          {
            rowIndex: 0,
            sourceEffectId: "search-1",
            row: { name: "Ada Park", linkedin_url: "https://www.linkedin.com/in/ada" },
          },
          {
            rowIndex: 1,
            sourceEffectId: "search-1",
            row: { name: "Sam Reid", current_title: "Research Scientist" },
          },
        ],
        truncated: false,
      }),
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    const row = { id: "page-artifact", hash } as never;
    const read = createRecruitingCandidateReportReader(
      { prisma: {} as never, artifacts: {} as never },
      { spaceId: "s", userId: "u", email: "", isDeploymentOwner: false },
      { artifacts: new Map([["page-artifact", { row, bytes }]]) },
    );
    const source = {
      providerTaskId: null,
      roleRevisionId: "rev-3",
      effectId: "save-1",
      rowIndex: 1,
      artifactRef: { artifactId: "page-artifact", sha256: hash },
      requestCursor: null,
      outputId: null,
      observedAt: "2026-10-26T02:40:37.000Z",
    };
    const { row: saved, report } = await read(source);
    expect(saved).toEqual({ name: "Sam Reid", current_title: "Research Scientist" });
    expect(report).toBeDefined();
    await expect(read({ ...source, rowIndex: 5 })).rejects.toThrow();
  });

  // 2026-10-30 19:23: grade pages from people-search agent runs showed a tier but no reasons.
  it("reads a grading agent run page's row with its reasons", async () => {
    const graded = {
      name: "Ada Park",
      linkedin_url: "https://www.linkedin.com/in/ada",
      match_score: 91,
      match_tier: "Strong",
      fit_reasons: "Leads the USC Korean Student Association",
      concerns: ["Graduation year unknown"],
    };
    const bytes = Buffer.from(
      JSON.stringify({
        request: [
          "__rakazoCatalogTool",
          "direct",
          {
            route: {
              connectorId: "mcp",
              resourceId: "people-search",
              resourceRevision: 1,
              toolName: "agent_run",
            },
            args: { query: "Grade", input: { data: [] } },
          },
        ],
        providerResult: {
          structuredContent: {
            id: "agent_run_1",
            status: "completed",
            output: { structured: { rows: [graded] } },
          },
        },
      }),
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    const read = createRecruitingCandidateReportReader(
      { prisma: {} as never, artifacts: {} as never },
      { spaceId: "s", userId: "u", email: "", isDeploymentOwner: false },
      {
        artifacts: new Map([
          ["grade-artifact", { row: { id: "grade-artifact", hash } as never, bytes }],
        ]),
      },
    );
    const { row, report } = await read({
      providerTaskId: null,
      roleRevisionId: "rev-3",
      effectId: "save-2",
      rowIndex: 0,
      artifactRef: { artifactId: "grade-artifact", sha256: hash },
      requestCursor: null,
      outputId: null,
      observedAt: "2026-10-30T19:18:16.000Z",
    });
    expect(row).toEqual(graded);
    expect(JSON.stringify(report)).toContain("Leads the USC Korean Student Association");
  });
});

describe("foldContactLookups", () => {
  it("keeps found emails and which sources already found nothing, by person", () => {
    // Newest first, as the lookup projection is read.
    const saved = foldContactLookups([
      {
        linkedinUrl: "https://www.linkedin.com/in/no-match",
        emails: [],
        lookups: [
          { provider: "fullenrich", outcome: "failed", detail: "no credits left" },
          { provider: "contactout", outcome: "not_found" },
        ],
      },
      {
        linkedinUrl: "https://www.linkedin.com/in/found",
        emails: [{ address: "a@x.test", type: "work", status: null, provider: "fullenrich" }],
        lookups: [{ provider: "fullenrich", outcome: "found" }],
      },
      {
        linkedinUrl: "https://www.linkedin.com/in/no-match",
        emails: [],
        lookups: [{ provider: "leadmagic", outcome: "not_found" }],
      },
    ]);
    expect([...saved.emails.keys()]).toEqual(["linkedin:/in/found"]);
    // A source that failed (no credits) has not searched yet, so it may still run. Answers
    // written before sources were named by place still count.
    expect(saved.searched.get("linkedin:/in/no-match")).toEqual(new Set([2, 3]));
    expect(saved.emails.get("linkedin:/in/found")).toEqual([
      { address: "a@x.test", type: "work", status: null },
    ]);    // A source that answered gave every address it had, so it is not asked again either.
    expect(saved.searched.get("linkedin:/in/found")).toEqual(new Set([1]));
  });

  it("keeps a lookup still running when its call ended, unless a newer one answered", () => {
    const pending = (slug: string, job: string) => ({
      linkedinUrl: `https://www.linkedin.com/in/${slug}`,
      emails: [],
      lookups: [{ source: 1, outcome: "pending", detail: "IN_PROGRESS", job }],
    });
    // Newest first: the newer lookup for "answered" found nothing, so its old job is done.
    const saved = foldContactLookups([
      pending("running", "job-new"),
      {
        linkedinUrl: "https://www.linkedin.com/in/answered",
        emails: [],
        lookups: [{ source: 1, outcome: "not_found" }],
      },
      pending("running", "job-old"),
      pending("answered", "job-old"),
    ]);
    expect(saved.jobs).toEqual(new Map([["linkedin:/in/running", "job-new"]]));
    expect(saved.searched.get("linkedin:/in/answered")).toEqual(new Set([1]));
  });
  it("reads only the people asked for and shares one read between parallel lists", async () => {
    const findMany = vi.fn(async () => []);
    const facts = vi.fn(async () => []);
    const prisma = {
      $queryRaw: facts,
      recruitingCandidateOccurrence: { findMany },
    } as never;
    const actor = { userId: "user", spaceId: "space" };
    const keys = ["linkedin:/in/someone", "source-row:list:3"];
    const [first, second] = await Promise.all([
      lookedUpContacts(prisma, actor, keys),
      lookedUpContacts(prisma, actor, [...keys].reverse()),
    ]);
    // One read of the lookup projection and one of the imported lists.
    expect(facts).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledTimes(1);
    const [, ...scope] = facts.mock.calls[0] as never as unknown[];
    expect(JSON.stringify(scope)).toContain("person_handle IN");
    expect(JSON.stringify(scope)).toContain('"someone"');
    expect(JSON.stringify((findMany.mock.calls[0] as never)[0])).toContain("source-row:list:3");
    // Each caller adds to its own copy.
    expect(first.emails).not.toBe(second.emails);
    // A later read sees lookups saved since.
    await lookedUpContacts(prisma, actor, keys);
    expect(facts).toHaveBeenCalledTimes(2);
  });

  // 11-12: a list imported with emails lost them, so Outreach paid for a lookup, found nothing
  // and asked the recruiter for the address the list already had.
  it("counts an imported list's addresses as known contact emails, after lookups", async () => {
    const lookup = {
      linkedinUrl: "https://www.linkedin.com/in/found",
      emails: [{ address: "found@x.test", type: "work", status: null, provider: "fullenrich" }],
      lookups: [{ provider: "fullenrich", outcome: "found" }],
    };
    // Imported rows with an address, as their saved rows hold it.
    const imported = [
      { candidateKey: "source-row:import:0", email: "noah@x.test", linkedinUrl: null },
      {
        candidateKey: "linkedin:/in/found",
        email: "list@x.test",
        linkedinUrl: "https://www.linkedin.com/in/found",
      },
    ];
    const prisma = {
      $queryRaw: vi.fn(async () => [lookup]),
      recruitingCandidateOccurrence: { findMany: vi.fn(async () => imported) },
    } as never;
    const { emails } = await lookedUpContacts(prisma, { userId: "list-user", spaceId: "space" });
    expect(bestLookedUpEmail(emails, null, "source-row:import:0")?.address).toBe("noah@x.test");
    // A lookup's result stands; the list only fills in people it lacks.
    expect(
      bestLookedUpEmail(emails, "https://www.linkedin.com/in/found", "linkedin:/in/found")?.address,
    ).toBe("found@x.test");
    expect(bestLookedUpEmail(emails, null, "linkedin:/in/none")).toBeUndefined();
  });
});
