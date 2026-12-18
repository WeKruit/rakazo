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
