import { expect, it, vi } from "vitest";
import { roleRequestState } from "@rakazo/db";
import { postPeopleBeyondTarget } from "./post-beyond-target.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  roleRequestState: vi.fn(),
}));

const scope = { userId: "user", spaceId: "space", threadId: "thread", botId: "bot" };

it("tries the post again when the run it used ended before the save (round AK 12-10)", async () => {
  const findFirst = vi
    .fn()
    .mockRejectedValueOnce(new Error("IsolationError: Resource not found"))
    .mockResolvedValue(null);
  await postPeopleBeyondTarget({ prisma: { thread: { findFirst } } as never }, scope, 0);
  expect(findFirst).toHaveBeenCalledTimes(2);
});

it("gives up after three failed attempts without failing the caller", async () => {
  const findFirst = vi.fn().mockRejectedValue(new Error("down"));
  await expect(
    postPeopleBeyondTarget({ prisma: { thread: { findFirst } } as never }, scope, 0),
  ).resolves.toBeUndefined();
  expect(findFirst).toHaveBeenCalledTimes(3);
});

it("leaves people beyond the target in Results while the first ten await review (prod 12-16)", async () => {
  const state = {
    requestId: "request",
    remaining: 0,
    qualifyingNotShownInChat: [{ candidateKey: "linkedin:/in/a" }],
  };
  const run = { findFirst: vi.fn().mockResolvedValue({ status: "queued" }) };
  const prisma = {
    thread: { findFirst: vi.fn().mockResolvedValue({ activeRecruitingRoleId: "role" }) },
    recruitingRole: { findFirst: vi.fn().mockResolvedValue({ revision: 1 }) },
    run,
  } as never;
  vi.mocked(roleRequestState).mockResolvedValueOnce({ ...state, awaitingFirstTenReview: true, listRoomBeforeReview: 0 } as never);
  await postPeopleBeyondTarget({ prisma }, scope, 0);
  expect(run.findFirst).not.toHaveBeenCalled();
  vi.mocked(roleRequestState).mockResolvedValueOnce(state as never);
  await postPeopleBeyondTarget({ prisma }, scope, 0);
  expect(run.findFirst).toHaveBeenCalledTimes(1);
});
