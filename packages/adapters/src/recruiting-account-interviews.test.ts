import { ORPCError } from "@orpc/server";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@rakazo/domain/interviews", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/interviews")>()),
  saveRoleInterviews: vi.fn(async () => true),
}));
const { INTERVIEW_REFRESH_MS, roleInterviews } = await import("./recruiting-account-interviews.js");

const prisma = {} as PrismaClient;
const actor = { userId: "user", spaceId: "space" };
const fresh = { correspondence: { events: [] }, scheduling: null } as never;

describe("roleInterviews", () => {
  afterEach(() => vi.useRealTimers());

  it("refuses a role the read refused again without reading for the refresh interval", async () => {
    vi.useFakeTimers();
    const role = { roleId: "refused-role", threadId: "thread" };
    const read = vi.fn(async () => {
      throw new ORPCError("NOT_FOUND");
    });
    const run = () => roleInterviews(prisma, actor, role, undefined, read, read);
    await expect(run()).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(INTERVIEW_REFRESH_MS);
    await expect(run()).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads again after any other failure and never remembers an allowed read", async () => {
    const role = { roleId: "flaky-role", threadId: "thread" };
    const read = vi.fn().mockRejectedValueOnce(new Error("provider down")).mockResolvedValue(fresh);
    const run = () => roleInterviews(prisma, actor, role, undefined, read, read);
    await expect(run()).rejects.toThrow("provider down");
    await expect(run()).resolves.toBe(fresh);
    await expect(run()).resolves.toBe(fresh);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("answers a narrower first read and saves the full one from the background", async () => {
    const { saveRoleInterviews } = await import("@rakazo/domain/interviews");
    const role = { roleId: "home-role", threadId: "thread" };
    const narrow = { correspondence: { events: [], narrow: true }, scheduling: undefined } as never;
    const read = vi.fn(async () => narrow);
    const background = vi.fn(async () => fresh);
    await expect(
      roleInterviews(prisma, actor, role, undefined, read, background, false),
    ).resolves.toBe(narrow);
    await vi.waitFor(() =>
      expect(saveRoleInterviews).toHaveBeenCalledWith(prisma, actor, {
        ...role,
        ...(fresh as object),
      }),
    );
    expect(saveRoleInterviews).not.toHaveBeenCalledWith(
      prisma,
      actor,
      expect.objectContaining(narrow),
    );
  });
});
