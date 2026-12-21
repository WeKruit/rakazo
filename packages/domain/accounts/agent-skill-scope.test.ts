import { IsolationError, type PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { readSkillConversation } from "./agent-skill-scope.js";

const owner = { spaceId: "space", userId: "user" };
const bot = { name: "Main", spawnKey: "onboarding:first" };
const role = { ...owner, id: "a", archivedAt: null };
const thread = { groupId: "group", bot, activeRecruitingRole: role };

it("publishes by active role even when two conversations share a bot", async () => {
  const findFirst = vi
    .fn()
    .mockResolvedValueOnce(thread)
    .mockResolvedValueOnce({
      ...thread,
      activeRecruitingRole: { ...role, id: "b" },
    });
  const prisma = { thread: { findFirst } } as unknown as PrismaClient;
  for (const id of ["a", "b"]) {
    const scope = await readSkillConversation(prisma, owner, id);
    const OR = [{ roleIds: { isEmpty: true } }, { roleIds: { has: id } }];
    expect(scope.publication).toEqual({ ...owner, enabled: true, OR });
    expect(scope.management).toEqual({ ...owner, source: "user", OR });
  }
});

it.each([{ archivedAt: new Date() }, { spaceId: "other" }, { userId: "other" }])(
  "excludes role-only skills for an archived or foreign role %j",
  async (change) => {
    const findFirst = async () => ({ ...thread, activeRecruitingRole: { ...role, ...change } });
    const prisma = { thread: { findFirst } } as unknown as PrismaClient;
    const scope = await readSkillConversation(prisma, owner, "thread");
    expect(scope.roleId).toBeNull();
    expect(scope.publication).toEqual({ ...owner, enabled: true, roleIds: { isEmpty: true } });
  },
);

it("keeps account management independent of a linked role", async () => {
  const findFirst = async () => ({ ...thread, groupId: "recruiting-global-user" });
  const prisma = { thread: { findFirst } } as unknown as PrismaClient;
  expect(await readSkillConversation(prisma, owner, "global")).toMatchObject({
    accountWide: true,
    roleId: null,
    management: { ...owner, source: "user" },
  });
});

it("rejects a thread outside the requesting user and space", async () => {
  const findFirst = vi.fn().mockResolvedValue(null);
  const prisma = { thread: { findFirst } } as unknown as PrismaClient;
  await expect(readSkillConversation(prisma, owner, "foreign")).rejects.toThrow(IsolationError);
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: { ...owner, id: "foreign" } }),
  );
});
