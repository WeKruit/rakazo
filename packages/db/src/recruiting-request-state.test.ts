import { describe, expect, it, vi } from "vitest";

const facts = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("./recruiting-request-progress.js", () => ({
  roleRequestFacts: vi.fn(async () => new Map([["role", facts.value]])),
}));
import { roleRequestState } from "./recruiting-request-state.js";

describe("roleRequestState", () => {
  it("lists the people behind the one count, and every verified person the chat has not shown", async () => {
    // Big-ask plays 12-08: the role reported 45 from a chat footer while the request counted 81, and
    // Kruit said there was no per-person list of who counted.
    facts.value = {
      progress: { requestId: "r", target: 3, counted: 1, verifiedAwaitingPresentation: 1, remaining: 1, stopped: false },
      searching: true,
      candidates: new Map([
        ["shown", { state: "verified" }],
        ["waiting", { state: "verified" }],
        ["open", { state: "pending" }],
        ["out", { state: "ineligible" }],
        ["extra", { state: "verified" }],
      ]),
      // Round J 12-09: verified people found beyond N, credited to no request, were never posted.
      unclaimed: ["extra"],
      qualifiedAwaiting: new Set(["waiting"]),
      shownInList: new Map([["shown", 2], ["waiting", null], ["open", 1], ["out", 1], ["extra", null]]),
      grades: new Map([["shown", "Strong"], ["waiting", "Promising"]]),
      openRequirements: new Map([["open", ["Remote, US"]]]),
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
      verified: 2,
      remaining: 1,
      searching: true,
      chatLists: 2,
      // Round Q 12-10: agents counted names by hand ("Strong (27)" over 28 names) and could not say
      // how many distinct people the chat had shown.
      verifiedByGrade: { Strong: 1, Promising: 1 },
      shownInChat: 3,
      pendingCount: 1,
      verifiedNotShownInChat: [
        { name: "Bo", candidateKey: "waiting", grade: "Promising", shownInList: null },
        { candidateKey: "extra", shownInList: null },
      ],
      counted: [
        { name: "Ada", shownInList: 2 },
        { name: "Bo", shownInList: null },
      ],
      pending: [{ name: "Cy", unconfirmed: ["Remote, US"] }],
    });
    expect(state?.counted).toHaveLength(state!.verified);
  });
});
