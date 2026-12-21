import { expect, it, vi } from "vitest";
import { readRoleState } from "@rakazo/adapters/modules/recruiting/candidates/candidate-page";
import { researchTool } from "./research.js";

vi.mock("@rakazo/adapters/modules/recruiting/candidates/candidate-page", () => ({
  readRoleState: vi.fn(),
}));

it("reports remaining sourcing independently of first-ten review on a published round replay", async () => {
  const prisma = {
    run: { findFirst: async () => ({ id: "run", threadId: "thread", botId: "bot" }) },
    thread: { findFirst: async () => ({ activeRecruitingRoleId: "role" }) },
    externalEffect: { findFirst: async () => ({
      id: "effect", runId: "run", status: "completed", result: { roleId: "role", candidateKeys: ["a"] },
    }) },
    message: { findFirst: async () => ({ id: "list" }) },
  };
  const tool = researchTool({ prisma, events: {} } as never);
  const replay = (state: object) => {
    vi.mocked(readRoleState).mockResolvedValueOnce({
      target: 12, counted: 10, remaining: 2, stopped: false, searching: false,
      people: { shownInChat: 10, countedUnconfirmed: 0, qualifyingNotShownInChat: 0 },
      ...state,
    } as never);
    return tool.run({ operation: "calibration_round" }, { scope: {}, invocationId: "call" } as never);
  };
  expect(await replay({ awaitingFirstTenReview: true })).toMatchObject({
    requestAuthorized: expect.any(String),
    requestAfterList: { awaitingFirstTenReview: true, remaining: 2 },
  });
  for (const state of [
    { stopped: true }, { searching: true }, { remaining: 0 }, { remaining: null },
    { limit: "account" }, { limit: "request_budget" }, { limit: "provider" },
  ]) expect(await replay(state)).not.toHaveProperty("requestAuthorized");
});
