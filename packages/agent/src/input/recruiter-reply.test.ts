import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { nativeDraftGrant, publishNativeDraft } from "./recruiter-reply.js";
import type { SessionDriverDeps } from "../runtime/session-driver.js";

const key = {
  userId: "user",
  spaceId: "space",
  botId: "bot",
  threadId: "role",
  sessionId: "session",
};
const target = { runId: "run", entryId: "answer", grant: 100, resultAt: Date.now() };
const reply = {
  id: "public",
  role: "bot",
  botId: "bot",
  runId: "run",
  piEntryId: "answer",
  blocks: [{ kind: "text", text: "I found four matches." }],
};
function setup() {
  const controller = new AbortController();
  const append = vi.fn();
  const grant = vi.fn(async () => ({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(100) }));
  const spend = vi.fn(async () => ({ spentUsd: 1, capUsd: 10 }));
  const messages = vi.fn(async (): Promise<object[]> => [reply]);
  const deps = {
    load: { replySuggestions: true, readAccountSpend: spend },
    projection: { events: { append } },
    prisma: { aiDataConsent: { findUnique: grant }, message: { findMany: messages } },
  } as unknown as SessionDriverDeps;
  const publish = () =>
    publishNativeDraft(deps, key, target, "Show the four matches", [], controller.signal);
  return { deps, controller, grant, spend, append, messages, publish };
}

it("fails closed on unavailable grants, disabled suggestions and exhausted budgets", async () => {
  const { deps, grant, spend } = setup();
  expect(await nativeDraftGrant(deps, key)).toBe(100);
  grant.mockRejectedValueOnce(new Error("offline"));
  expect(await nativeDraftGrant(deps, key)).toBeNull();
  spend.mockResolvedValueOnce({ spentUsd: 10, capUsd: 10 });
  expect(await nativeDraftGrant(deps, key)).toBeNull();
  deps.load.replySuggestions = false;
  expect(await nativeDraftGrant(deps, key)).toBeNull();
  expect(grant).toHaveBeenCalledTimes(3);
});

it("attaches to the actual answer even after a work summary without sending a message", async () => {
  const { messages, append, publish } = setup();
  messages.mockResolvedValueOnce([{ ...reply, id: "steps", piEntryId: null, blocks: [{ kind: "steps", steps: [] }] }, reply]);
  await publish();
  expect(messages).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { threadId: "role", thread: { userId: "user", spaceId: "space" } },
    }),
  );
  expect(append).toHaveBeenCalledExactlyOnceWith({
    spaceId: "space",
    threadId: "role",
    runId: "run",
    botId: "bot",
    type: "thread.suggestion",
    payload: { messageId: "public", text: "Show the four matches" },
  });
});

it("drops stale answers, card decisions, revoked and replaced grants and cancelled work", async () => {
  const { messages, grant, controller, append, publish } = setup();
  for (const changes of [
    { role: "user" },
    { botId: "other" },
    { runId: "other" },
    { piEntryId: "other" },
    { blocks: [{ kind: "ask", approvalEffectId: "send" }] },
  ]) {
    messages.mockResolvedValueOnce([{ ...reply, ...changes }, reply]);
    await publish();
  }
  grant.mockResolvedValueOnce({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(101) });
  await publish();
  grant.mockResolvedValueOnce(null as never);
  await publish();
  grant.mockImplementationOnce(async () => {
    controller.abort();
    return { version: AI_DISCLOSURE_VERSION, grantedAt: new Date(100) };
  });
  await publish();
  expect(append).not.toHaveBeenCalled();
});
