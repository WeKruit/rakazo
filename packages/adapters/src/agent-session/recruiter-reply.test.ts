import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type { ConversationSessionKey } from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import { suggestRecruiterReply } from "./recruiter-reply.js";
import type { SessionDriverDeps } from "./session-driver.js";

const model = vi.hoisted(() => ({
  provider: "openai",
  id: "gpt-6-luna",
}));
const complete = vi.hoisted(() => vi.fn());
const usage = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn());
vi.mock("../ai-consent.js", () => ({
  recruitingDraftModel: () => ({ model, recipient: { key: "recipient" } }),
}));
vi.mock("./harness-models.js", () => ({
  createAccountModels: () => ({ model, models: { completeSimple: complete } }),
}));
vi.mock("./run-projection.js", () => ({ recordRunUsage: usage }));
vi.mock("./session-models.js", () => ({ resolveConnectedModelFor: connect }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("binds billing, consent, provider and the public draft to one account and one run", async () => {
  connect.mockResolvedValue({ ...model, apiKey: "fixture-secret" });
  const append = vi.fn();
  const consent = vi.fn().mockResolvedValue({ version: AI_DISCLOSURE_VERSION });
  const spend = vi.fn().mockResolvedValue(null);
  const latest = vi.fn().mockResolvedValue([
    {
      id: "answer",
      role: "bot",
      botId: "b",
      piEntryId: "e",
      runId: "r",
      blocks: [{ kind: "text", text: "Four matches." }],
    },
    {
      id: "ask",
      role: "user",
      blocks: [{ kind: "text", text: "Show me matches." }],
    },
  ]);
  const deps = {
    load: { readAccountSpend: spend },
    prisma: {
      message: { findMany: latest },
      sessionInput: { findMany: vi.fn().mockResolvedValue([]) },
      aiDataConsent: { findUnique: consent },
    },
    projection: { events: { append } },
  } as unknown as SessionDriverDeps;
  const key = {
    userId: "u",
    spaceId: "s",
    threadId: "t",
    botId: "b",
    sessionId: "session",
  } as ConversationSessionKey & { sessionId: string };
  const run = () =>
    suggestRecruiterReply(
      deps,
      key,
      { runId: "r", messageId: "ask", entryId: "e" },
      [],
      new AbortController().signal,
    );
  consent.mockResolvedValueOnce(null).mockResolvedValueOnce({ version: "expired" });
  await run();
  await run();
  spend.mockResolvedValueOnce({ capUsd: 1, spentUsd: 1, reached: true });
  await run();
  expect(complete).not.toHaveBeenCalled();
  expect(latest).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  connect.mockResolvedValueOnce({
    ...model,
    apiKey: "fixture-secret",
    baseUrl: "https://other.example/v1",
  });
  await run();
  expect(complete).not.toHaveBeenCalled();
  expect(consent).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        userId_spaceId_recipientKey: {
          userId: "u",
          spaceId: "s",
          recipientKey: "recipient",
        },
      },
    }),
  );
  const draft = "Which evidence supports the matches?";
  const result = {
    stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify({ kind: "inspect", draft }) }],
    usage: { input: 100, output: 20, cost: { total: 0.000004 } },
  };
  complete.mockResolvedValueOnce({ ...result, stopReason: "length" }).mockResolvedValueOnce(result);
  await run();
  expect(append).not.toHaveBeenCalled();
  await run();
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete).toHaveBeenCalledWith(
    model,
    expect.anything(),
    expect.objectContaining({
      maxTokens: 80,
      maxRetries: 0,
      samplingParams: {
        store: false,
        text: { format: { type: "json_object" } },
      },
    }),
  );
  expect(connect).toHaveBeenCalledWith(
    expect.anything(),
    { userId: "u", spaceId: "s" },
    "openai",
    "gpt-6-luna",
    expect.any(Function),
  );
  expect(usage).toHaveBeenCalledWith(
    expect.anything(),
    { ...key, runId: "r" },
    expect.objectContaining({
      costUsd: 0.000004,
      callId: "draft:e",
      provider: model.provider,
    }),
  );
  expect(append).toHaveBeenCalledExactlyOnceWith({
    type: "thread.suggestion",
    threadId: "t",
    spaceId: "s",
    botId: "b",
    runId: "r",
    payload: { messageId: "answer", text: draft },
  });
});
