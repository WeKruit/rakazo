import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";

const continueRoleDiscovery = vi.fn(async (..._args: unknown[]) => "session");
const progress = { requestId: "req", target: 40, counted: 36, remaining: 4 };
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  roleRequestProgress: async () => progress,
  continueRoleDiscovery: (...args: unknown[]) => continueRoleDiscovery(...args),
}));
const { continueOpenRequest } = await import("./continue-open-request.js");

describe("continueOpenRequest", () => {
  it("continues again after a search saved people who do not count, but not after one that saved nobody", async () => {
    // Round BM mandarin 12-12: with a must-confirm requirement, each search saved 4–5 people whose
    // requirement stayed unconfirmed, so the count stayed at 36 and a key made of the count alone
    // was already spent; the request stopped at 36 of 40 with nothing running.
    let saved = 164;
    const prisma = {
      thread: { findFirst: async () => ({ activeRecruitingRoleId: "role" }) },
      recruitingCandidate: { count: async () => saved },
      $transaction: async (run: (tx: unknown) => unknown) => run({}),
    } as unknown as PrismaClient;
    const scope = { userId: "u", spaceId: "s", threadId: "t", botId: "b" };
    await continueOpenRequest(prisma, scope);
    saved = 168;
    await continueOpenRequest(prisma, scope);
    const causes = continueRoleDiscovery.mock.calls.map((call) => call[2]);
    expect(new Set(causes).size).toBe(2);
    await continueOpenRequest(prisma, scope);
    expect(continueRoleDiscovery.mock.calls.at(-1)![2]).toBe(causes[1]);
  });
});
