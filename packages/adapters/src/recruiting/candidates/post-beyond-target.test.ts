import { expect, it, vi } from "vitest";
import { postPeopleBeyondTarget } from "./post-beyond-target.js";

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
