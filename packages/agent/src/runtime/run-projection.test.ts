import { expect, it, vi } from "vitest";
import { createRunProjection, type RunProjectionDeps } from "./run-projection.js";

it("redacts a split secret and discards buffered text on a preview reset", async () => {
  const publishTransient = vi.fn();
  const projection = createRunProjection({
    secrets: ["fake-secret"],
    events: { publishTransient },
    prisma: {
      $transaction: (read: (tx: unknown) => unknown) => read({
        run: { findUnique: async () => ({ id: "run" }) },
      }),
    },
  } as unknown as RunProjectionDeps, {
    spaceId: "space", threadId: "thread", botId: "bot", userId: "user",
  });
  await projection.openRun("run", { trigger: "user" });
  await projection.streamText("run", "fake-se");
  expect(publishTransient).not.toHaveBeenCalled();
  await projection.streamText("run", "cret fake-");
  await projection.clearPreview("run");
  await projection.streamText("run", "New reply.0123456789");
  expect(publishTransient.mock.calls.map(([frame]) => frame.payload)).toEqual([
    { text: expect.stringMatching(/^\[redacted\]\s*$/), streaming: true },
    { text: "", streaming: true },
    { text: expect.stringMatching(/^New reply\./), streaming: true },
  ]);
  expect(publishTransient).toHaveBeenCalledWith(expect.objectContaining({
    type: "thread.progress", runId: "run", threadId: "thread", botId: "bot",
  }));
});
