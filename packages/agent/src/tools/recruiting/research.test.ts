import { RecruitingResearchAgentInputSchema, RecruitingResearchToolInputSchema, type RecruitingResearchToolInput } from "@rakazo/contracts";
import { parseConnectorToolArgs } from "@rakazo/adapters/modules/lazy-tool-catalog";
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

vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  saveRecruiterSuppliedContact: async () => ({ roleId: "role" }),
}));
vi.mock("@rakazo/adapters/modules/recruiting-tools", async (original) => ({
  ...(await original<typeof import("@rakazo/adapters/modules/recruiting-tools")>()),
  importRecruitingCandidateCsv: async () => ({ roleId: "role" }),
}));

it.each([
  { operation: "save_contact", linkedinUrl: "https://www.linkedin.com/in/test", email: "known@example.test" },
  { operation: "import_csv", roleId: "role", expectedRoleRevision: 1, artifactId: "file",
    mapping: { name: "Name", email: "Email", linkedinUrl: "Profile" } },
] satisfies RecruitingResearchToolInput[])("honors enrichProfiles on $operation and replay", async (input) => {
  const prisma = {
    run: { findFirst: async () => ({ id: "run" }) },
    thread: { findFirst: async () => ({ activeRecruitingRoleId: "role" }) },
    externalEffect: { updateMany: async () => ({ count: 1 }) },
  };
  const enqueue = vi.fn();
  const tool = researchTool({ prisma, artifacts: {}, events: {}, jobs: { enqueue } } as never);
  for (const enrichProfiles of [false, undefined, true]) {
    enqueue.mockClear();
    const args = { ...input, ...(enrichProfiles === undefined ? {} : { enrichProfiles }) } satisfies RecruitingResearchToolInput;
    expect(RecruitingResearchAgentInputSchema.parse(args)).toEqual(args);
    expect(RecruitingResearchToolInputSchema.parse(args)).toEqual(args);
    expect(parseConnectorToolArgs(tool.parameters as Record<string, unknown>, args)).toEqual(args);
    const claim = vi.fn().mockResolvedValueOnce({ effectId: "save" }).mockResolvedValueOnce({
      effectId: "save", duplicate: { status: "completed", result: { roleId: "role" } },
    });
    const call = { scope: { threadId: "thread", botId: "bot" }, invocationId: "call",
      services: { effects: { claim, complete: vi.fn() } } } as never;
    const saved = await tool.run(args, call);
    expect(claim).toHaveBeenCalledWith(expect.objectContaining({ request: args }));
    expect(saved).toMatchObject({ roleId: "role", profileRead: enrichProfiles === false ? "skipped" : "started" });
    const replay = await tool.run(args, call);
    if (enrichProfiles === false) expect(replay).toEqual(saved);
    expect(enqueue).toHaveBeenCalledTimes(enrichProfiles === false ? 0 : 1);
  }
});
