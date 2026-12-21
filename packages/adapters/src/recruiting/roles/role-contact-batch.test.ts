import { beforeEach, describe, expect, it, vi } from "vitest";
import { boundDirectApprovalRequest } from "@rakazo/core";
import { FindEmailsInput } from "../candidates/contact-lookup.js";

const list = vi.fn();
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  listRecruitingCandidates: list,
}));

const { nextRoleContactBatch } = await import("./role-contact-batch.js");

const person = (index: number) => ({
  candidateKey: `key-${index}`,
  name: `Person ${index}`,
  company: "Acme",
  linkedinUrl: `https://www.linkedin.com/in/person-${index}`,
});

describe("nextRoleContactBatch", () => {
  beforeEach(() => {
    list.mockReset();
    // 120 people over two pages, read in Results order.
    list.mockImplementation(async (_prisma, _actor, input: { cursor?: string }) =>
      input.cursor
        ? { items: Array.from({ length: 20 }, (_, i) => person(100 + i)), nextCursor: null }
        : { items: Array.from({ length: 100 }, (_, i) => person(i)), nextCursor: "page-2" },
    );
  });

  it("pages the role itself and skips people a source already looked up", async () => {
    const saved = {
      jobs: new Map(),
      emails: new Map([
        [
          "linkedin:/in/person-0",
          [{ address: "a@b.co", type: "work", status: null, provider: "fullenrich" }],
        ],
      ]),
      searched: new Map([["linkedin:/in/person-1", new Set(["fullenrich"])]]),
    } as never;
    const batch = await nextRoleContactBatch(
      {} as never,
      { spaceId: "s", userId: "u" },
      "role",
      110,
      saved,
    );
    expect(list).toHaveBeenCalledTimes(2);
    expect(batch.people).toHaveLength(50);
    expect(batch.people[0]!.name).toBe("Person 2");
    expect(batch.alreadyLookedUp).toBe(2);
    expect(batch.remaining).toBe(58);
  });

  it("reports nothing left once the first N are looked up", async () => {
    const searched = new Map(
      Array.from({ length: 10 }, (_, i) => [`linkedin:/in/person-${i}`, new Set(["fullenrich"])]),
    );
    const batch = await nextRoleContactBatch(
      {} as never,
      { spaceId: "s", userId: "u" },
      "role",
      10,
      {
        jobs: new Map(),
        emails: new Map(),
        searched,
      } as never,
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(batch).toMatchObject({ people: [], remaining: 0, alreadyLookedUp: 10 });
  });

  it("continues a requested address kind through untried sources and existing jobs", async () => {
    const key = (i: number) => "linkedin:/in/person-" + i;
    const batch = await nextRoleContactBatch({} as never, { spaceId: "s", userId: "u" }, "role", 5, {
      jobs: new Map([[key(3), "paid"]]),
      emails: new Map([
        [key(0), [{ address: "a@example.org", type: "personal", status: null }]],
        [key(1), [{ address: "b@example.org", type: "work", status: null }]],
      ]),
      searched: new Map([[key(0), new Set([1])], [key(2), new Set([1, 2])],
        [key(3), new Set([1, 2])], [key(4), new Set([2])]]),
    }, { want: "work" });
    expect(batch.people.map((row) => row.name)).toEqual(["Person 0", "Person 3", "Person 4"]);
  });

  it("expands two role batches and replays their receipts without private provider arguments", async () => {
    const { connectorReadArgs, connectorReadDone } = await import("@rakazo/agent/tools/connector-steps");
    const scope = { spaceId: "s", userId: "u", threadId: "t" };
    const route = { connectorId: "mcp", toolName: "native_find_emails", resourceId: "server", resourceRevision: 1 };
    const tool = { name: "mcp__contacts__find_emails", route };
    const input = { next_from_role: 100, want: "work", recheck: true };
    const call = (invocationId: string) => ({ operationId: "run", invocationId, scope }) as never;
    const rows = Array.from({ length: 100 }, (_, i) => ({ linkedinUrl: person(i).linkedinUrl,
      emails: [], lookups: [1, 2].map((source) => ({ source, outcome: "not_found" })) }));
    const effects: unknown[] = [];
    const findMany = vi.fn(async () => effects);
    const deps = { prisma: {
      thread: { findFirst: async () => ({ activeRecruitingRoleId: "role" }) },
      externalEffect: { findMany, findUnique: async () => null, updateMany: async () => null },
      recruitingCandidateOccurrence: { findMany: async () => [] },
      $queryRaw: async () => rows,
    } } as never;
    const read = (id: string, args = input) => connectorReadArgs(deps)(call(id), tool, args);
    const people = [{ name: "Person", linkedin_url: person(0).linkedinUrl }];
    await expect(read("mixed", { ...input, people } as typeof input)).rejects.toThrow(/^Correct the contact lookup input.*Pass exactly one of people or next_from_role/s);
    const stale = { scope: { ...scope, roleId: "other" } } as never;
    await expect(connectorReadArgs(deps)(stale, tool, input)).rejects.toThrow(/role changed/i);
    expect(findMany).not.toHaveBeenCalled();
    for (const [id, offset] of [["a", 0], ["b", 50]] as const) {
      const turn = call(id);
      const before = await connectorReadArgs(deps)(turn, tool, input);
      if (!("args" in before)) throw new Error("Missing batch");
      const { people } = FindEmailsInput.parse(before.args);
      expect(people?.map((p) => p.name)).toEqual(rows.slice(offset, offset + 50).map((_, i) => person(offset + i).name));
      expect(before.args).toEqual({ want: "work", recheck: true, people });
      effects.push({ idempotencyKey: JSON.stringify(["pi-tool", "main", id]),
        request: boundDirectApprovalRequest(route, before.args, "__rakazoCatalogTool"),
        contactLookupFacts: rows.slice(offset, offset + 50) });
      const raw = { structuredContent: { people, summary: { looked_up: 50, paid_lookups: 50 } } };
      const result = await connectorReadDone(deps)(turn, tool, id, raw, raw);
      expect(result).toMatchObject({ structuredContent: { summary: {
        already_looked_up: offset, ...(offset ? {} : { not_looked_up: 50, next_step: expect.stringContaining("next_from_role") }),
      } } });
      expect(await read(id)).toMatchObject({ args: before.args });
    }
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      spaceId: "s", runId: "run", status: "completed",
      contactLookupFacts: { some: { ...scope, serverId: "server", serverRevision: 1 } },
    } }));
    expect(await read("end")).toMatchObject({ result: { structuredContent: {
      people: [], summary: { looked_up: 0, paid_lookups: 0, already_looked_up: 100 },
    } } });
    expect(await read("ordinary", { ...input, recheck: false })).toHaveProperty("result");
  });
});

it("keeps same-name people without profiles distinct while looking up eligible people", async () => {
  list.mockResolvedValueOnce({
    items: [
      { ...person(0), name: "Sam", linkedinUrl: null },
      { ...person(1), name: "Sam", linkedinUrl: null },
      { ...person(2), name: "Sam", linkedinUrl: null, email: "saved@example.test" },
      person(3),
    ],
  });
  const contact = {
    address: "sam@example.test",
    type: "personal",
    status: "verified",
    origin: "profile",
  };
  const batch = await nextRoleContactBatch({} as never, { spaceId: "s", userId: "u" }, "role", 4, {
    jobs: new Map(),
    searched: new Map(),
    emails: new Map([["key-1", [contact]]]),
  } as never);
  expect(batch.people.map((row) => row.name)).toEqual(["Person 3"]);
  expect(batch.withoutProfile).toEqual([
    { candidateKey: "key-0", outcome: "no_profile", emails: [] },
    { candidateKey: "key-1", outcome: "found", emails: [contact] },
    {
      candidateKey: "key-2",
      outcome: "found",
      emails: [{ address: "saved@example.test", origin: "saved", type: null, status: null }],
    },
  ]);
});
