import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";

const openRequestFacts = vi.fn(async (..._args: unknown[]): Promise<{ requestId: string; text: string } | null> => null);
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  openRequestFacts: (...args: unknown[]) => openRequestFacts(...args),
}));
const { openRequestAtStop } = await import("./open-request-at-stop.js");

const scope = { userId: "u", spaceId: "s", threadId: "t", botId: "b" };
const prisma = (roleId: string | null) =>
  ({
    thread: { findFirst: async () => (roleId ? { activeRecruitingRoleId: roleId } : null) },
    $transaction: async (run: (tx: unknown) => unknown) => run({}),
  }) as unknown as PrismaClient;

// Round BA mandarin 12-11: the role ended its turn with 9 still owed and nothing running.
it("gives the Stop hook the open request's facts, and nothing when none is owed or no role is bound", async () => {
  openRequestFacts.mockResolvedValueOnce({ requestId: "req", text: "Request req is not complete." });
  expect(await openRequestAtStop(prisma("role"), scope)).toBe("Request req is not complete.");
  expect(openRequestFacts.mock.calls[0]![4]).toBe(Number.NEGATIVE_INFINITY);
  expect(await openRequestAtStop(prisma("role"), scope)).toBeNull();
  expect(await openRequestAtStop(prisma(null), scope)).toBeNull();
});

it("keeps a distinct authorized request open after a different handoff was steered", async () => {
  openRequestFacts.mockResolvedValueOnce({ requestId: "new", text: "The new request is open." });
  const findFirst = vi.fn().mockResolvedValueOnce({ id: "later" }).mockResolvedValueOnce({
    clientNonce: "start-role:sdk-source:old",
  });
  const db = Object.assign(prisma("role"), { message: { findFirst } });
  expect(await openRequestAtStop(db, scope, "role-copy")).toBe("The new request is open.");
});

it("never fails the stop when the read fails", async () => {
  openRequestFacts.mockRejectedValueOnce(new Error("db down"));
  expect(await openRequestAtStop(prisma("role"), scope)).toBeNull();
});
