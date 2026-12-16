import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type { ConversationSessionKey } from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import { suggestRecruiterReply } from "./recruiter-reply.js";
import type { SessionDriverDeps } from "./session-driver.js";

const info = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/logging", () => ({ getLogger: () => ({ info }) }));
const model = vi.hoisted(() => ({
  provider: "openai",
  id: "gpt-6-luna",
}));
const complete = vi.hoisted(() => vi.fn());
const usage = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn());
const owned = vi.hoisted(() => vi.fn());
const accountModel = vi.hoisted(() => vi.fn());
vi.mock("../ai-consent.js", () => ({
  recruitingDraftModel: () => ({ model, recipient: { key: "recipient" } }),
}));
vi.mock("@rakazo/db", () => ({ findModelCredential: owned }));
vi.mock("./harness-models.js", () => ({
  createAccountModels: (request: unknown) => {
    accountModel(request);
    return { model, models: { completeSimple: complete } };
  },
}));
vi.mock("./run-projection.js", () => ({ recordRunUsage: usage }));
vi.mock("./session-models.js", () => ({ resolveConnectedModelFor: connect }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("binds billing, consent, provider and the public draft to one account and one run", async () => {
  vi.stubEnv("OPENAI_API_KEY", "");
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
  // Revoking while a provider call is outstanding must suppress the late result.
  complete.mockImplementationOnce(async () => {
    consent.mockResolvedValue(null);
    return result;
  });
  await run();
  expect(complete).toHaveBeenCalledTimes(3);
  expect(append).toHaveBeenCalledOnce();
  expect(info.mock.calls.map(([, fields]) => fields.outcome)).toEqual([
    "no_grant",
    "no_grant",
    "budget",
    "endpoint",
    "incomplete",
    "published",
    "grant_changed",
  ]);
  const published = info.mock.calls.find(([, fields]) => fields.outcome === "published");
  expect(published).toEqual([
    "recruiting.draft.result",
    {
      outcome: "published",
      stage: "publish",
      elapsedMs: expect.any(Number),
      modelMs: expect.any(Number),
      suggestionId: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  ]);
  for (const value of [draft, "fixture-secret", "answer", "Four matches."])
    expect(JSON.stringify(info.mock.calls)).not.toContain(value);
});

it("uses the deployment's own key for the draft vendor unless the account connected one", async () => {
  vi.stubEnv("OPENAI_API_KEY", "deployment-fixture");
  const reply = {
    stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify({ kind: "inspect", draft: "Which ones?" }) }],
    usage: { input: 1, output: 1, cost: { total: 0 } },
  };
  complete.mockResolvedValue(reply);
  const deps = {
    load: { readAccountSpend: vi.fn().mockResolvedValue(null) },
    prisma: {
      message: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "answer",
            role: "bot",
            botId: "b",
            piEntryId: "e",
            runId: "r",
            blocks: [{ kind: "text", text: "Four matches." }],
          },
          { id: "ask", role: "user", blocks: [{ kind: "text", text: "Show me matches." }] },
        ]),
      },
      sessionInput: { findMany: vi.fn().mockResolvedValue([]) },
      aiDataConsent: { findUnique: vi.fn().mockResolvedValue({ version: AI_DISCLOSURE_VERSION }) },
    },
    projection: { events: { append: vi.fn() } },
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
  owned.mockResolvedValueOnce(null);
  // Slow usage persistence must not make an on-time prediction miss its deadline.
  let release!: () => void;
  usage.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const finished = vi.fn();
  const pending = run().then(finished);
  try {
    await vi.waitFor(() => expect(deps.projection.events.append).toHaveBeenCalledOnce(), {
      timeout: 500,
    });
    expect(finished).not.toHaveBeenCalled();
  } finally {
    release();
    await pending;
  }
  expect(connect).not.toHaveBeenCalled();
  expect(accountModel).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: { ...model, apiKey: "deployment-fixture" } }),
  );
  owned.mockResolvedValueOnce({ id: "own" });
  connect.mockResolvedValueOnce({ ...model, apiKey: "account-fixture" });
  await run();
  expect(connect).toHaveBeenCalledOnce();
  expect(accountModel).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: { ...model, apiKey: "account-fixture" } }),
  );

  // Storage latency must not spend Luna's request budget. Simulate a late SDK success
  // after the request timeout: charge for the response, but never publish it.
  const timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  complete.mockImplementationOnce(async (_model, _context, options) => {
    expect(timer).toHaveBeenCalledWith(5000);
    timeout.abort(new DOMException("expired", "TimeoutError"));
    expect(options.signal.aborted).toBe(true);
    return reply;
  });
  await run();
  expect(usage).toHaveBeenCalledTimes(3);
  expect(deps.projection.events.append).toHaveBeenCalledTimes(2);
  expect(info).toHaveBeenLastCalledWith(
    "recruiting.draft.result",
    expect.objectContaining({ outcome: "timeout", stage: "inference" }),
  );
});
