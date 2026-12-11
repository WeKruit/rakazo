import type { Actor } from "@rakazo/contracts";
import { ReadRecruitingViewInput } from "@rakazo/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { readRecruitingView } from "./recruiting-read-view.js";

const reads = vi.hoisted(() => ({
  workspace: vi.fn(),
  candidates: vi.fn(),
  research: vi.fn(),
}));
vi.mock("./recruiting.js", () => ({
  getRecruitingWorkspace: reads.workspace,
  listRecruitingCandidates: reads.candidates,
  listRecruitingResearch: reads.research,
}));
const actor = {
  userId: "test-user",
  spaceId: "test-space",
  email: "test@example.test",
  isDeploymentOwner: false,
} satisfies Actor;
const fence = vi.hoisted(() => vi.fn());
const deps = { prisma: { thread: { findFirst: fence } }, artifacts: {} } as unknown as Parameters<
  typeof readRecruitingView
>[0];
const workspace = { role: { id: "role" }, revision: { id: "revision" }, crmTarget: null };
const page = { roleId: "role", roleRevisionId: "revision", items: [] };
const input = {
  kind: "candidates" as const,
  threadId: "thread",
  roleId: "role",
  roleRevisionId: "revision",
  query: { limit: 30 },
};
beforeEach(() => {
  vi.resetAllMocks();
  reads.workspace.mockResolvedValue(workspace);
  reads.candidates.mockResolvedValue(page);
  reads.research.mockResolvedValue({ observations: [] });
  fence.mockResolvedValue({ id: "thread" });
});

it("returns a candidate view only after a fresh scoped post-read binding check", async () => {
  const result = await readRecruitingView(deps, actor, input);
  expect(result).toEqual({ kind: "candidates", workspace, data: page });
  // One full workspace read; the post-read check is one row on the same binding.
  expect(reads.workspace).toHaveBeenCalledTimes(1);
  expect(reads.candidates).toHaveBeenCalledWith(deps, actor, { roleId: "role", limit: 30 });
  expect(fence).toHaveBeenCalledWith({
    where: {
      id: "thread",
      spaceId: actor.spaceId,
      userId: actor.userId,
      activeRecruitingRole: { id: "role", currentRevisionId: "revision", archivedAt: null },
    },
    select: { id: true },
  });
  expect(reads.workspace.mock.invocationCallOrder[0]).toBeLessThan(
    reads.candidates.mock.invocationCallOrder[0]!,
  );
  expect(fence.mock.invocationCallOrder[0]).toBeGreaterThan(
    reads.candidates.mock.invocationCallOrder[0]!,
  );
});
it("does not read a role outside the initially authorized thread binding", async () => {
  reads.workspace.mockResolvedValue({ ...workspace, role: { id: "other" } });
  expect((await readRecruitingView(deps, actor, input)).data).toBeNull();
  expect(reads.candidates).not.toHaveBeenCalled();
});
it.each(["role", "revision", "missing"])(
  "discards candidate data when the post-read binding changes: %s",
  async (change) => {
    const next = change === "missing" ? null : { ...workspace, [change]: { id: "changed" } };
    reads.workspace.mockResolvedValueOnce(workspace).mockResolvedValueOnce(next);
    fence.mockResolvedValue(null);
    expect(await readRecruitingView(deps, actor, input)).toEqual({
      kind: "candidates",
      workspace: next,
      data: null,
    });
  },
);
it.each(["roleId", "roleRevisionId"])(
  "rejects mismatched candidate data provenance: %s",
  async (field) => {
    reads.candidates.mockResolvedValue({ ...page, [field]: "other" });
    expect((await readRecruitingView(deps, actor, input)).data).toBeNull();
  },
);
it.each(["initial", "post-read"])(
  "propagates account/Space denial at %s without returning data",
  async (phase) => {
    const denied = new Error("Scope denied");
    if (phase === "post-read") fence.mockRejectedValueOnce(denied);
    else reads.workspace.mockRejectedValueOnce(denied);
    await expect(readRecruitingView(deps, actor, input)).rejects.toBe(denied);
    if (phase === "initial") expect(reads.candidates).not.toHaveBeenCalled();
  },
);
it("discards research on a concurrent role revision change", async () => {
  reads.workspace
    .mockResolvedValueOnce(workspace)
    .mockResolvedValueOnce({ ...workspace, revision: { id: "next" } });
  fence.mockResolvedValue(null);
  const result = await readRecruitingView(deps, actor, {
    kind: "research",
    threadId: "thread",
    roleId: "role",
    roleRevisionId: "revision",
  });
  expect(result.data).toBeNull();
  expect(reads.research).toHaveBeenCalledWith(deps.prisma, actor, { roleId: "role", offset: 0 });
});
it("rejects role overrides and unbounded candidate reads at the contract boundary", () => {
  expect(ReadRecruitingViewInput.safeParse({ ...input, query: { roleId: "other" } }).success).toBe(
    false,
  );
  expect(ReadRecruitingViewInput.safeParse({ ...input, query: { limit: 201 } }).success).toBe(
    false,
  );
});
it("rechecks session authorization after data reads before returning any view", async () => {
  const stillAuthorized = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(readRecruitingView(deps, actor, input, stillAuthorized)).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  expect(stillAuthorized).toHaveBeenCalledTimes(2);
  expect(reads.candidates).toHaveBeenCalledOnce();
});
it("never starts data reads for an already revoked session", async () => {
  await expect(readRecruitingView(deps, actor, input, async () => false)).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  expect(reads.candidates).not.toHaveBeenCalled();
});

it("requests bounded research pages and revalidates authorization on each page", async () => {
  const researchInput = {
    kind: "research" as const,
    threadId: "thread",
    roleId: "role",
    roleRevisionId: "revision",
  };
  reads.research.mockImplementation(async (_prisma, _actor, { offset }) => ({
    observations: Array.from({ length: offset === 0 ? 200 : 5 }, (_, id) => ({
      effectId: `${offset + id}`,
    })),
  }));
  const authorized = vi.fn(async () => true);
  const first = await readRecruitingView(deps, actor, researchInput, authorized);
  const next = await readRecruitingView(deps, actor, { ...researchInput, offset: 200 }, authorized);
  expect(first.data?.observations).toHaveLength(200);
  expect(next.data?.observations).toHaveLength(5);
  expect(reads.research).toHaveBeenNthCalledWith(1, deps.prisma, actor, {
    roleId: "role",
    offset: 0,
  });
  expect(reads.research).toHaveBeenNthCalledWith(2, deps.prisma, actor, {
    roleId: "role",
    offset: 200,
  });
  expect(authorized).toHaveBeenCalledTimes(4);
  expect(ReadRecruitingViewInput.safeParse({ ...researchInput, offset: -1 }).success).toBe(false);
  expect(ReadRecruitingViewInput.safeParse({ ...researchInput, offset: 0.5 }).success).toBe(false);
  expect(ReadRecruitingViewInput.safeParse({ ...input, offset: 200 }).success).toBe(false);
});
it("refuses a later research page after session revocation", async () => {
  const researchInput = {
    kind: "research" as const,
    threadId: "thread",
    roleId: "role",
    roleRevisionId: "revision",
  };
  const authorized = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  await readRecruitingView(deps, actor, researchInput, authorized);
  await expect(
    readRecruitingView(deps, actor, { ...researchInput, offset: 200 }, authorized),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(reads.research).toHaveBeenCalledOnce();
});
it("reads a first open for the conversation's current role and names it", async () => {
  const { roleId: _role, roleRevisionId: _revision, ...first } = input;
  expect(ReadRecruitingViewInput.safeParse(first).success).toBe(true);
  expect(ReadRecruitingViewInput.safeParse({ ...first, roleId: "role" }).success).toBe(false);
  expect(await readRecruitingView(deps, actor, first)).toEqual({
    kind: "candidates",
    workspace,
    data: page,
  });
  expect(reads.candidates).toHaveBeenCalledWith(deps, actor, { roleId: "role", limit: 30 });
  reads.workspace.mockResolvedValue(null);
  expect((await readRecruitingView(deps, actor, first)).data).toBeNull();
});
