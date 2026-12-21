import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";

const openRequestFacts = vi.fn(async (..._args: unknown[]): Promise<{ requestId: string; text: string } | null> => null);
vi.mock("@rakazo/domain/search", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/search")>()),
  openRequestFacts: (...args: unknown[]) => openRequestFacts(...args),
}));
const { openRequestAtStop } = await import("./open-request-at-stop.js");

const scope = { userId: "u", spaceId: "s", threadId: "t", botId: "b" };
const prisma = (roleId: string | null) =>
  ({
    thread: { findFirst: async () => (roleId ? {
      activeRecruitingRoleId: roleId,
      activeRecruitingRole: { searchRequests: [{ sourceMessageId: "req" }] },
      messages: [],
    } : null) },
    $transaction: async (run: (tx: unknown) => unknown) => run({}),
  }) as unknown as PrismaClient;

// Round BA mandarin 12-11: the role ended its turn with 9 still owed and nothing running.
it("gives the Stop hook the open request's facts, and nothing when none is owed or no role is bound", async () => {
  openRequestFacts.mockResolvedValueOnce({ requestId: "req", text: "Request req is not complete." });
  expect(await openRequestAtStop(prisma("role"), scope, { recruitingRequestId: "req" })).toBe("Request req is not complete.");
  expect(openRequestFacts.mock.calls[0]!.slice(2)).toEqual(["req", false, Number.NEGATIVE_INFINITY, true]);
  expect(await openRequestAtStop(prisma("role"), scope, { recruitingRequestId: "req" })).toBeNull();
  expect(await openRequestAtStop(prisma(null), scope, { recruitingRequestId: "req" })).toBeNull();
});

it("never fails the stop when the read fails", async () => {
  openRequestFacts.mockRejectedValueOnce(new Error("db down"));
  expect(await openRequestAtStop(prisma("role"), scope, { recruitingRequestId: "req" })).toBeNull();
});

it("never assigns qualified people for a missing, foreign or superseded source", async () => {
  openRequestFacts.mockClear();
  for (const source of [undefined, {}, { messageId: "foreign" }, { recruitingRequestId: "earlier" }])
    expect(await openRequestAtStop(prisma("role"), scope, source)).toBeNull();
  expect(openRequestFacts).not.toHaveBeenCalled();
});
