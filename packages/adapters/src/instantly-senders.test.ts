import { createHash } from "node:crypto";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { boundDirectApprovalRequest } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db";
import { fakeRoleCampaigns, fakeSendingMailboxes } from "@rakazo/db/test-support";
import { beforeEach, expect, it, vi } from "vitest";
import type { InstantlyRest } from "./instantly-native-writes.js";
import { instantlyRest, InstantlyRestError, runInstantlyWrite } from "./instantly-native-writes.js";
import {
  adoptAssignedSenders,
  adoptLegacySender,
  claimPlanPoolMailboxes,
  defaultSendingMailbox,
  ensureSendingIdentity,
  isSenderRead,
  mailboxPoll,
  ownMailboxSendingAllowed,
  requireSendingMailboxReady,
  SenderSetupPending,
  sendingMailboxState,
} from "./instantly-senders.js";

import { gmailListed } from "./testing/gmail-user-connection.js";

// Gmail is the swappable mail implementation behind USER_CONNECTIONS; listed again here to keep it covered.
vi.mock("@rakazo/core", () =>
  import("./testing/gmail-user-connection.js").then((m) => m.coreWithGmail()),
);

// The account's plan and the mailbox pool, as the fixture sets them (account-plans.ts reads both
// through definer functions this fake database does not run).
const plan: {
  limit: number | null;
  exempt: boolean;
  pool: string[];
  held: () => Promise<number>;
  purchased: number;
} = { limit: 2, exempt: false, pool: [], held: async () => 0, purchased: 0 };
let claimed: (email: string) => void = () => undefined;
let released: (email: string) => void = () => undefined;
vi.mock("@rakazo/domain/accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/accounts")>()),
  accountPlan: vi.fn(async () =>
    plan.exempt
      ? null
      : {
          planId: "free",
          planName: "Free trial",
          limits: { mailboxes: plan.limit, contactedPeople: null, shortlist: null },
          used: { mailboxes: await plan.held(), contactedPeople: 0, shortlist: 0 },
          purchasedMailboxes: plan.purchased,
        },
  ),
  claimPoolMailbox: vi.fn(async (_prisma: unknown, _userId: string, limit: number | null) => {
    if (limit !== null && (await plan.held()) >= limit) return null;
    const email = plan.pool.shift();
    if (!email) return null;
    claimed(email);
    return { email, poolLeft: plan.pool.length };
  }),
  releasePoolMailbox: vi.fn(async (_prisma: unknown, _userId: string, email: string) => {
    released(email);
    return true;
  }),
}));

let approvedArgs: Record<string, unknown> = {};
let approvedAnswer = "allow";
const approvalRequest = () =>
  boundDirectApprovalRequest(
    {
      connectorId: "mcp",
      resourceId: "source",
      resourceRevision: 1,
      toolName: "native_instantly_ensure_sender",
    },
    approvedArgs,
    "__rakazoCatalogTool",
  );
const context: AdapterContext = {
  userId: "owner",
  spaceId: "space",
  botId: "bot",
  runId: "run",
  operationId: "op",
  traceId: "trace",
  signal: new AbortController().signal,
  reauthorize: vi.fn(async () => undefined),
  senderConfirmationEffectId: "approval",
};
type Row = {
  id: string;
  kind: string;
  status: string;
  idempotencyKey: string;
  result: Record<string, unknown>;
  request: Record<string, unknown>;
  run: { userId: string; spaceId: string };
  spaceId: string;
};
function fixture(limit = 2, senderSelfSetup = true) {
  const rows: Row[] = [];
  const assignments: {
    email: string;
    userId: string;
    displayName: string;
    createdAt: Date;
    pooledAt?: Date;
  }[] = [];
  Object.assign(plan, { limit, exempt: false, pool: [], purchased: 0 });
  claimed = (email) =>
    assignments.push({
      email,
      userId: context.userId,
      displayName: "Pat Owner",
      createdAt: new Date(),
      pooledAt: new Date(),
    });
  released = (email) => {
    const index = assignments.findIndex((row) => row.email === email);
    if (index >= 0) assignments.splice(index, 1);
  };
  const observed = [
    {
      email: "existing@product.test",
      domain: "product.test",
      email_provider: 1,
      first_name: "Existing",
      last_name: "",
      timestamp_cancelled: null,
    },
  ];
  const accounts = new Map<string, Record<string, unknown>>();
  let inTx = false;
  let orderCount = 0;
  let loseResponse = false;
  let txTail: Promise<void> = Promise.resolve();
  const matches = (row: Row, where: any) =>
    (!where.kind || row.kind === where.kind) &&
    (!where.spaceId || row.spaceId === where.spaceId) &&
    (!where.id || row.id === where.id) &&
    (!where.idempotencyKey || row.idempotencyKey === where.idempotencyKey) &&
    (!where.status ||
      (typeof where.status === "string"
        ? row.status === where.status
        : where.status.in.includes(row.status))) &&
    (!where.run || (row.run.userId === where.run.userId && row.run.spaceId === where.run.spaceId));
  const effect = {
    findMany: vi.fn(async ({ where }: any) => rows.filter((row) => matches(row, where))),
    findFirst: vi.fn(async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null),
    count: vi.fn(async ({ where }: any) => rows.filter((row) => matches(row, where)).length),
    findUnique: vi.fn(async ({ where }: any) =>
      where.id === "approval"
        ? {
            id: "approval",
            status: "executing",
            runId: "run",
            spaceId: "space",
            request: approvalRequest(),
            run: { userId: "owner", spaceId: "space", botId: "bot", threadId: "thread" },
          }
        : (rows.find((row) => row.idempotencyKey === where.idempotencyKey) ?? null),
    ),
    create: vi.fn(async ({ data }: any) => {
      const row: Row = {
        id: `effect-${rows.length}`,
        createdAt: new Date(rows.length),
        ...data,
        run: { userId: context.userId, spaceId: context.spaceId },
      };
      rows.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: any) => {
      const row = rows.find((value) => value.id === where.id)!;
      Object.assign(row, data);
      return row;
    }),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const found = rows.filter((row) => matches(row, where));
      found.forEach((row) => {
        Object.assign(row, data);
      });
      return { count: found.length };
    }),
    upsert: vi.fn(async ({ where, create, update }: any) => {
      const row = rows.find((value) => value.idempotencyKey === where.idempotencyKey);
      if (row) {
        Object.assign(row, update);
        return row;
      }
      return effect.create({ data: create });
    }),
  };
  const roles = fakeRoleCampaigns();
  const senders = fakeSendingMailboxes();
  const fake = {
    externalEffect: effect,
    recruitingRoleCampaign: roles.delegate,
    recruitingSendingMailbox: senders.delegate,
    accountMailboxOrder: {
      createMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    sendingMailboxAssignment: {
      count: async () => assignments.length,
      findMany: vi.fn(async ({ where }: any) =>
        assignments.filter((row) => row.userId === where.userId),
      ),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const found = assignments.filter(
          (row) => row.email === where.email && row.userId === where.userId,
        );
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      }),
    },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({ senderSelfSetup })),
    },
    run: {
      findFirst: vi.fn(async ({ where }: any) => ({
        id: where.id,
        botId: "bot",
        threadId: "thread",
        sourceMessageId: "source",
        thread: { activeRecruitingRoleId: "role" },
      })),
    },
    user: { findUnique: vi.fn(async () => ({ email: "owner@example.test" })) },
    mcpServer: { findFirst: vi.fn(async () => ({ revision: 1 })) },
    event: {
      findMany: vi.fn(async () => [
        {
          payload: {
            effectId: "approval",
            answeredByUserId: "owner",
            answer: approvedAnswer,
            requestHash: createHash("sha256")
              .update(stableJsonValue(approvalRequest()))
              .digest("hex"),
          },
        },
      ]),
    },
    $queryRaw: vi.fn(async () => [{ owned: true, foreign: false }]),
    $executeRaw: vi.fn(async () => 1),
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      const previous = txTail;
      let release!: () => void;
      txTail = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      inTx = true;
      try {
        return await callback(fake);
      } finally {
        inTx = false;
        release();
      }
    },
  };
  const rest = vi.fn<InstantlyRest>(async (method, path, body) => {
    expect(inTx).toBe(false);
    if (method === "GET" && path.startsWith("/dfy-email-account-orders/accounts?"))
      return { items: observed, next_starting_after: null };
    if (method === "POST" && path === "/dfy-email-account-orders") {
      const value = body as {
        simulation: boolean;
        order_type: string;
        items: {
          domain: string;
          accounts: { email_address_prefix: string; first_name: string; last_name: string }[];
        }[];
      };
      expect(value.order_type).toBe("extra_accounts");
      expect(value.items[0]!.domain).toBe("product.test");
      if (value.simulation) return { simulation: true, order_is_valid: true, order_placed: false };
      orderCount++;
      const who = value.items[0]!.accounts[0]!;
      const email = `${who.email_address_prefix}@product.test`;
      observed.push({
        email,
        domain: "product.test",
        email_provider: 1,
        first_name: who.first_name,
        last_name: who.last_name,
        timestamp_cancelled: null,
      });
      accounts.set(email, {
        email,
        first_name: who.first_name,
        last_name: who.last_name,
        status: 1,
        setup_pending: false,
        warmup_status: 0,
      });
      if (loseResponse) {
        loseResponse = false;
        throw new Error("connection lost after order");
      }
      return { order_is_valid: true, order_placed: true };
    }
    if (method === "GET" && path.startsWith("/accounts/")) {
      const account = accounts.get(decodeURIComponent(path.slice("/accounts/".length)));
      if (!account) throw Object.assign(new Error("not found"), { status: 404 });
      return account;
    }
    if (method === "POST" && path === "/accounts/warmup/enable") {
      const value = body as { emails: string[]; include_all_emails: boolean };
      expect(value.include_all_emails).toBe(false);
      expect(value.emails).toHaveLength(1);
      accounts.get(value.emails[0]!)!.warmup_status = 1;
      return { id: "background-job", status: "pending" };
    }
    if (method === "PATCH" && path.startsWith("/accounts/")) {
      Object.assign(accounts.get(decodeURIComponent(path.slice("/accounts/".length)))!, body);
      return {};
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  plan.held = async () =>
    new Set([
      ...(await senders.delegate.findMany({ where: { userId: context.userId } } as never)).map(
        (row: { email: string }) => row.email,
      ),
      ...assignments.filter((row) => row.userId === context.userId).map((row) => row.email),
    ]).size;
  return {
    prisma: fake as unknown as PrismaClient,
    effect,
    rows,
    roles,
    senders,
    assignments,
    rest,
    observed,
    accounts,
    orders: () => orderCount,
    loseNextResponse: () => {
      loseResponse = true;
    },
  };
}
function approve(
  email: string,
  name = "Acme",
  choice = "use",
  extra: Record<string, unknown> = {},
) {
  approvedArgs = { operation: "confirm", email, display_name: name, ...extra };
  approvedAnswer = choice === "use" ? "allow" : "deny";
}
beforeEach(() => {
  vi.clearAllMocks();
});
it("proposes only an existing-domain address without ordering or exposing other mailboxes", async () => {
  const f = fixture();
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({ senders: [], defaultMailbox: null, mailboxLimit: 2 });
  expect(f.rest).not.toHaveBeenCalled();
  const proposal = (await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "propose",
    display_name: "Acme",
  })) as { email: string };
  expect(proposal.email).toMatch(/^acme\.[a-f0-9]{8}@product\.test$/);
  expect(JSON.stringify(proposal)).not.toContain("existing@product.test");
  expect(f.orders()).toBe(0);
  expect(f.rows).toHaveLength(0);
});
it("requires the genuine exact-address card, then orders once, warms up and reuses the first sender", async () => {
  const f = fixture();
  const email = "chosen@product.test";
  approve(email, "Acme", "change");
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "confirm",
      email,
      display_name: "Acme",
    }),
  ).rejects.toThrow("not confirmed");
  expect(f.orders()).toBe(0);
  approve(email);
  const first = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "confirm",
    email,
    display_name: "Acme",
  });
  expect(first).toMatchObject({
    email,
    displayName: "Acme",
    usable: true,
    warmup: "starting",
    readyAt: null,
  });
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "confirm",
    email,
    display_name: "Acme",
  });
  expect(f.orders()).toBe(1);
  expect(f.rows).toHaveLength(1);
  expect(await defaultSendingMailbox(f.prisma, context)).toBe(email);
  expect(await requireSendingMailboxReady(f.prisma, f.rest, context, email)).toMatchObject({
    usable: true,
    warmup: "active",
    readyAt: null,
  });
});
it("does not reserve a mailbox during simulation or order on a withdrawn approval", async () => {
  const f = fixture(1);
  approve("paused@product.test");
  const rest: InstantlyRest = async (method, path, body) => {
    if ((body as { simulation?: boolean })?.simulation) {
      expect(f.rows).toHaveLength(0);
      approvedAnswer = "deny";
    }
    return f.rest(method, path, body);
  };
  await expect(ensureSendingIdentity(f.prisma, rest, context, "source", approvedArgs))
    .rejects.toThrow("not confirmed");
  expect(f.orders()).toBe(0);
  expect(f.rows).toHaveLength(0);
});

it("keeps the confirmed address on first read failure and replay without ordering again", async () => {
  const f = fixture();
  const email = "uncertain@product.test";
  approve(email);
  const timeout = new Error("read timeout");
  const rest: InstantlyRest = async (method, path, body) => {
    if (method === "GET" && path.startsWith("/accounts/")) throw timeout;
    return f.rest(method, path, body);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(ensureSendingIdentity(f.prisma, rest, context, "source", approvedArgs))
      .rejects.toMatchObject({ email, cause: timeout });
    expect(f.rows[0]?.status).toBe("completed");
    expect(f.orders()).toBe(1);
  }
});
it("retains an uncertain paid order and reconciles it without a duplicate purchase", async () => {
  const f = fixture();
  const email = "uncertain@product.test";
  approve(email);
  f.loseNextResponse();
  const args = { operation: "confirm", email, display_name: "Acme" };
  await expect(ensureSendingIdentity(f.prisma, f.rest, context, "source", args)).rejects.toMatchObject({
    email,
    message: expect.stringContaining("connection lost"),
  });
  expect(f.rows[0]?.status).toBe("unknown");
  plan.pool.push("replacement@product.test");
  expect(await ensureSendingIdentity(f.prisma, f.rest, context, "source", args)).toMatchObject({
    state: "setup_pending",
  });
  expect(plan.pool).toEqual(["replacement@product.test"]);
  const poll = { ...context, [mailboxPoll]: true };
  await expect(ensureSendingIdentity(f.prisma, f.rest, poll, "source", { operation: "read" }))
    .resolves.toMatchObject({ senders: [{ email, usable: true }] });
  expect(f.rows[0]?.status).toBe("unknown");
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" });
  expect(f.rows[0]?.status).toBe("completed");
  expect(f.orders()).toBe(1);
});
it("counts an assigned address on confirmation without claiming another one", async () => {
  const f = fixture(1);
  const email = "assigned@product.test";
  f.accounts.set(email, { email, first_name: "Acme", status: 1, setup_pending: false });
  f.assignments.push({ email, userId: "owner", displayName: "Acme", createdAt: new Date() });
  approve("new@product.test");
  await expect(ensureSendingIdentity(f.prisma, f.rest, context, "source", approvedArgs))
    .rejects.toThrow("up to 1");
  expect(f.orders()).toBe(0);
});

it("enforces the account limit and refuses another account's claimed address", async () => {
  const f = fixture(1);
  const email = "one@product.test";
  approve(email);
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "confirm",
    email,
    display_name: "Acme",
  });
  expect(
    await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Other",
    }),
  ).toMatchObject({ state: "limit_reached", mailboxLimit: 1 });
  approve("two@product.test", "Other");
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "confirm",
      email: "two@product.test",
      display_name: "Other",
    }),
  ).rejects.toThrow("up to 1");
  f.rows[0]!.run.userId = "another-owner";
  approve(email);
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "confirm",
      email,
      display_name: "Acme",
    }),
  ).rejects.toBeInstanceOf(Error);
  expect(f.orders()).toBe(1);
});
it("blocks unprovisioned, paused, unknown or changed senders using real state, with no guessed warmup date", async () => {
  const f = fixture();
  const email = "ready@product.test";
  approve(email);
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "confirm",
    email,
    display_name: "Acme",
  });
  f.accounts.get(email)!.setup_pending = true;
  // The refusal names the mailbox that is pending and what is ready now (E23).
  await expect(requireSendingMailboxReady(f.prisma, f.rest, context, email)).rejects.toMatchObject({
    code: "sender_not_ready",
    email,
    message: expect.stringContaining(
      `The sending address ${email} is not active yet (provisioning). This email was not submitted. Saved drafts remain editable.`,
    ),
  });
  f.accounts.get(email)!.setup_pending = false;
  f.accounts.get(email)!.status = 2;
  await expect(requireSendingMailboxReady(f.prisma, f.rest, context, email)).rejects.toMatchObject({
    code: "sender_not_ready",
    email,
  });
  f.accounts.get(email)!.status = 1;
  f.accounts.get(email)!.first_name = "Changed";
  await expect(requireSendingMailboxReady(f.prisma, f.rest, context, email)).rejects.toThrow(
    "display name changed",
  );
  expect(await sendingMailboxState(f.rest, "absent@product.test")).toMatchObject({
    state: "provisioning",
    usable: false,
    readyAt: null,
  });
  await expect(
    requireSendingMailboxReady(f.prisma, f.rest, context, "unowned@product.test"),
  ).rejects.toThrow("Confirm this account");
});

it("keeps a confirmed pending sender's zero-recipient draft editable while refusing actual dispatch", async () => {
  const f = fixture();
  const email = "pending@product.test";
  approve(email);
  let campaign: Record<string, unknown> | undefined;
  const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
  const rest = vi.fn<InstantlyRest>(async (method, path, body) => {
    if (method === "GET" && path === `/accounts/${encodeURIComponent(email)}`)
      throw new InstantlyRestError(404, "not provisioned");
    if (path === "/accounts?limit=100") return { items: [] };
    if (method === "POST" && path === "/campaigns") {
      campaign = { ...(body as object), id, status: 0 };
      return campaign;
    }
    if (method === "GET" && path === `/campaigns/${id}`) return campaign!;
    if (path === "/leads/list") return { items: [] };
    return f.rest(method, path, body);
  });
  const confirmed = await ensureSendingIdentity(f.prisma, rest, context, "source", {
    operation: "confirm",
    email,
    display_name: "Acme",
  });
  expect(confirmed).toMatchObject({ state: "provisioning", usable: false });
  Object.assign(f.prisma, {
    recruitingRole: { findFirst: vi.fn(async () => ({ id: "role", title: "Engineer" })) },
  });
  const owned = { campaigns: new Set<string>(), mailboxes: new Set([email]) };
  await runInstantlyWrite(
    f.prisma,
    rest,
    context,
    "source",
    "native_instantly_ensure_role_campaign",
    {
      role_id: "role",
      eaccount: email,
      steps: [{ subject: "Hello", body: "Saved draft", delay_days: 0 }],
      timezone: "America/Chicago",
    },
    owned,
  );
  expect(campaign).toMatchObject({ email_list: [], status: 0 });
  expect([...f.roles.rows.values()][0]?.eaccount).toBe(email);
  await expect(
    runInstantlyWrite(
      f.prisma,
      rest,
      context,
      "source",
      "native_instantly_activate_campaign",
      { campaign_id: id },
      { campaigns: new Set([id]), mailboxes: new Set([email]) },
    ),
  ).rejects.toMatchObject({ code: "sender_not_ready", email });
  expect(
    rest.mock.calls.some(([method, path]) => method === "POST" && path.endsWith("/activate")),
  ).toBe(false);
});

it("does not treat a No-first ordinary question card or injected tool argument as paid approval", async () => {
  const f = fixture();
  const email = "denied@product.test";
  approve(email);
  const ordinaryCard = {
    kind: "ask",
    text: `Acme <${email}>`,
    actions: [
      { id: "no", label: "No" },
      { id: "yes", label: "Yes" },
    ],
    answer: "no",
  };
  expect(ordinaryCard.actions[0]!.label).toBe("No");
  await expect(
    ensureSendingIdentity(
      f.prisma,
      f.rest,
      { ...context, senderConfirmationEffectId: undefined },
      "source",
      { operation: "confirm", email, display_name: "Acme" },
    ),
  ).rejects.toThrow("native approval");
  await expect(
    ensureSendingIdentity(
      f.prisma,
      f.rest,
      { ...context, senderConfirmationEffectId: undefined },
      "source",
      { operation: "confirm", email, display_name: "Acme", senderConfirmationEffectId: "approval" },
    ),
  ).rejects.toThrow();
  expect(f.orders()).toBe(0);
  expect(f.rows).toHaveLength(0);
});
it("refuses stale source or edited arguments after the native address approval", async () => {
  const f = fixture();
  approve("approved@product.test");
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "confirm",
      email: "changed@product.test",
      display_name: "Acme",
    }),
  ).rejects.toBeInstanceOf(Error);
  vi.mocked(f.prisma.mcpServer.findFirst).mockResolvedValueOnce({ revision: 2 } as never);
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", approvedArgs),
  ).rejects.toBeInstanceOf(Error);
  expect(f.orders()).toBe(0);
});
it.each(["structured", 400, 402, 408] as const)(
  "releases quota only for a definite no-order response: %s",
  async (rejection) => {
    const f = fixture(1);
    const email = "rejected@product.test";
    approve(email);
    const rest: InstantlyRest = async (method, path, body) => {
      if (
        method === "POST" &&
        path === "/dfy-email-account-orders" &&
        (body as { simulation?: boolean })?.simulation === false
      ) {
        if (rejection === "structured") return { order_placed: false, order_is_valid: false };
        throw new InstantlyRestError(rejection, "provider rejected or timed out");
      }
      return f.rest(method, path, body);
    };
    const result = ensureSendingIdentity(f.prisma, rest, context, "source", approvedArgs);
    if (rejection === 408) await expect(result).rejects.toBeInstanceOf(SenderSetupPending);
    else await expect(result).rejects.not.toBeInstanceOf(SenderSetupPending);
    expect(f.rows[0]?.status).toBe(rejection === 408 ? "unknown" : "failed");
    expect(f.orders()).toBe(0);
  },
);
it("releases a claim aborted at the final boundary before fetch, never after fetch starts", async () => {
  for (const before of [true, false]) {
    const f = fixture(1);
    approve("interrupt@product.test");
    const stop = new AbortController();
    const transport = vi.fn(async (): Promise<Response> => {
      stop.abort();
      throw stop.signal.reason;
    });
    const dispatch = instantlyRest(transport, "test", stop.signal);
    const rest: InstantlyRest = async (method, path, body) => {
      if ((body as { simulation?: boolean })?.simulation !== false) return f.rest(method, path, body);
      if (before) stop.abort();
      return dispatch(method, path, body);
    };
    await expect(ensureSendingIdentity(f.prisma, rest, { ...context, signal: stop.signal }, "source", approvedArgs))
      .rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(before ? 0 : 1);
    expect(f.rows[0]?.status).toBe(before ? "failed" : "unknown");
  }
});

it("keeps the claim after provider success followed by a 403 authorization failure", async () => {
  const f = fixture();
  approve("succeeded@product.test");
  let checks = 0;
  const live = {
    ...context,
    reauthorize: async () => {
      checks++;
      if (checks === 3)
        throw Object.assign(new Error("access revoked after placement"), { status: 403 });
    },
  };
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, live, "source", approvedArgs),
  ).rejects.toThrow("access revoked");
  expect(f.rows[0]?.status).toBe("unknown");
  expect(f.orders()).toBe(1);
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", approvedArgs);
  expect(f.orders()).toBe(1);
});
it("attaches an exclusively proven owned legacy sender, changes its name and never places an order", async () => {
  const f = fixture(1);
  const email = "legacy@product.test";
  f.accounts.set(email, {
    email,
    first_name: "Previous",
    last_name: "",
    setup_pending: false,
    status: 1,
    warmup_status: 1,
  });
  const proposal = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "propose",
    display_name: "Acme",
    existing_email: email,
  });
  expect(proposal).toMatchObject({ mode: "attach", email, displayName: "Acme" });
  approve(email, "Acme", "use", { mode: "attach" });
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", approvedArgs);
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", approvedArgs);
  expect(f.rows.filter((row) => row.kind === "instantly_sender_account")).toHaveLength(1);
  expect(f.accounts.get(email)?.first_name).toBe("Acme");
  expect(f.orders()).toBe(0);
  expect(f.rest.mock.calls.some(([, path]) => path.startsWith("/dfy-email-account-orders"))).toBe(
    false,
  );
});
it("keeps an account's exclusively used campaign mailbox as its sender without a card or rename", async () => {
  const f = fixture();
  const email = "legacy@product.test";
  f.accounts.set(email, {
    email,
    first_name: "Previous",
    last_name: "Sender",
    setup_pending: false,
    status: 1,
    warmup_status: 1,
  });
  vi.mocked(f.prisma.$queryRaw)
    .mockResolvedValueOnce([{ email }])
    .mockResolvedValueOnce([{ held: false }])
    .mockResolvedValueOnce([{ owned: true, foreign: false }]);
  expect(await adoptLegacySender(f.prisma, f.rest, context, "source")).toBe(email);
  expect(await defaultSendingMailbox(f.prisma, context)).toBe(email);
  expect(f.rows.find((row) => row.kind === "instantly_sender_account")?.result).toMatchObject({
    email,
    displayName: "Previous Sender",
    attached: true,
  });
  expect(f.rest.mock.calls.every(([method]) => method === "GET")).toBe(true);
  expect(await adoptLegacySender(f.prisma, f.rest, context, "source")).toBeNull();
});
it("never adopts a campaign mailbox another account also used", async () => {
  const f = fixture();
  vi.mocked(f.prisma.$queryRaw)
    .mockResolvedValueOnce([{ email: "shared@product.test" }])
    .mockResolvedValueOnce([{ held: false }])
    .mockResolvedValueOnce([{ owned: true, foreign: true }]);
  expect(await adoptLegacySender(f.prisma, f.rest, context, "source")).toBeNull();
  expect(f.rows.some((row) => row.kind === "instantly_sender_account")).toBe(false);
});
it("refuses a legacy sender shared with another owner before altering its display name", async () => {
  const f = fixture();
  const email = "ambiguous@product.test";
  vi.mocked(f.prisma.$queryRaw)
    .mockResolvedValueOnce([{ held: false }])
    .mockResolvedValueOnce([{ owned: true, foreign: true }]);
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Acme",
      existing_email: email,
    }),
  ).rejects.toThrow("not exclusively owned");
  expect(f.rest).not.toHaveBeenCalled();
  expect(f.orders()).toBe(0);
});

it("refuses an address another account holds even when row-level security hides its receipt", async () => {
  const f = fixture();
  vi.mocked(f.prisma.$queryRaw).mockResolvedValueOnce([{ held: true }]);
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Acme",
      existing_email: "taken@product.test",
    }),
  ).rejects.toThrow("belongs to another account");
  expect(f.rest).not.toHaveBeenCalled();
});

it("never lets a recruiter set up or buy a sender unless the deployment allows self setup", async () => {
  const f = fixture(2, false);
  expect(
    await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" }),
  ).toMatchObject({
    senders: [],
    selfSetup: false,
    // Without an outreach mailbox the account sends from the recruiter's own Gmail (11-29).
    sendsFrom: "own_gmail",
  });
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Acme",
    }),
  ).rejects.toThrow("own Gmail");
  approve("chosen@product.test");
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "confirm",
      email: "chosen@product.test",
      display_name: "Acme",
    }),
  ).rejects.toThrow("own Gmail");
  expect(f.rest).not.toHaveBeenCalled();
  expect(f.orders()).toBe(0);
  expect(f.rows).toHaveLength(0);
});

it("tells an account with a product mailbox that it never sends from the recruiter's own email", async () => {
  const f = fixture();
  f.senders.seed({ email: "jo@send.example.test", displayName: "Jo", attached: true });
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({ sendsFrom: "outreach_mailbox" });
});

it("tells an account without a mailbox to send from its own email", async () => {
  const f = fixture(2, false);
  vi.mocked(f.prisma.user.findUnique).mockResolvedValue({} as never);
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({ senders: [], sendsFrom: "own_gmail" });
  expect(JSON.stringify(read)).not.toContain("No sending email yet");
  expect(JSON.stringify(read)).not.toContain("Integrations");
});

it("does not send an account with a hand-assigned mailbox to its own Gmail", async () => {
  // gate 63c860bb, send-through-blip: a new account's first line said Gmail was needed while its
  // assigned mailbox, adopted later that turn, sent the campaign.
  const prisma = (assigned: number) => ({
    sendingMailboxAssignment: {
      findMany: vi.fn(async () => (assigned ? [{ email: "recruiter@example.test" }] : [])),
    },
    recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
  });
  const scope = { userId: "user", spaceId: "space" };
  expect(await ownMailboxSendingAllowed(prisma(1) as never, scope)).toBe(false);
  expect(await ownMailboxSendingAllowed(prisma(0) as never, scope)).toBe(true);
});

it("sends from the recruiter's own Gmail whenever no outreach mailbox is set up", async () => {
  // Staging one-off-email 11-29: an account without a mailbox was told it had none, while its
  // connected Gmail could send. The maintainer's rule: send with whichever is connected.
  const prisma = {
    sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
    recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
  };
  expect(
    await ownMailboxSendingAllowed(prisma as never, { userId: "user", spaceId: "space" }),
  ).toBe(true);
  // Since 12-07 email goes only through the outreach mailbox: with Gmail not a user connection, an
  // account without a mailbox has no own-mail route either.
  gmailListed.value = false;
  try {
    expect(
      await ownMailboxSendingAllowed(prisma as never, { userId: "user", spaceId: "space" }),
    ).toBe(false);
  } finally {
    gmailListed.value = true;
  }
});

it("recognizes a read of the sending email", () => {
  expect(isSenderRead("instantly__mail__ensure_sender", { operation: "read" })).toBe(true);
  expect(isSenderRead("instantly__mail__ensure_sender", { operation: "propose" })).toBe(false);
});

it("records an owner-assigned mailbox as this account's sender on its first read", async () => {
  const f = fixture(2, false);
  const email = "trial@product.test";
  f.accounts.set(email, {
    email,
    first_name: "Previous",
    last_name: "",
    setup_pending: false,
    status: 1,
    warmup_status: 1,
  });
  f.assignments.push({ email, userId: "owner", displayName: "Jane Agency", createdAt: new Date() });
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({
    senders: [{ email, displayName: "Jane Agency", state: "active" }],
    defaultMailbox: email,
  });
  expect(f.accounts.get(email)?.first_name).toBe("Jane Agency");
  expect(f.rows.filter((row) => row.kind === "instantly_sender_account")).toHaveLength(1);
  expect(f.rows[0]!.request).toMatchObject({ serverId: "source", adopted: "owner_assignment" });
  expect(f.orders()).toBe(0);
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" });
  expect(f.rows.filter((row) => row.kind === "instantly_sender_account")).toHaveLength(1);
});
it("adopts every mailbox the owner assigned, keeping each one's name when none is given", async () => {
  const f = fixture(2, false);
  const emails = ["noah@a.test", "liu@b.test", "n.liu@c.test"];
  for (const email of emails) {
    f.accounts.set(email, {
      email,
      first_name: "Noah",
      last_name: "Liu",
      setup_pending: false,
      status: 1,
      warmup_status: 1,
    });
    f.assignments.push({ email, userId: "owner", displayName: "", createdAt: new Date() });
  }
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect((read as { senders: { email: string; displayName: string }[] }).senders).toEqual(
    emails.map((email) => expect.objectContaining({ email, displayName: "Noah Liu" })),
  );
  expect(f.rows.filter((row) => row.kind === "instantly_sender_account")).toHaveLength(3);
  expect(f.accounts.get("liu@b.test")?.first_name).toBe("Noah");
});
it("still hands back an assigned mailbox a parallel call of this account just recorded", async () => {
  // stop-after-approve 11-21: two mail calls in one turn both adopted the new account's mailbox;
  // the one that lost the race got none, so its save was refused as "not this account's mailbox".
  const f = fixture(2, false);
  const email = "new@product.test";
  f.accounts.set(email, { email, first_name: "Noah", status: 1, setup_pending: false });
  f.assignments.push({ email, userId: "owner", displayName: "", createdAt: new Date() });
  f.rows.push({
    id: "parallel",
    kind: "instantly_sender_account",
    status: "completed",
    idempotencyKey: `instantly-sender-mailbox:${email}`,
    result: { email, displayName: "Noah", domain: "product.test", attached: true },
    request: { serverId: "source", adopted: "owner_assignment" },
    run: { userId: context.userId, spaceId: context.spaceId },
    spaceId: context.spaceId,
  });
  expect(await adoptAssignedSenders(f.prisma, f.rest, context, "source")).toEqual([email]);
  expect(f.rows.filter((row) => row.kind === "instantly_sender_account")).toHaveLength(1);
});
it("keeps an assigned mailbox this account already records as its sender when its setup receipt is gone", async () => {
  // Stage 12-17: the sender row outlived its receipt, so every mail call tried to record the
  // mailbox again and failed on the address's unique key; the role could not send at all.
  const f = fixture(2, false);
  const email = "kept@product.test";
  f.accounts.set(email, { email, first_name: "Noah", status: 1, setup_pending: false });
  f.assignments.push({ email, userId: "owner", displayName: "", createdAt: new Date() });
  f.senders.seed({ email, attached: true, displayName: "Noah" });
  expect(await adoptAssignedSenders(f.prisma, f.rest, context, "source")).toEqual([email]);
  expect(f.rows.filter((row) => row.kind === "instantly_sender_account")).toHaveLength(0);
});
it("never adopts an assigned mailbox another account already holds", async () => {
  const f = fixture(2, false);
  const email = "held@product.test";
  f.accounts.set(email, { email, first_name: "Other", status: 1, setup_pending: false });
  f.rows.push({
    id: "foreign",
    kind: "instantly_sender_account",
    status: "completed",
    idempotencyKey: `instantly-sender-mailbox:${email}`,
    result: { email, displayName: "Other", domain: "product.test", attached: true },
    request: { serverId: "source" },
    run: { userId: "someone-else", spaceId: "elsewhere" },
    spaceId: "elsewhere",
  });
  f.assignments.push({ email, userId: "owner", displayName: "", createdAt: new Date() });
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({ senders: [], defaultMailbox: null });
  expect(f.accounts.get(email)?.first_name).toBe("Other");
});

it("a sender read for a preview takes no pool mailbox and opens no order", async () => {
  // Orca-Pursue L25: a preview may not trigger a send or a hidden mailbox order.
  const f = fixture(1, false);
  plan.pool.push("pool1@product.test");
  const created = vi.fn(async () => ({ count: 1 }));
  Object.assign(f.prisma.accountMailboxOrder, { createMany: created });
  const onFreeAddressRequest = vi.fn();
  // Since 12-07 Gmail is not a user connection, so no own-mail route either.
  gmailListed.value = false;
  const read = await ensureSendingIdentity(f.prisma, f.rest, { ...context, onFreeAddressRequest },
    "source", { operation: "read" }).finally(() => {
    gmailListed.value = true;
  });
  expect(plan.pool).toEqual(["pool1@product.test"]);
  expect(f.assignments).toEqual([]);
  expect(created).not.toHaveBeenCalled();
  expect(onFreeAddressRequest).not.toHaveBeenCalled();
  // The platform sets this plan account up on its first real request: no support notice.
  expect(read).not.toHaveProperty("missingSender");
});

it("registers the empty pool request without turning a wait failure into a failed proposal", async () => {
  const f = fixture(1, false);
  let placed = false;
  Object.assign(f.prisma.accountMailboxOrder, {
    findUnique: async () => (placed ? { status: "pending" } : null),
    createMany: async () => {
      placed = true;
      return { count: 1 };
    },
  });
  const onFreeAddressRequest = vi.fn(async () => { throw new Error("queue unavailable"); });
  const proposed = await ensureSendingIdentity(f.prisma, f.rest, { ...context, onFreeAddressRequest },
    "source", { operation: "propose", display_name: "Pat Owner" });
  expect(proposed).toMatchObject({ state: "setup_pending" });
  expect(onFreeAddressRequest).toHaveBeenCalledOnce();
  expect(f.orders()).toBe(0);
});

it("does not claim a replacement or open an order from an ordinary mailbox poll", async () => {
  const f = fixture(1, false);
  plan.pool.push("replacement@product.test");
  const onFreeAddressRequest = vi.fn();
  const poll = { ...context, [mailboxPoll]: true, onFreeAddressRequest };
  await ensureSendingIdentity(f.prisma, f.rest, poll, "source", { operation: "read" });
  expect(plan.pool).toEqual(["replacement@product.test"]);
  expect(f.assignments).toEqual([]);
  expect(onFreeAddressRequest).not.toHaveBeenCalled();
  expect(f.rest).not.toHaveBeenCalled();
});

it("serializes an empty pool request with a concurrent claim after replenishment", async () => {
  const f = fixture(1, false);
  let placed = false;
  Object.assign(f.prisma.accountMailboxOrder, {
    findUnique: async () => placed ? { status: "pending" } : null,
    createMany: async () => {
      placed = true;
      plan.pool.push("replacement@product.test");
      return { count: 1 };
    },
  });
  const claim = () => claimPlanPoolMailboxes(f.prisma, context);
  expect(await Promise.all([claim(), claim()])).toEqual([[], []]);
  expect(plan.pool).toEqual(["replacement@product.test"]);
  expect(f.assignments).toEqual([]);
});

it.each(["pending", "ordering", "ordered"])("does not take a refilled pool address while a free order is %s", async (status) => {
  const f = fixture(1, false);
  Object.assign(f.prisma.accountMailboxOrder, { findUnique: async () => ({ status }) });
  plan.pool.push("replacement@product.test");
  const onFreeAddressRequest = vi.fn();
  const request = { ...context, onFreeAddressRequest };
  expect(await claimPlanPoolMailboxes(f.prisma, request)).toEqual([]);
  expect(onFreeAddressRequest).toHaveBeenCalledOnce();
  await expect(ensureSendingIdentity(f.prisma, f.rest, request, "source", {
    operation: "propose", display_name: "Pat Owner",
  })).resolves.toMatchObject({ state: "setup_pending" });
  expect(plan.pool).toEqual(["replacement@product.test"]);
  expect(f.assignments).toEqual([]);
  expect(f.rest).not.toHaveBeenCalled();
});

it("only reads the delivered address during an order wait", async () => {
  const f = fixture(1, false);
  const email = "pool1@product.test";
  f.accounts.set(email, { email, status: 1, setup_pending: false, warmup_status: 0 });
  plan.pool.push(email);
  const poll = { ...context, [mailboxPoll]: email };
  const result = await ensureSendingIdentity(f.prisma, f.rest, poll, "source", { operation: "read" });
  expect(result).toMatchObject({ senders: [{ email, usable: true }] });
  expect(f.rest).toHaveBeenCalledExactlyOnceWith("GET", `/accounts/${encodeURIComponent(email)}`);
  expect(plan.pool).toEqual([email]);
  expect(f.rows).toHaveLength(0);
});

it("gives a new account the pool mailboxes its plan allows, under the account's name", async () => {
  const f = fixture(1, false);
  const email = "pool1@product.test";
  f.accounts.set(email, { email, first_name: "Pool", status: 1, setup_pending: false });
  plan.pool.push(email, "pool2@product.test");
  expect(await claimPlanPoolMailboxes(f.prisma, context)).toEqual([email]);
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({
    senders: [{ email, displayName: "Pat Owner", state: "active" }],
    sendsFrom: "outreach_mailbox",
    mailboxLimit: 1,
  });
  expect(f.accounts.get(email)?.first_name).toBe("Pat Owner");
  // It holds one now: later reads take no more from the pool.
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" });
  expect(plan.pool).toEqual(["pool2@product.test"]);
  expect(f.orders()).toBe(0);
});

it.each([true, false])("reports readiness for the added pool mailbox (pending %s)", async (pending) => {
  const f = fixture(2, false);
  for (const email of ["a@product.test", "b@product.test", "c@product.test"])
    f.accounts.set(email, { email, first_name: "Pool", status: 1, setup_pending: false });
  f.accounts.get("b@product.test")!.setup_pending = pending;
  plan.pool.push("a@product.test", "b@product.test", "c@product.test");
  plan.limit = 1;
  await claimPlanPoolMailboxes(f.prisma, context);
  plan.limit = 2;
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" });
  expect(
    await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Acme Hiring",
    }),
  ).toMatchObject({ state: "added", usable: !pending, email: "b@product.test", displayName: "Acme Hiring" });
  expect(
    await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Acme Hiring",
    }),
  ).toMatchObject({ state: "limit_reached", mailboxLimit: 2 });
  expect(plan.pool).toEqual(["c@product.test"]);
  expect(f.orders()).toBe(0);
});

it("returns a pool mailbox the mail service does not have and takes the next one", async () => {
  const f = fixture(1, false);
  const email = "pool2@product.test";
  f.accounts.set(email, { email, first_name: "Pool", status: 1, setup_pending: false });
  plan.pool.push("gone@product.test", email);
  await claimPlanPoolMailboxes(f.prisma, context);
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" });
  expect(f.assignments.map((row) => row.email)).toEqual([]);
  // The next real request (not a read) takes the next one.
  expect(await claimPlanPoolMailboxes(f.prisma, context)).toEqual([email]);
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({ senders: [{ email, state: "active" }] });
});

it("keeps an account that already sends from its own campaigns' mailbox out of the pool", async () => {
  const f = fixture(1, false);
  f.roles.seed(
    "role:source:role",
    { campaignId: "c1", eaccount: "old@product.test" },
    { userId: context.userId, spaceId: context.spaceId },
  );
  plan.pool.push("pool@product.test");
  await ensureSendingIdentity(f.prisma, f.rest, context, "source", { operation: "read" });
  expect(plan.pool).toEqual(["pool@product.test"]);
});

it("takes only the plan's first address from the pool; paid ones come from their own order", async () => {
  // The limit already includes the paid five (rakazo_account_plan adds them).
  const f = fixture(6, false);
  for (const email of ["a@product.test", "b@product.test", "c@product.test"])
    f.accounts.set(email, { email, first_name: "Pool", status: 1, setup_pending: false });
  plan.pool.push("a@product.test", "b@product.test", "c@product.test");
  // Free plan (1) plus one paid pack of five.
  plan.purchased = 5;
  expect(await claimPlanPoolMailboxes(f.prisma, context)).toEqual(["a@product.test"]);
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect((read as { senders: unknown[] }).senders).toHaveLength(1);
  expect(plan.pool).toEqual(["b@product.test", "c@product.test"]);
  // Asking for another address while the paid ones are on their way takes none from the pool.
  await expect(
    ensureSendingIdentity(f.prisma, f.rest, context, "source", {
      operation: "propose",
      display_name: "Acme Hiring",
    }),
  ).rejects.toThrow("No sending email yet");
  expect(plan.pool).toEqual(["b@product.test", "c@product.test"]);
});

it("leaves the pool alone for an account plan limits do not apply to", async () => {
  const f = fixture(2, false);
  plan.exempt = true;
  plan.pool.push("pool@product.test");
  const read = await ensureSendingIdentity(f.prisma, f.rest, context, "source", {
    operation: "read",
  });
  expect(read).toMatchObject({ senders: [] });
  expect(read).not.toHaveProperty("mailboxLimit");
  expect(plan.pool).toEqual(["pool@product.test"]);
});
