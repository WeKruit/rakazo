import { beforeEach, describe, expect, it, vi } from "vitest";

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
