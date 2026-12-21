import { RecruitingRoleCandidateSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { RoleCandidatesSources } from "./recruiting-reads.js";
import { mergeRoleCandidates } from "./recruiting-reads.js";

const CRM_TOTAL = 120;
const CRM_PAGE = 50;

const crmRow = (n: number) =>
  ({
    candidateId: `crm-${n}`,
    name: `Person ${n}`,
    email: `person${n}@example.test`,
    linkedinUrl: n === 0 ? "https://linkedin.com/in/saved" : null,
    title: null,
    location: null,
    stage: null,
    contactStatus: null,
    outreachStatus: "not contacted",
    phone: null,
    serverId: "crm",
    organizationId: "org",
  }) as never;

/** A CRM that pages like the live one and records every page it is asked for. */
function pagedSources() {
  const reads: number[] = [];
  const sources: RoleCandidatesSources = {
    sourced: async () =>
      ({
        items: [
          {
            candidateKey: "saved",
            name: "Saved",
            title: null,
            location: null,
            linkedinUrl: "https://www.linkedin.com/in/saved/",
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
        crmTarget: { target: {} },
      }) as never,
    sourcedIdentities: async () => [
      { key: "saved", linkedinUrl: "https://www.linkedin.com/in/saved/", crmCandidateId: "crm-0" },
    ],
    crm: async (_target, offset) => {
      reads.push(offset);
      const end = Math.min(CRM_TOTAL, offset + CRM_PAGE);
      return {
        status: "ok",
        rows: Array.from({ length: end - offset }, (_, index) => crmRow(offset + index)),
        total: CRM_TOTAL,
      };
    },
  };
  return { reads, sources };
}

describe("mergeRoleCandidates pages the CRM instead of reading it all", () => {
  it("displays a live role CRM match over observed and learned addresses", async () => {
    const { sources } = pagedSources();
    const saved = await sources.sourced(undefined, 1);
    Object.assign(saved.items[0]!, {
      email: "observed@example.test", emailSource: "candidate_record",
      contactLookup: { address: "learned@example.test", type: "work", status: "DELIVERABLE" },
    });
    const result = await mergeRoleCandidates({ threadId: "thread" }, { ...sources, sourced: async () => saved });
    expect(result.items[0]).toMatchObject({
      email: "person0@example.test", emailSource: "live_crm", observedEmail: "observed@example.test",
    });
  });
  it("keeps a pending lookup in the role directory without another CRM read", async () => {
    const { sources, reads } = pagedSources();
    const saved = await sources.sourced(undefined, 1);
    saved.items[0]!.contactLookup = "still_looking";
    const result = await mergeRoleCandidates({ threadId: "thread" }, {
      ...sources, sourced: async () => saved,
    });
    expect(RecruitingRoleCandidateSchema.shape.sourced.parse(result.items[0]?.sourced))
      .toMatchObject({ candidateKey: "saved", contactLookup: "still_looking" });
    expect(reads).toEqual([0]);
  });
  it("does not report the CRM raw row count as a unique-person total for incomplete coverage", async () => {
    const { sources } = pagedSources();
    const saved = await sources.sourced(undefined, 1);
    const page = await mergeRoleCandidates(
      { threadId: "thread" },
      {
        ...sources,
        sourced: async () => ({ ...saved, total: 0, items: [] }),
        sourcedIdentities: async () => [],
      },
    );
    expect(page.total).toBeNull();
    expect(page.nextCursor).not.toBeNull();
  });
  it("keeps the sourced identity when the query matches only its current CRM name", async () => {
    const { sources } = pagedSources();
    const saved = await sources.sourced(undefined, 1);
    const page = await mergeRoleCandidates(
      { threadId: "thread", query: "Person 0" },
      {
        ...sources,
        sourced: async (_cursor, _limit, keys?: readonly string[]) =>
          keys?.includes("saved") ? saved : { ...saved, items: [], total: 0 },
        sourcedIdentities: async () => [
          { key: "saved", crmCandidateId: "crm-0", matchesQuery: false },
        ],
        crm: async () => ({ status: "ok", rows: [crmRow(0)], total: 1 }),
      },
    );
    expect(page).toMatchObject({
      total: 1,
      items: [
        {
          key: "sourced:saved",
          sourced: { candidateKey: "saved" },
          crm: { candidateId: "crm-0" },
        },
      ],
    });
  });

  it("reads one CRM page per request and walks every person exactly once", async () => {
    const { reads, sources } = pagedSources();
    const keys: string[] = [];
    const totals: (number | null)[] = [];
    let cursor: string | undefined;
    let requests = 0;
    do {
      const before = reads.length;
      const page = await mergeRoleCandidates(
        { threadId: "thread", limit: CRM_PAGE, ...(cursor ? { cursor } : {}) },
        sources,
      );
      requests++;
      expect(reads.length - before).toBe(1);
      keys.push(...page.items.map((item) => item.key));
      totals.push(page.total);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && requests < 20);
    // The saved person is matched to CRM row 0, so it is listed once, on the saved side.
    expect(keys[0]).toBe("sourced:saved");
    expect(keys).not.toContain("crm:crm-0");
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(CRM_TOTAL);
    expect(reads).toEqual([0, 50, 100]);
    expect(totals.every((total) => total === null)).toBe(true);
  });

  it("keeps later CRM pages reachable when no one on the first page matches the search", async () => {
    const { reads, sources } = pagedSources();
    const first = await mergeRoleCandidates(
      { threadId: "thread", limit: 10, query: "Person 57" },
      sources,
    );
    const second = await mergeRoleCandidates(
      { threadId: "thread", limit: 10, query: "Person 57", cursor: first.nextCursor! },
      sources,
    );
    expect(second.items).toMatchObject([{ name: "Person 57" }]);
    expect(reads).toEqual([0, 50]);
  });
});
