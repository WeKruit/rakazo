import { Prisma } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import {
  needsSenderNotice,
  notifyLowMailboxPool,
  notifyMissingSender,
} from "./sender-missing-notice.js";

const run = { id: "run", userId: "user", spaceId: "space" };
function fixture(
  supportEmail: string | null = "support@example.test",
  pool = { left: 0, pooled: false },
) {
  const keys = new Set<string>();
  const send = vi.fn(async () => undefined);
  const prisma = {
    deploymentSettings: { findUnique: vi.fn(async () => ({ supportEmail })) },
    user: { findUnique: vi.fn(async () => ({ email: "recruiter@agency.test" })) },
    $queryRaw: vi.fn(async () => [pool]),
    externalEffect: {
      create: vi.fn(async ({ data }: { data: { idempotencyKey: string } }) => {
        if (keys.has(data.idempotencyKey))
          throw new Prisma.PrismaClientKnownRequestError("duplicate", {
            code: "P2002",
            clientVersion: "test",
          });
        keys.add(data.idempotencyKey);
        return data;
      }),
    },
  };
  return { deps: { prisma: prisma as never, email: { send } as never }, send };
}

it("finds the notice flag in a wrapped sender read", () => {
  expect(needsSenderNotice({ content: [{ missingSender: true }] })).toBe(true);
  expect(needsSenderNotice({ senders: [] })).toBe(false);
});

it("emails support once per account when an account has no sending mailbox", async () => {
  const f = fixture();
  expect(await notifyMissingSender(f.deps, run)).toBe(true);
  expect(await notifyMissingSender(f.deps, run)).toBe(false);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledWith(
    expect.objectContaining({
      to: "support@example.test",
      text: expect.stringContaining("recruiter@agency.test"),
    }),
  );
});

it("sends nothing without a support address", async () => {
  const f = fixture(null);
  expect(await notifyMissingSender(f.deps, run)).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
});

it("tells support once a day when the mailbox pool runs low, never before anything was pooled", async () => {
  const day = new Date("2026-12-07T10:00:00Z");
  expect(await notifyLowMailboxPool(fixture().deps, run, day)).toBe(false);
  expect(
    await notifyLowMailboxPool(fixture(undefined, { left: 3, pooled: true }).deps, run, day),
  ).toBe(false);
  const f = fixture(undefined, { left: 2, pooled: true });
  expect(await notifyLowMailboxPool(f.deps, run, day)).toBe(true);
  expect(await notifyLowMailboxPool(f.deps, run, day)).toBe(false);
  expect(await notifyLowMailboxPool(f.deps, run, new Date("2026-12-08T10:00:00Z"))).toBe(true);
  expect(f.send).toHaveBeenCalledWith(
    expect.objectContaining({ subject: "Sending mailbox pool: 2 left" }),
  );
});
