import { describe, expect, it } from "vitest";
import { openAddressWhenPoolEmpty, queueOpeningAddresses } from "./open-sending-address.js";

function fake(held: number) {
  const orders: Array<{ userId: string; pack: number; firstName: string; lastName: string; status: string }> = [];
  return {
    orders,
    prisma: {
      sendingMailboxAssignment: { count: async () => held },
      user: { findUnique: async () => ({ name: "Noah Q Liu" }) },
      accountMailboxOrder: {
        createMany: async ({ data }: { data: typeof orders }) => {
          const fresh = data.filter((row) => !orders.some((o) => o.userId === row.userId && o.pack === row.pack));
          orders.push(...fresh.map((row) => ({ ...row, status: "pending" })));
          return { count: fresh.length };
        },
        findMany: async () => orders.filter((o) => o.status === "pending").map(({ userId }) => ({ userId })),
      },
    },
  };
}

// Local Noah play 12-20: an empty pool left the account with no address and the send stalled.
describe("openAddressWhenPoolEmpty", () => {
  it("records one address request under the account's name when it holds none", async () => {
    const { prisma, orders } = fake(0);
    expect(await openAddressWhenPoolEmpty(prisma as never, "u1")).toBe(true);
    expect(await openAddressWhenPoolEmpty(prisma as never, "u1")).toBe(false);
    expect(orders).toEqual([{ userId: "u1", pack: 0, firstName: "Noah", lastName: "Q Liu", status: "pending" }]);
    const queued: unknown[] = [];
    expect(await queueOpeningAddresses(prisma as never, { enqueue: async (job) => void queued.push(job) })).toBe(1);
    expect(queued).toHaveLength(1);
  });

  it("asks for nothing while the account holds an address", async () => {
    const { prisma, orders } = fake(1);
    expect(await openAddressWhenPoolEmpty(prisma as never, "u1")).toBe(false);
    expect(orders).toEqual([]);
  });
});
