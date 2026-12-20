import { type RecruitingCandidateSubsetResult, RecruitingCandidateSubsetResultSchema } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import { candidatesTool } from "./candidates.js";
import type { RecruitingToolDeps } from "./turn.js";

const mocks = vi.hoisted(() => ({ read: vi.fn(), turn: vi.fn(), publish: vi.fn() }));
vi.mock("@rakazo/adapters/modules/recruiting/candidates/candidates-tool", () => ({
  executeRecruitingCandidatesTool: mocks.read,
}));
vi.mock("./turn.js", () => ({ loadTurn: mocks.turn }));
vi.mock("../../runtime/run-projection.js", () => ({ publishMessage: mocks.publish }));

const result: RecruitingCandidateSubsetResult = {
  operation: "subset",
  roleId: "role",
  roleRevisionId: "r2",
  criterion: "covered an incident",
  round: 1,
  count: 0,
  complete: true,
  members: [],
  otherReviewed: [{ candidateKey: "one", name: "One" }],
  unresolvedKeys: [],
  populationCount: 1,
};
const run = {
  id: "run",
  threadId: "thread",
  userId: "user",
  botId: "bot",
  spaceId: "space",
  trigger: "user",
};
const turn = {
  run,
  thread: { id: "thread", activeRecruitingRoleId: "role", groupId: "group" },
  turnMessage: { role: "user" },
  accountWide: false,
};
const call = { invocationId: "invocation", operationId: "run" } as ToolCall;
const block = { kind: "candidate_subset", result, groupId: "group" };

describe("showing a candidate evidence subset", () => {
  it("saves the same typed result into the role conversation once and restores the saved result on a duplicate publication", async () => {
    const findFirst = vi.fn(async () => ({ id: "message", blocks: [block] }));
    const published = {
      details: result,
      content: [{type:"text", text:JSON.stringify({...RecruitingCandidateSubsetResultSchema.parse(result), source:{surface:"role_chat", path:"/app/g/group?m=message"}})}],
    };
    const deps = {
      artifacts: {},
      prisma: { message: { findFirst } },
    } as unknown as RecruitingToolDeps;
    mocks.turn.mockResolvedValue(turn);
    mocks.read.mockResolvedValue(result);
    mocks.publish.mockResolvedValueOnce({ id: "message" }).mockRejectedValueOnce({ code: "P2002" });
    const tool = candidatesTool(deps);
    const args = { operation: "subset", show: true };
    expect(await tool.run(args, call)).toEqual(published);
    expect(mocks.publish).toHaveBeenCalledWith(
      deps,
      run,
      "bot",
      [block],
      undefined,
      "candidate-subset:run:invocation",
    );
    expect(await tool.run(args, call)).toEqual(published);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        threadId: "thread",
        clientNonce: "candidate-subset:run:invocation",
        runId: "run",
        role: "bot",
        botId: "bot",
      },
      select: { id: true, blocks: true },
    });
  });
  it("links an account-chat report to the selected role's Results", async () => {
    const actor = { userId: "user", spaceId: "space" };
    mocks.turn.mockResolvedValue({
      ...turn,
      actor,
      accountWide: true,
      thread: { id: "thread", activeRecruitingRoleId: null, groupId: "recruiting-global-account" },
    });
    mocks.read.mockResolvedValue(result);
    mocks.publish.mockResolvedValue({ id: "global-message" });
    const findMany = vi.fn(async () => [
      { id: "role", title: "Role", sourceThread: { groupId: "role-group" } },
    ]);
    const deps = {
      artifacts: {},
      prisma: { recruitingRole: { findMany } },
    } as unknown as RecruitingToolDeps;
    const published = await candidatesTool(deps).run({ operation: "subset", show: true }, call);
    expect(published).toEqual({
      details: result,
      content: [{type:"text", text:JSON.stringify({...RecruitingCandidateSubsetResultSchema.parse(result),
        source:{surface:"conversation",path:"/app/g/recruiting-global-account?m=global-message"}})}],
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["role"] }, ...actor } }),
    );
    expect(mocks.publish).toHaveBeenLastCalledWith(
      deps,
      run,
      "bot",
      [{ ...block, groupId: "role-group" }],
      undefined,
      "candidate-subset:run:invocation",
    );
  });
  it.each([
    { show: false, trigger: "user", turnMessage: { role: "user" } },
    { show: true, trigger: "bot_message", turnMessage: { role: "user" } },
    { show: true, trigger: "recruiting_research", turnMessage: { role: "user" } },
    { show: true, trigger: "follow_up", turnMessage: undefined },
  ])(
    "keeps ordinary and private reads out of the visible conversation",
    async ({ show, trigger, turnMessage }) => {
      mocks.publish.mockClear();
      mocks.turn.mockResolvedValue({ ...turn, run: { ...run, trigger }, turnMessage });
      mocks.read.mockResolvedValue(result);
      const deps = { artifacts: {}, prisma: {} } as unknown as RecruitingToolDeps;
      expect(await candidatesTool(deps).run({ operation: "subset", show }, call)).toEqual(result);
      expect(mocks.publish).not.toHaveBeenCalled();
    },
  );
  it("reads every person of a role in Kruit's brief list, while a page shown to the recruiter stays ten (simulated 2026-12-06, ref-17)", async () => {
    // ref-17: Kruit's brief read of a 15-person role came back as its ten Strong people and Kruit
    // said the whole first round was Strong.
    mocks.turn.mockResolvedValue({
      ...turn,
      accountWide: true,
      thread: { id: "thread", activeRecruitingRoleId: null, groupId: "recruiting-global-account" },
    });
    mocks.read.mockReset();
    mocks.read.mockResolvedValue({ items: [] });
    const deps = { artifacts: {}, prisma: {} } as unknown as RecruitingToolDeps;
    await candidatesTool(deps).run({ operation: "list", roleId: "role", brief: true }, call);
    expect(mocks.read.mock.calls[0]![2]).not.toHaveProperty("limit");
    await candidatesTool(deps).run({ operation: "list", roleId: "role" }, call);
    expect(mocks.read.mock.calls[1]![2]).toMatchObject({ limit: 10 });
  });

  it("says a list's show posted nothing when the page was not posted", async () => {
    // Round AT solo: asked to re-post two people, the role ran list with show:true in its own chat,
    // where show posts nothing, and told the recruiter the cards were above.
    mocks.turn.mockResolvedValue(turn);
    mocks.read.mockResolvedValue({ items: [{ candidateKey: "one", name: "One" }] });
    mocks.publish.mockClear();
    const deps = { artifacts: {}, prisma: {} } as unknown as RecruitingToolDeps;
    const output = (await candidatesTool(deps).run(
      { operation: "list", roleId: "role", query: "One", show: true },
      call,
    )) as Record<string, unknown>;
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(output.posted).toMatch(/^Nothing was posted/);
  });
});
