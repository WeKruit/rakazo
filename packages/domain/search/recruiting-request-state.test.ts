import { describe, expect, it, vi } from "vitest";

const facts = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("./recruiting-request-progress.js", async (actual) => ({
  requestSearchRunning: (await actual<typeof import("./recruiting-request-progress.js")>()).requestSearchRunning,
  roleRequestFacts: vi.fn(async () => new Map([["role", facts.value]])),
  supersededSearch: vi.fn(async () => "search-before-change"),
}));
vi.mock("./recruiting-assessments.js", () => ({
  shownPeopleRecheck: vi.fn(async () => ({ notStarted: ["shown"], running: [], finishedWithoutResult: [] })),
}));
import { roleRequestState } from "./recruiting-request-state.js";

describe("roleRequestState", () => {
  it("lists the people behind the one count, and every verified person the chat has not shown", async () => {
    // Big-ask plays 12-08: the role reported 45 from a chat footer while the request counted 81, and
    // Kruit said there was no per-person list of who counted.
    facts.value = {
      progress: { requestId: "r", target: 3, counted: 2, verifiedAwaitingPresentation: 1, remaining: 0, stopped: false },
      searching: true,
      candidates: new Map([
        ["shown", { state: "verified" }],
        ["waiting", { state: "verified" }],
        ["open", { state: "pending" }],
        ["out", { state: "ineligible" }],
        ["extra", { state: "verified" }],
      ]),
      // Round J 12-09: verified people found beyond N, credited to no request, were never posted.
      // Prod 12-20: they count too; the Results table is enough (user 12-19).
      unclaimed: ["extra"],
      qualifiedAwaiting: new Set(["waiting"]),
      shownInList: new Map([["shown", 2], ["waiting", null], ["open", 1], ["out", 1], ["extra", null]]),
      inRequest: new Set(["shown", "open", "out"]),
      grades: new Map([["shown", "Strong"], ["waiting", "Promising"]]),
      openRequirements: new Map([["open", ["Remote, US"]]]),
      // Round BG mandarin: the count was already confirmed-only, but no read said so.
      countedOnlyOnceConfirmed: ["Fluent Mandarin"],
      awaitingLanguageChecks: 0,
      beingChecked: new Map(),
    };
    const db = {
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [
          { candidateKey: "shown", name: "Ada" },
          { candidateKey: "waiting", name: "Bo" },
          { candidateKey: "open", name: "Cy" },
        ]),
      },
    };
    const state = await roleRequestState(db as never, { userId: "u", spaceId: "s" }, "role", "detailed");
    expect(state).toMatchObject({
      requestId: "r",
      target: 3,
      counted: 3,
      remaining: 0,
      searching: true,
      chatLists: 2,
      notCounting: 1,
      // Round AR mandarin: the role waited at 35/40 for 21 pending people no check was working on.
      notCountingAwaitingChecks: 0,
      qualifyingNotShownInChat: [
        { name: "Bo", candidateKey: "waiting", grade: "Promising", shownInList: null },
        { candidateKey: "extra", shownInList: null },
      ],
      countedPeople: [
        { name: "Ada", shownInList: 2 },
        { name: "Bo", shownInList: null },
        { candidateKey: "extra", shownInList: null },
      ],
      notCountingPeople: [{ name: "Cy", unconfirmed: ["Remote, US"] }],
      // Round AM change-mid: the role waited for a search started before a must-have was added,
      // and people saved after the change were never re-checked.
      runningSearchForEarlierRequirements: true,
      needingRecheck: ["shown"],
      countedOnlyOnceConfirmed: ["Fluent Mandarin"],
    });
    expect(state?.countedPeople).toHaveLength(state!.counted);
  });

  it("does not read a stopped request as searching while its run is being cancelled", async () => {
    // Round AS pause: stopped at 07:16:08 but searching stayed true for 80 s, so Kruit told the
    // recruiter the pause was not confirmed.
    facts.value = {
      progress: { requestId: "r", target: 50, counted: 38, remaining: 12, stopped: true, activeSearchRunId: "run" },
      searching: true,
      candidates: new Map(),
      unclaimed: [],
      qualifiedAwaiting: new Set(),
      shownInList: new Map(),
      inRequest: new Set(),
      grades: new Map(),
      openRequirements: new Map(),
      countedOnlyOnceConfirmed: [],
      awaitingLanguageChecks: 0,
      beingChecked: new Map(),
    };
    const db = { recruitingCandidateOccurrence: { findMany: vi.fn(async () => []) } };
    const state = await roleRequestState(db as never, { userId: "u", spaceId: "s" }, "role");
    expect(state).toMatchObject({ stopped: true, searching: false });
    expect(state).not.toHaveProperty("runningSearchForEarlierRequirements");
    expect(state).not.toHaveProperty("countedOnlyOnceConfirmed");
  });
});
