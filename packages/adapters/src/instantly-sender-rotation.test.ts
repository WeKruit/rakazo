import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import type { InstantlyRest } from "./instantly-native-writes.js";
import { spreadOverAccountSenders } from "./instantly-sender-rotation.js";

const context = { userId: "u1", spaceId: "s1" };
const row = (email: string) => ({
  email,
  displayName: "Maya Chen",
  domain: email.split("@")[1]!,
  attached: false,
  emailProvider: null,
});
const account = (email: string, ready = true, name = "Maya") => ({
  email,
  first_name: name,
  last_name: "Chen",
  status: ready ? 1 : 2,
  setup_pending: false,
});

function fixture(accounts: Record<string, unknown>, campaign: Record<string, unknown>) {
  const patches: unknown[] = [];
  let held = { ...campaign };
  const rest = vi.fn<InstantlyRest>(async (method, path, body) => {
    if (path.startsWith("/accounts/")) return accounts[decodeURIComponent(path.slice(10))] as never;
    if (method === "PATCH") {
      patches.push(body);
      held = { ...held, ...(body as object) };
      return held as never;
    }
    return held as never;
  });
  const prisma = {
    recruitingSendingMailbox: {
      findMany: vi.fn(async () => Object.keys(accounts).map(row)),
    },
  } as unknown as PrismaClient;
  return { rest, prisma, patches };
}

it("puts every ready address of the account on the campaign, leaving out one not ready or renamed", async () => {
  const f = fixture(
    {
      "a@one.test": account("a@one.test"),
      "b@two.test": account("b@two.test"),
      "c@three.test": account("c@three.test", false),
      "d@four.test": account("d@four.test", true, "Other"),
    },
    { id: "c1", email_list: ["a@one.test"] },
  );
  const campaign = await spreadOverAccountSenders(f.prisma, f.rest, context, {
    id: "c1",
    email_list: ["a@one.test"],
  });
  expect(f.patches).toEqual([{ email_list: ["a@one.test", "b@two.test"] }]);
  expect(campaign.email_list).toEqual(["a@one.test", "b@two.test"]);
});

it("changes nothing when the campaign already carries them, or the account has none ready", async () => {
  const same = fixture({ "a@one.test": account("a@one.test") }, {});
  const kept = { id: "c1", email_list: ["A@one.test"] };
  expect(await spreadOverAccountSenders(same.prisma, same.rest, context, kept)).toBe(kept);
  const none = fixture({ "c@three.test": account("c@three.test", false) }, {});
  const left = { id: "c2", email_list: ["c@three.test"] };
  expect(await spreadOverAccountSenders(none.prisma, none.rest, context, left)).toBe(left);
  expect([...same.patches, ...none.patches]).toEqual([]);
});

it("takes pool addresses one at a time while today's room is short of the send, then stops", async () => {
  vi.resetModules();
  const held = ["a@one.test"];
  const pool = ["p1@pool.test", "p2@pool.test", "p3@pool.test"];
  vi.doMock("@rakazo/domain/accounts", async (load) => ({
    ...(await load<typeof import("@rakazo/domain/accounts")>()),
    claimPoolMailboxForSend: vi.fn(async () => {
      const email = pool.shift();
      if (!email) return null;
      held.push(email);
      return { email, poolLeft: pool.length };
    }),
  }));
  vi.doMock("./instantly-senders.js", () => ({
    adoptAssignedSenders: vi.fn(async () => held),
    confirmedSendingMailboxes: vi.fn(async () => held.map((email) => ({ email, displayName: "Maya Chen" }))),
    sendingMailboxState: vi.fn(async () => ({ usable: true, displayName: "Maya Chen" })),
    // Each address may send 30 a day; the first one has sent all of its 30 today.
    sendingToday: vi.fn(async (_rest: unknown, list: string[]) => ({
      limit: 30 * list.length,
      sent: 30,
      left: 30 * list.length - 30,
      resetsAt: "x",
    })),
  }));
  const { addSendersForToday } = await import("./instantly-sender-rotation.js");
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const prisma = { sendingMailboxAssignment: { updateMany } } as unknown as PrismaClient;
  let list = ["a@one.test"];
  const rest = vi.fn<InstantlyRest>(async (method, _path, body) => {
    if (method === "PATCH") list = (body as { email_list: string[] }).email_list;
    return { id: "c1", email_list: list } as never;
  });
  const start = { id: "c1", email_list: list, sendingToday: { limit: 30, sent: 30, left: 0, resetsAt: "x" } };
  const sent = await addSendersForToday(prisma, rest, { ...context, runId: "r" } as never, "srv", start, 45);
  expect(sent.email_list).toEqual(["a@one.test", "p1@pool.test", "p2@pool.test"]);
  expect(sent.sendingToday?.left).toBe(60);
  expect(updateMany).toHaveBeenCalledWith({
    where: { email: "p1@pool.test", userId: "u1" },
    data: { displayName: "Maya Chen" },
  });
  expect(pool).toEqual(["p3@pool.test"]);
  vi.doUnmock("@rakazo/domain/accounts");
  vi.doUnmock("./instantly-senders.js");
});
