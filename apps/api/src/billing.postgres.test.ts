import type { BackgroundJob } from "@rakazo/adapter-kit";
import {
  BillingEmulator,
  freeAddressRequest,
  fulfilMailboxOrders,
  requestFreeAddress,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db"
import { accountPlan } from "@rakazo/domain/accounts"
import { billingAccountForOrganization } from "@rakazo/domain/billing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BILLING_RETURN_PATH, createBillingService, TRIAL_DAYS } from "./billing.js";
import { createMailboxBillingService } from "./mailbox-billing.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("billing service (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ownerId = `billing-svc-owner-${suffix}`;
  const memberId = `billing-svc-member-${suffix}`;
  const organizationId = `billing-svc-organization-${suffix}`;
  const spaceId = `billing-svc-space-${suffix}`;
  const webOrigin = "https://app.example.com";
  const owner: Actor = {
    userId: ownerId,
    spaceId,
    email: `${ownerId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const member: Actor = { ...owner, userId: memberId, email: `${memberId}@rakazo.test` };
  const emulator = new BillingEmulator();
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let billing: ReturnType<typeof createBillingService>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    billing = createBillingService({ prisma, provider: emulator, webOrigin });
    const createdAt = new Date();
    for (const id of [ownerId, memberId]) {
      await prisma.user.create({
        data: { id, name: id, email: `${id}@rakazo.test`, emailVerified: false },
      });
    }
    await prisma.organization.create({
      data: { id: organizationId, name: "Billing Org", slug: organizationId, createdAt },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
    await prisma.member.create({
      data: { id: `m-${ownerId}`, organizationId, userId: ownerId, role: "owner", createdAt },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
    await close();
  });

  it("offers a trial before the organization has subscribed", async () => {
    await expect(billing.status(owner)).resolves.toEqual({
      access: false,
      canManage: true,
      trialAvailable: true,
      trialDays: TRIAL_DAYS,
      state: "none",
      price: emulator.price,
      seats: 1,
      trialEndsAt: null,
      currentPeriodEndsAt: null,
      cancelAtPeriodEnd: false,
      hasCustomer: false,
    });
  });

  it("grants the deployment owner access without a subscription", async () => {
    await expect(billing.status({ ...owner, isDeploymentOwner: true })).resolves.toMatchObject({
      access: true,
    });
  });

  it("creates the customer before checkout and syncs the completed subscription", async () => {
    const { url } = await billing.checkout(owner);
    expect(url).toContain("checkout");
    const account = await billingAccountForOrganization(prisma, organizationId);
    expect(account).not.toBeNull();
    const customerId = account!.customerId;
    expect(emulator.checkouts.get(customerId)).toEqual({
      customerId,
      seats: 1,
      trialDays: TRIAL_DAYS,
      successUrl: `${webOrigin}${BILLING_RETURN_PATH}`,
      cancelUrl: `${webOrigin}/app`,
    });

    emulator.completeCheckout(customerId);
    await billing.syncForActor(owner);
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: true,
      state: "trialing",
      trialAvailable: false,
      hasCustomer: true,
      seats: 1,
    });
    await expect(billing.checkout(owner)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(billing.portal(owner)).resolves.toMatchObject({
      url: expect.stringContaining("portal"),
    });
  });

  it("only lets owners manage billing", async () => {
    await prisma.member.create({
      data: {
        id: `m-${memberId}`,
        organizationId,
        userId: memberId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await expect(billing.status(member)).resolves.toMatchObject({
      access: true,
      canManage: false,
    });
    await expect(billing.checkout(member)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(billing.portal(member)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("pushes member count changes to the subscription", async () => {
    await billing.syncSeats(organizationId);
    const account = await billingAccountForOrganization(prisma, organizationId);
    expect(account?.seats).toBe(2);
  });

  it("does not offer a second trial after the subscription ends", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    emulator.setStatus(customerId, "canceled");
    await billing.sync(customerId);
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: false,
      state: "canceled",
      trialAvailable: false,
    });
    await billing.checkout(owner);
    expect(emulator.checkouts.get(customerId)?.trialDays).toBeUndefined();
  });

  it("cancels the subscriptions of organizations a deleted owner held", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    emulator.completeCheckout(customerId, "active");
    await billing.sync(customerId);
    await expect(billing.status(owner)).resolves.toMatchObject({ access: true });

    await billing.cancelForDeletedUser(memberId);
    await expect(billing.status(owner)).resolves.toMatchObject({ access: true });

    await billing.cancelForDeletedUser(ownerId);
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: false,
      state: "canceled",
    });
  });
});

describePostgres("mailbox purchases (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `mailbox-buyer-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId: `mailbox-space-${suffix}`,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const emulator = new BillingEmulator();
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let mailboxes: ReturnType<typeof createMailboxBillingService>;
  const enqueued: BackgroundJob[] = [];

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    mailboxes = createMailboxBillingService({
      prisma,
      provider: emulator,
      priceId: "price_emulated",
      setupPriceId: "price_domain",
      jobs: { enqueue: async (job) => void enqueued.push(job) },
      webOrigin: "https://app.example.com",
    });
    await prisma.user.create({ data: { id: userId, name: "Buyer", email: actor.email } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.sendingMailboxAssignment.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("sells packs of five with a domain fee each, orders what was paid for and gives back what is not", async () => {
    expect((await mailboxes.status(actor)).quantity).toBe(0);
    const started = await mailboxes.buy(actor, 1);
    expect(started.url).toContain("/checkout/");
    expect([...emulator.checkouts.values()].at(-1)?.oneTime).toEqual({
      priceId: "price_domain",
      quantity: 1,
    });
    const { customerId } = (await prisma.accountMailboxPurchase.findUniqueOrThrow({
      where: { userId },
    }))!;
    emulator.completeCheckout(customerId);
    expect(await mailboxes.sync(customerId)).toBe(true);
    expect(await mailboxes.status(actor)).toMatchObject({ packs: 1, quantity: 5, state: "active" });
    expect((await accountPlan(prisma, userId))?.limits.mailboxes).toBe(8);
    expect(enqueued.map((job) => job.name)).toEqual(["mailbox.order"]);

    // A paying account adds a pack without another checkout; only the new pack's domain is charged.
    expect(await mailboxes.buy(actor, 2)).toEqual({ url: null, packs: 2 });
    expect(emulator.oneTimeCharges.at(-1)).toMatchObject({ priceId: "price_domain", quantity: 1 });
    expect((await accountPlan(prisma, userId))?.limits.mailboxes).toBe(13);
    await expect(mailboxes.buy(actor, 1)).rejects.toThrow();

    // Each paid pack orders one domain once; its five mailboxes become the account's on arrival.
    const ordered: string[] = [];
    let listed = [`a-${suffix}.com`, `b-${suffix}.com`];
    const rest = async (_method: string, path: string, body?: unknown) => {
      if (path.endsWith("/pre-warmed-up-list")) return { domains: listed };
      if (path === "/dfy-email-account-orders") {
        ordered.push((body as { items: { domain: string }[] }).items[0]!.domain);
        return { order_placed: true };
      }
      const domain = decodeURIComponent(
        path.split("search=%40")[1] ?? path.split("search=@")[1] ?? "",
      );
      return {
        items: Array.from({ length: 5 }, (_, index) => ({
          email: `s${index}@${domain}`,
          first_name: "Sam",
        })),
      };
    };
    const deps = { prisma, rest, simulate: false };
    expect(await fulfilMailboxOrders(deps, userId)).toBeNull();
    expect(await fulfilMailboxOrders(deps, userId)).toBeNull();
    expect(ordered).toEqual([`a-${suffix}.com`, `b-${suffix}.com`]);
    expect(await prisma.sendingMailboxAssignment.count({ where: { userId } })).toBe(10);

    await emulator.cancelCustomerSubscriptions(customerId);
    await mailboxes.sync(customerId);
    expect((await mailboxes.status(actor)).quantity).toBe(0);
    expect((await accountPlan(prisma, userId))?.limits.mailboxes).toBe(3);
    expect(enqueued.at(-1)?.name).toBe("mailbox.order");
    await fulfilMailboxOrders(deps, userId);
    expect(await prisma.sendingMailboxAssignment.count({ where: { userId } })).toBe(0);
    expect(
      (
        await prisma.accountMailboxOrder.findMany({ where: { userId }, orderBy: { pack: "asc" } })
      ).map((row) => row.status),
    ).toEqual(["released", "released"]);

    // Buying again orders new domains on new rows; the released ones stay for the operator.
    listed = [`a-${suffix}.com`, `c-${suffix}.com`];
    expect((await mailboxes.buy(actor, 2)).url).toContain("/checkout/");
    emulator.completeCheckout(customerId);
    await mailboxes.sync(customerId);
    await fulfilMailboxOrders(deps, userId);
    const history = await prisma.accountMailboxOrder.findMany({
      where: { userId },
      orderBy: { pack: "asc" },
      select: { status: true, domain: true },
    });
    expect(history).toEqual([
      { status: "released", domain: `a-${suffix}.com` },
      { status: "released", domain: `b-${suffix}.com` },
      { status: "delivered", domain: `c-${suffix}.com` },
      // Every listed domain was taken: the paid pack waits for the operator, and is not retried.
      { status: "failed", domain: null },
    ]);
    expect(ordered).toHaveLength(3);
    await fulfilMailboxOrders(deps, userId);
    expect(ordered).toHaveLength(3);
    // Another account's or an organization's customer is not a mailbox purchase.
    expect(await mailboxes.sync("cus_unknown")).toBe(false);
  });
});

describePostgres("free sending address (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const users = [`free-addr-a-${suffix}`, `free-addr-b-${suffix}`];
  const full = `full-${suffix}.com`;
  const roomy = `roomy-${suffix}.com`;
  const fresh = `fresh-${suffix}.com`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    for (const id of users)
      await prisma.user.create({ data: { id, name: id, email: `${id}@rakazo.test` } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.sendingMailboxAssignment.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await close();
  });

  it("orders one address per account on our domain with room, then opens the next of ours", async () => {
    const [a, b] = users as [string, string];
    const ordered: { type: string; domain: string; prefix: string; simulation: boolean }[] = [];
    let roomyCount = 4;
    const created = new Set<string>();
    const rest = async (method: string, path: string, body?: unknown) => {
      if (path.startsWith("/dfy-email-account-orders/accounts"))
        return {
          items: [
            ...Array.from({ length: 5 }, (_, i) => ({
              email: `n${i}@${full}`,
              domain: full,
              email_provider: 1,
            })),
            ...Array.from({ length: roomyCount }, (_, i) => ({
              email: `n${i}@${roomy}`,
              domain: roomy,
              email_provider: 1,
            })),
          ],
        };
      if (path === "/dfy-email-account-orders/domains/check")
        return { results: [{ domain: fresh, available: true }] };
      if (path === "/dfy-email-account-orders") {
        const order = body as {
          order_type: string;
          simulation: boolean;
          items: { domain: string; accounts: { email_address_prefix: string }[] }[];
        };
        const item = order.items[0]!;
        ordered.push({
          type: order.order_type,
          domain: item.domain,
          prefix: item.accounts[0]!.email_address_prefix,
          simulation: order.simulation,
        });
        if (!order.simulation)
          created.add(`${item.accounts[0]!.email_address_prefix}@${item.domain}`);
        return {
          order_is_valid: true,
          order_placed: !order.simulation,
          simulation: order.simulation,
        };
      }
      if (method === "GET" && path.startsWith("/accounts/")) {
        const email = decodeURIComponent(path.slice("/accounts/".length));
        if (created.has(email)) return { email };
        throw Object.assign(new Error("not found"), { status: 404 });
      }
      throw new Error(`unexpected ${method} ${path}`);
    };
    const deps = { prisma, rest, simulate: false, ownDomains: [fresh] };

    // Once per account: the key refuses a second request.
    expect(await requestFreeAddress(prisma, a, { firstName: "José", lastName: "Núñez" })).toBe(
      true,
    );
    expect(await requestFreeAddress(prisma, a, { firstName: "Other", lastName: "Name" })).toBe(
      false,
    );
    expect(await fulfilMailboxOrders(deps, a)).not.toBeNull();
    expect(ordered.at(-1)).toEqual({
      type: "extra_accounts",
      domain: roomy,
      prefix: "jose.nunez",
      simulation: false,
    });
    expect(await freeAddressRequest(prisma, a)).toEqual({
      state: "setting_up",
      email: `jose.nunez@${roomy}`,
      addresses: [],
    });
    expect(await fulfilMailboxOrders(deps, a)).toBeNull();
    expect(await freeAddressRequest(prisma, a)).toEqual({
      state: "ready",
      email: `jose.nunez@${roomy}`,
      addresses: [`jose.nunez@${roomy}`],
    });
    expect(
      await prisma.sendingMailboxAssignment.findMany({
        where: { userId: a },
        select: { email: true, displayName: true },
      }),
    ).toEqual([{ email: `jose.nunez@${roomy}`, displayName: "José Núñez" }]);
    // Paid-pack bookkeeping never releases the free address.
    await fulfilMailboxOrders(deps, a);
    expect((await freeAddressRequest(prisma, a))?.state).toBe("ready");

    // Our domains are full now: the next account opens the next domain of ours, as a quote only.
    roomyCount = 5;
    await requestFreeAddress(prisma, b, { firstName: "Ann", lastName: "Lee" });
    expect(await fulfilMailboxOrders({ ...deps, simulate: true }, b)).toBeNull();
    expect(ordered.at(-1)).toEqual({
      type: "dfy",
      domain: fresh,
      prefix: "ann.lee",
      simulation: true,
    });
    expect(
      await prisma.accountMailboxOrder.findUnique({
        where: { userId_pack: { userId: b, pack: 0 } },
        select: { status: true, email: true },
      }),
    ).toEqual({ status: "simulated", email: `ann.lee@${fresh}` });
    expect(await prisma.sendingMailboxAssignment.count({ where: { userId: b } })).toBe(0);
  });
});
