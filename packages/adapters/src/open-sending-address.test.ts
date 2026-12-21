import { describe, expect, it } from "vitest";
import { fulfilMailboxOrders } from "./mailbox-orders.js";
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

it.each(["lost response", "restart", "incomplete response", "incomplete quote", "refused", "cancelled during read"])(
  "reconciles a free order after %s without placing it twice",
  async (scenario) => {
    const domain = "example.test";
    const email = `test@${domain}`;
    const restart = scenario === "restart";
    const order = {
      firstName: "Test",
      status: restart ? "ordering" : "pending",
      email: restart ? email : null,
      error: null as string | null,
    };
    let posts = 0;
    let held = false;
    const items = [{ domain, email_provider: 1, email: `other@${domain}`, first_name: "Test" }];
    const deps = {
      simulate: scenario === "incomplete quote",
      prisma: {
        accountMailboxPurchase: { findUnique: async () => null },
        accountMailboxOrder: {
          findUnique: async () => ({ ...order }),
          findMany: async () => [],
          updateMany: async ({ where, data }: { where: { status?: string }; data: object }) => {
            if (typeof where.status === "string" && where.status !== order.status) return { count: 0 };
            Object.assign(order, data);
            return { count: 1 };
          },
        },
        sendingMailboxAssignment: {
          createMany: async () => { held = true; },
          count: async () => Number(held),
        },
      } as never,
      rest: async (method: string, path: string) => {
        if (method === "POST") {
          posts++;
          if (scenario === "incomplete quote") return {};
          if (scenario === "refused") return { order_placed: false };
          if (scenario === "incomplete response") return { order_is_valid: true };
          throw new Error("Response lost");
        }
        if (path.startsWith("/dfy-email-account-orders/accounts")) return { items };
        if (path === `/accounts/${encodeURIComponent(email)}`) {
          if (scenario === "cancelled during read") order.status = "released";
          return { email };
        }
        throw new Error("Unexpected read");
      },
    };
    if (deps.simulate || scenario === "refused") {
      expect(await fulfilMailboxOrders(deps, "u1")).toBeNull();
      expect(order.status).toBe("failed");
      expect(held).toBe(false);
      return;
    }
    if (!restart) expect(await fulfilMailboxOrders(deps, "u1")).toBeInstanceOf(Date);
    items.push({ domain, email_provider: 1, email, first_name: "Different" });
    expect(await fulfilMailboxOrders(deps, "u1")).toBeInstanceOf(Date);
    expect(order).toMatchObject({ status: "ordering", email, error: expect.stringMatching(/unverified/i) });
    expect(held).toBe(false);
    items[1]!.first_name = "Test";
    expect(await fulfilMailboxOrders(deps, "u1")).toBeNull();
    if (scenario === "cancelled during read") {
      expect(order.status).toBe("released");
      expect(held).toBe(false);
      return;
    }
    expect(order).toMatchObject({ status: "delivered", error: null });
    expect(held).toBe(true);
    expect(posts).toBe(restart ? 0 : 1);
  },
);
