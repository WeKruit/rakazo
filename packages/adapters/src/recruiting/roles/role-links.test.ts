import { expect, it, vi } from "vitest";
import { personLinkBlocks, roleLinkBlocks } from "./role-links.js";

it("shows only this user's named roles, in the order named", async () => {
  const findMany = vi.fn().mockResolvedValue([
    { id: "r2", title: "Data Engineer", sourceThread: { groupId: "g2" } },
    { id: "r1", title: "ML Lead", sourceThread: { groupId: "g1" } },
  ]);
  const blocks = await roleLinkBlocks(
    { recruitingRole: { findMany } } as never,
    { spaceId: "s", userId: "u" },
    ["r1", "r2", "other"],
  );
  expect(findMany.mock.calls[0]![0].where).toEqual({
    id: { in: ["r1", "r2", "other"] },
    spaceId: "s",
    userId: "u",
  });
  expect(blocks).toEqual([
    { kind: "role_link", groupId: "g1", title: "ML Lead" },
    { kind: "role_link", groupId: "g2", title: "Data Engineer" },
  ]);
});

it("opens each named person in their own role at the asked tab, never in another user's role", async () => {
  const roles = [{ id: "r1", title: "ML Lead", sourceThread: { groupId: "g1" } }];
  const findMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
    roles.filter((role) => where.id.in.includes(role.id)),
  );
  const blocks = await personLinkBlocks(
    { recruitingRole: { findMany } } as never,
    { spaceId: "s", userId: "u" },
    [
      { roleId: "r1", candidateKey: "linkedin:ada", name: "Ada", tab: "interview" },
      { roleId: "r1", candidateKey: "crm:42", name: "Ben", tab: "emails" },
      { roleId: "other", candidateKey: "linkedin:eve", name: "Eve", tab: "profile" },
    ],
  );
  expect(blocks).toEqual([
    {
      kind: "role_link",
      groupId: "g1",
      title: "ML Lead",
      person: { name: "Ada", detail: "interview.sourced:linkedin:ada" },
    },
    {
      kind: "role_link",
      groupId: "g1",
      title: "ML Lead",
      person: { name: "Ben", detail: "thread.crm:42" },
    },
  ]);
});
