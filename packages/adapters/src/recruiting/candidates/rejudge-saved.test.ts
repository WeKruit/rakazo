import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { quickFindings } from "../search/quick-search.js";
import { preferenceCheckNotice, savedProfileTexts } from "./rejudge-saved.js";

describe("preferenceCheckNotice", () => {
  it("keeps a partial answer distinct from a checked preference without evidence", () => {
    const findings = quickFindings(
      [{ id: "a", statement: "Retail" }, { id: "b", statement: "Packaging" }],
      new Map([["a", { level: "silent", confidence: 1, against: 0 }]]),
      "https://example.test/profile",
    );
    const notice = preferenceCheckNotice(["person"], new Map([["person", "profile"]]), [
      { candidateKey: "person", findings },
    ]);
    expect(notice).toContain("1 could not be checked in full");
    expect(notice).toContain("Findings from this attempt");
    const [person] = JSON.parse(notice.slice(notice.indexOf("["), notice.lastIndexOf("]") + 1));
    expect(person.niceToHaves).toEqual([
      { requirement: "Retail", status: "insufficient", evidence: "" },
      { requirement: "Packaging", status: "insufficient", evidence: "", verificationIssue: "read_failed" },
    ]);
  });

  it("counts only the profiles the judge read and names why each other person was not read", () => {
    const finding = {
      id: "p",
      statement: "Retail packaging",
      status: "confirmed" as const,
      evidence: "quote",
      sourceUrls: [],
    };
    const text = preferenceCheckNotice(
      ["read", "judge-silent", "no-text"],
      new Map([
        ["read", "full profile"],
        ["judge-silent", "full profile"],
      ]),
      [{ candidateKey: "read", findings: [finding] }],
    );
    expect(text).toContain("the judge read the saved full profile of 1 of these 3 people");
    expect(text).toContain("1 lacked full text, 1 could not be checked");
    expect(text).toContain("Grades and Best match order are unchanged");
    expect(text).not.toContain("for each");
    const people = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
    expect(people).toEqual([
      {
        candidateKey: "read",
        niceToHaves: [{ requirement: "Retail packaging", status: "confirmed", evidence: "quote" }],
      },
      {
        candidateKey: "judge-silent",
        niceToHaves: "not read: the judge returned no answer for the saved full profile",
      },
      { candidateKey: "no-text", niceToHaves: "not read: no saved full profile text" },
    ]);
  });
});

describe("savedProfileTexts", () => {
  it("reads the full text kept on the saved page, bound to the person's own row and source, and reports a page it could not read", async () => {
    // The page a deep search saved: withPublicProfiles put each person's full text on the row.
    const bytes = Buffer.from(JSON.stringify({
      kind: "people_search",
      rows: [
        { rowIndex: 0, sourceEffectId: "src", row: { linkedin_url: "https://www.linkedin.com/in/ada", _profile_text: "Ada full profile" } },
        { rowIndex: 1, sourceEffectId: "other", row: { linkedin_url: "https://www.linkedin.com/in/bo", _profile_text: "another search's text" } },
        { rowIndex: 2, sourceEffectId: "src", row: { linkedin_url: "https://www.linkedin.com/in/someone-else", _profile_text: "not Cy" } },
      ],
    }));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const page = (artifactId: string, artifactHash: string) => ({ artifactId, artifactHash, observedAt: new Date(0), effect: { runId: "run" } });
    const occurrences = [
      { candidateKey: "linkedin:/in/ada", rowIndex: 0, profileSourceEffectId: "src", page: page("art", hash) },
      { candidateKey: "linkedin:/in/bo", rowIndex: 1, profileSourceEffectId: "src", page: page("art", hash) },
      { candidateKey: "linkedin:/in/cy", rowIndex: 2, profileSourceEffectId: "src", page: page("art", hash) },
      { candidateKey: "linkedin:/in/dee", rowIndex: 0, profileSourceEffectId: "src2", page: page("gone", "h") },
    ];
    const findFirst = vi.fn(async ({ where }: { where: { id: string; spaceId: string; userId: string } }) =>
      where.id === "art" && where.spaceId === "s" && where.userId === "u"
        ? { id: "art", storageKey: "k", size: bytes.byteLength, hash, runId: "run", groupId: null, botId: null }
        : null);
    const get = vi.fn(async () => bytes);
    const prisma = {
      recruitingCandidateOccurrence: { findMany: vi.fn(async () => occurrences) },
      externalEffect: { findMany: vi.fn(async () => []) },
      artifact: { findFirst },
    };
    const unreadable = new Set<string>();
    const texts = await savedProfileTexts(
      prisma as never,
      { spaceId: "s", userId: "u" },
      "role",
      occurrences.map((o) => o.candidateKey),
      { artifacts: { get } as never, unreadable },
    );
    expect([...texts]).toEqual([["linkedin:/in/ada", "Ada full profile"]]);
    // One read of the saved page for everyone on it; no contents read is paid for.
    expect(get).toHaveBeenCalledTimes(1);
    expect([...unreadable].sort()).toEqual(["linkedin:/in/bo", "linkedin:/in/cy", "linkedin:/in/dee"]);
    const notice = preferenceCheckNotice(["linkedin:/in/dee"], texts, [], unreadable);
    expect(notice).toContain("not read: the saved profile page could not be read");
  });
});
