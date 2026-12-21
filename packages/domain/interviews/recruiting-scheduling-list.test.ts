import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import type { RoleFence } from "../roles/recruiting-role-fences.js";
import { failedRoleFences, fenceThreadRole } from "../roles/recruiting-role-fences.js";
import type * as Scope from "../../db/src/scope.js";

vi.mock("../roles/recruiting.js", () => ({
  getRecruitingWorkspace: async () => ({
    role: { id: "role", revision: 1, currentRevisionId: "revision" },
  }),
}));
vi.mock("../../db/src/scope.js", async (original) => ({
  ...(await original<typeof Scope>()),
  assertSpaceMembership: async () => undefined,
}));
const { listRecruitingSchedulingPlans } = await import("./recruiting-scheduling.js");

describe("listRecruitingSchedulingPlans", () => {
  it("checks no grant for a role's effects that are not availability reads", async () => {
    const effect = (id: string, toolName: string) => ({
      id,
      kind: "tool",
      status: "completed",
      updatedAt: new Date(0),
      request: {
        route: { connectorId: "mcp", resourceId: "server", resourceRevision: 1, toolName },
        args: {},
      },
      result: { structuredContent: { data: [] } },
      run: { botId: "bot", initialRecruitingRoleRevisionId: "revision" },
    });
    const transaction = vi.fn();
    const prisma = {
      externalEffect: {
        findMany: async () => [effect("a", "agent_run"), effect("b", "list_crm_candidates")],
      },
      thread: { findFirst: async () => ({ id: "thread" }) },
      $transaction: transaction,
    } as unknown as PrismaClient;
    const result = await listRecruitingSchedulingPlans(
      prisma,
      { userId: "user", spaceId: "space" } as never,
      { threadId: "thread" },
    );
    expect(result).toEqual({ plans: [], slots: [], partial: false });
    expect(transaction).not.toHaveBeenCalled();
  });
  it("is not partial when a role has many other effects but few plans", async () => {
    const other = Array.from({ length: 150 }, (_, index) => ({
      id: `other-${index}`,
      kind: "tool",
      status: "completed",
      updatedAt: new Date(0),
      request: {},
      result: null,
      run: { botId: "bot", initialRecruitingRoleRevisionId: "revision" },
    }));
    const findMany = vi.fn(async ({ where, take }: { where: { kind: unknown }; take: number }) =>
      where.kind === "recruiting_scheduling_plan" ? [] : other.slice(0, take),
    );
    const prisma = {
      externalEffect: { findMany },
      thread: { findFirst: async () => ({ id: "thread" }) },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;
    const result = await listRecruitingSchedulingPlans(
      prisma,
      { userId: "user", spaceId: "space" } as never,
      { threadId: "thread" },
    );
    expect(result.partial).toBe(false);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ kind: "recruiting_scheduling_plan" }),
      }),
    );
  });
  it("refuses the plans when the conversation's role changed while they were read", async () => {
    const findFirst = vi.fn(async () => null);
    const prisma = {
      externalEffect: { findMany: async () => [] },
      thread: { findFirst },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;
    const workspace = { role: { id: "role", revision: 2, currentRevisionId: "revision" } };
    await expect(
      listRecruitingSchedulingPlans(prisma, { userId: "user", spaceId: "space" } as never, {
        threadId: "thread",
        workspace: workspace as never,
      }),
    ).rejects.toThrow();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "thread",
          activeRecruitingRoleId: "role",
          activeRecruitingRole: { archivedAt: null, revision: 2 },
        }),
      }),
    );
  });
  it("checks an account read's deferred fences in one read and names each failed conversation", async () => {
    const role = (id: string, extra = {}) => ({
      activeRecruitingRole: {
        id,
        revision: 2,
        crmBindingEffectId: "binding",
        archivedAt: null,
        ...extra,
      },
    });
    const findMany = vi.fn(async () => [
      { id: "kept", ...role("a") },
      { id: "switched", ...role("other") },
      { id: "revised", ...role("c", { revision: 3 }) },
      { id: "rebound", ...role("d", { crmBindingEffectId: "new" }) },
      { id: "archived", ...role("e", { archivedAt: new Date() }) },
    ]);
    const fences: RoleFence[] = [];
    const prisma = { thread: { findFirst: vi.fn(), findMany } } as unknown as PrismaClient;
    const actor = { userId: "user", spaceId: "space" };
    for (const [threadId, roleId] of [
      ["kept", "a"],
      ["switched", "b"],
      ["revised", "c"],
      ["rebound", "d"],
      ["archived", "e"],
      ["missing", "f"],
    ] as const)
      await fenceThreadRole(
        prisma,
        actor,
        { threadId, roleId, revision: 2, crmBindingEffectId: "binding" },
        fences,
      );
    expect(prisma.thread.findFirst).not.toHaveBeenCalled();
    expect([...(await failedRoleFences(prisma, actor, fences))].sort()).toEqual([
      "archived",
      "missing",
      "rebound",
      "revised",
      "switched",
    ]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
