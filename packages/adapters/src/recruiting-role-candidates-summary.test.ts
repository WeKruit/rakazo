import { describe, expect, it } from "vitest";
import type { RoleCandidatesSources } from "./recruiting-reads.js";
import { mergeRoleCandidates } from "./recruiting-reads.js";

const crmRow = (n: number) =>
  ({
    candidateId: `crm-${n}`,
    name: `Person ${n}`,
    email: `person${n}@example.test`,
    linkedinUrl: null,
    title: null,
    location: null,
    stage: null,
    contactStatus: null,
    outreachStatus: "not contacted",
    phone: null,
    serverId: "crm",
    organizationId: "org",
  }) as never;

describe("mergeRoleCandidates with a first-page CRM read", () => {
  it("keeps the union unknown until a complete role identity read and offers the next page", async () => {
    const sources: RoleCandidatesSources = {
      sourced: async () =>
        ({
          items: [],
          nextCursor: null,
          total: 3,
          counts: { shortlisted: 0 },
          crmTarget: { target: {} },
        }) as never,
      sourcedIdentities: async () => [],
      crm: async () => ({
        status: "ok",
        rows: Array.from({ length: 50 }, (_, n) => crmRow(n)),
        total: 882,
      }),
    };
    const page = await mergeRoleCandidates({ threadId: "thread", limit: 50 }, sources);
    expect(page.items).toHaveLength(50);
    expect(page.total).toBeNull();
    expect(page.nextCursor).not.toBeNull();
  });
});

it("retains the already-owned saved profile in a role candidate summary without another lookup", async () => {
  const profile = {
    personKey: "person",
    provider: "test",
    fetchedAt: "2026-10-30T00:00:00Z",
    headline: "Engineer",
    profileImageUrl: null,
    experience: [],
    education: [],
  };
  const page = await mergeRoleCandidates(
    { threadId: "thread", limit: 50 },
    {
      sourced: async () =>
        ({
          roleId: "role",
          roleRevisionId: "revision",
          items: [
            {
              candidateKey: "person",
              name: "Avery Example",
              title: "Engineer",
              location: null,
              linkedinUrl: null,
              savedProfile: profile,
              latestSource: null,
              match: null,
              ranking: undefined,
              shortlisted: false,
              shortlistedAt: null,
            },
          ],
          nextCursor: null,
          total: 1,
          counts: { shortlisted: 0 },
          crmTarget: null,
        }) as never,
      sourcedIdentities: async () => [],
      crm: async () => ({ status: "ok", rows: [] }),
    },
  );
  expect(page.items[0]?.sourced?.savedProfile).toEqual(profile);
});

it("reads only the named saved people, without the CRM side, for a streamed save", async () => {
  // User 12-10: each saved person streams to the open page; the page reads just that person.
  const calls: unknown[][] = [];
  let crmReads = 0;
  const page = await mergeRoleCandidates(
    { threadId: "thread", limit: 50, sort: "recent", candidateKeys: ["person"] },
    {
      sourced: async (...args) => {
        calls.push(args);
        return {
          items: [{ candidateKey: "person", name: "Avery Example", title: null, location: null, linkedinUrl: null,
            latestSource: null, match: { tier: null, rank: null, score: null }, shortlisted: false, shortlistedAt: null }],
          nextCursor: "more",
          total: 1,
          counts: { shortlisted: 0 },
          crmTarget: { target: {} },
        } as never;
      },
      sourcedIdentities: async () => [],
      crm: async () => {
        crmReads += 1;
        return { status: "ok", rows: [] };
      },
    },
  );
  expect(calls).toEqual([[undefined, 1, ["person"]]]);
  expect(crmReads).toBe(0);
  expect(page.items.map((item) => item.key)).toEqual(["sourced:person"]);
  expect(page.nextCursor).toBeNull();
});
