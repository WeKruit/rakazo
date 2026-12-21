import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("@rakazo/domain/search", async (orig) => ({
  ...(await orig<object>()),
  shownPeopleRecheck: async () => ({
    notStarted: ["linkedin:/in/kept", "linkedin:/in/lost", "linkedin:/in/never"],
    running: [],
    finishedWithoutResult: [],
  }),
  rolePreferredCriteria: async () => [],
  shownPreferenceChecks: async () => ({ missing: [], unavailable: 0 }),
}));
const { recheckShownPeople } = await import("./recheck-shown.js");

it("re-reads people whose full text is on their saved page, and never sends an unreadable page to the paid search", async () => {
  // A deep-search page: the search's own result had no text, the save kept it on the row.
  const bytes = Buffer.from(JSON.stringify({
    kind: "people_search",
    rows: [{ rowIndex: 0, sourceEffectId: "src", row: { linkedin_url: "https://www.linkedin.com/in/kept", _profile_text: "Kept full profile" } }],
  }));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const page = (artifactId: string, artifactHash: string) => ({ artifactId, artifactHash, observedAt: new Date(0), effect: { runId: "run" } });
  const prisma = {
    recruitingCandidateOccurrence: {
      findMany: vi.fn(async () => [
        { candidateKey: "linkedin:/in/kept", rowIndex: 0, profileSourceEffectId: "src", page: page("art", hash) },
        { candidateKey: "linkedin:/in/lost", rowIndex: 0, profileSourceEffectId: "src2", page: page("gone", "h") },
      ]),
    },
    externalEffect: { findMany: vi.fn(async () => []) },
    artifact: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "art" ? { id: "art", storageKey: "k", size: bytes.byteLength, hash, runId: "run", groupId: null, botId: null } : null),
    },
  };
  const dispatch = vi.fn(async () => undefined);
  const result = await recheckShownPeople(
    prisma as never,
    { spaceId: "s", userId: "u", roleId: "r" },
    dispatch,
    new AbortController().signal,
    { get: async () => bytes } as never,
  );
  expect(dispatch.mock.calls).toEqual([
    [{ roleId: "r", candidateKeys: ["linkedin:/in/kept"], automatic: "saved", preferencesOnly: undefined }],
    [{ roleId: "r", candidateKeys: ["linkedin:/in/never"], automatic: "search", preferencesOnly: undefined }],
  ]);
  expect(result.failures).toEqual([
    { candidateKeys: ["linkedin:/in/lost"], reason: "The saved profile page could not be read." },
  ]);
});
