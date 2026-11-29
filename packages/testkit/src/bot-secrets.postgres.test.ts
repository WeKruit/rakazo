import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioEmulator } from "@rakazo/adapters";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { createApp } from "../../../apps/api/src/app.ts";
import { CARD_NOT_AVAILABLE_REFUSAL } from "../../adapters/src/agent-session/hooks/before-tool-guards.js";
import { waitForBotIntro } from "./bot-intro.js";
import { makeDeploymentOwner } from "./deployment-owner.js";
import { sessionCookieHeader } from "./index.js";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "./model-emulator.js";
import { startModelEmulator } from "./model-emulator.js";
import type { ThreadSent } from "./sent-run.js";
import { runOfSend } from "./sent-run.js";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;
const origin = "http://127.0.0.1:5173";
const destination = {
  name: "example_api",
  origin: "https://api.example.test",
  auth: { type: "bearer" },
};
const key = "fake-reusable-api-key";
const fixtureKey = "offline-secret-lifecycle-key";

const toolResult = (request: ModelEmulatorRequest) =>
  String(request.messages.findLast((message) => message.role === "tool")?.content ?? "");
const call = (id: string, name: string, args: Record<string, unknown>): ModelEmulatorStep => ({
  expect() {},
  response: { type: "tool", id, name, arguments: args },
});
const reply = (text: string, check: ModelEmulatorStep["expect"] = () => {}): ModelEmulatorStep => ({
  expect: check,
  response: { type: "text", text },
});
const askSecret = (id: string, extra: Record<string, unknown> = {}) =>
  call(id, "request_secret", {
    label: "API key",
    purpose: "api_key",
    credential: destination,
    ...extra,
  });
const authenticatedRequest = (id: string) =>
  call(id, "secret_request", { name: destination.name, url: `${destination.origin}/v1/items` });

describeIntegration("reusable credential lifecycle", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let model: Awaited<ReturnType<typeof startModelEmulator>>;
  const steps: ModelEmulatorStep[] = [];
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-secret-lifecycle-"));
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const auth = new Headers(init?.headers).get("Authorization");
    return Response.json({
      authenticated: auth === `Bearer ${key}` || auth === `Bearer ${key}-rotated`,
      echo: auth,
    });
  });

  beforeAll(async () => {
    model = await startModelEmulator({
      apiKey: fixtureKey,
      introReply: "Ready to call the example API.",
      steps,
    });
    const { createApp } = await import("../../../apps/api/src/app.ts");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      realtimeDatabaseUrl: process.env.DATABASE_URL!,
      authUrl: origin,
      webOrigin: origin,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "pi",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      composio: new ComposioEmulator(),
      encryptionKey: "offline-secret-lifecycle-encryption-key",
      remoteConnectors: {
        fetch,
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
      },
    });
  });
  afterAll(async () => {
    await handles?.stop();
    await model?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("saves, reuses, rotates and revokes without model-visible plaintext", async () => {
    steps.push(
      askSecret("save-ask"),
      reply("Saved the API key."),
      call("use-list", "list_secrets", {}),
      authenticatedRequest("use-request"),
      reply("Fetched the items.", (request) => {
        const result = JSON.parse(toolResult(request));
        expect(result).toMatchObject({ status: 200, body: { authenticated: true } });
        expect(String(result.body.echo)).toContain("[redacted]");
      }),
      askSecret("rotate-ask", { replace: true }),
      reply("Replaced the API key."),
      authenticatedRequest("rotated-request"),
      reply("Fetched with the new key."),
      call("forget", "forget_secret", { name: destination.name }),
      authenticatedRequest("forgotten-request"),
      reply("The key is gone, so the request did not run."),
    );
    const owner = await setup("lifecycle");
    const send = async (text: string) =>
      runOfSend(
        handles,
        await owner.rpc<ThreadSent>("threads/send", { botId: owner.bot.id, text }),
        { botId: owner.bot.id },
      );
    const runStatus = async (runId: string, status: string) =>
      vi.waitFor(
        async () => {
          const run = await handles.prisma.run.findUniqueOrThrow({ where: { id: runId } });
          if (run.status === "failed") model.assertComplete();
          expect(run.status).toBe(status);
        },
        { timeout: 15_000, interval: 100 },
      );
    const pendingCard = async (runId: string) => {
      await runStatus(runId, "waiting_input");
      const messages = await handles.prisma.message.findMany({
        where: { runId, role: "bot" },
        orderBy: { seq: "desc" },
      });
      const card = messages.find((message) =>
        (message.blocks as Array<{ kind?: string }>).some((block) => block.kind === "ask"),
      );
      if (!card) throw new Error("No card for the secret");
      expect(card.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "ask",
            input: "secret",
            status: "pending",
            credential: destination,
          }),
        ]),
      );
      return card;
    };
    const answer = (runId: string, messageId: string, value: string) =>
      owner.rpc("threads/answer", { botId: owner.bot.id, runId, messageId, answer: value });

    const saveRun = await send("Save the API credential.");
    const card = await pendingCard(saveRun);
    // An invalid value is refused and leaves the card pending.
    for (const invalid of ["x".repeat(16_385), "key\r\nX-Evil: injected", "key "])
      await expect(answer(saveRun, card.id, invalid)).rejects.toThrow();
    await runStatus(saveRun, "waiting_input");
    expect(await handles.prisma.botSecret.count({ where: { botId: owner.bot.id } })).toBe(0);
    await answer(saveRun, card.id, key);
    await vi.waitFor(
      async () =>
        expect(await handles.prisma.botSecret.count({ where: { botId: owner.bot.id } })).toBe(1),
      { timeout: 15_000 },
    );
    const stored = await handles.prisma.botSecret.findFirstOrThrow({
      where: { botId: owner.bot.id },
    });
    expect(stored).toMatchObject({
      ...destination,
      userId: owner.me.userId,
      spaceId: owner.me.spaceId,
    });
    expect(stored.ciphertext).toMatch(/^v2:/);
    expect(stored.ciphertext).not.toContain(key);
    await waitIdle(owner.bot.id);

    await runStatus(await send("Use the saved credential to list the items."), "completed");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(
      `Bearer ${key}`,
    );

    const rotateRun = await send("Replace the API key.");
    const rotateCard = await pendingCard(rotateRun);
    // Until the new value is answered, the saved one stays.
    expect(
      await handles.prisma.botSecret.findUniqueOrThrow({ where: { id: stored.id } }),
    ).toMatchObject({ ciphertext: stored.ciphertext });
    await answer(rotateRun, rotateCard.id, `${key}-rotated`);
    await vi.waitFor(
      async () =>
        expect(
          await handles.prisma.botSecret.findUniqueOrThrow({ where: { id: stored.id } }),
        ).not.toMatchObject({ ciphertext: stored.ciphertext }),
      { timeout: 15_000 },
    );
    await waitIdle(owner.bot.id);

    await runStatus(await send("List the items again."), "completed");
    expect(new Headers(fetch.mock.calls.at(-1)?.[1]?.headers).get("Authorization")).toBe(
      `Bearer ${key}-rotated`,
    );
    const calls = fetch.mock.calls.length;

    await runStatus(await send("Forget the API key, then try the request."), "completed");
    model.assertComplete();
    expect(await handles.prisma.botSecret.count({ where: { botId: owner.bot.id } })).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(calls);

    const [messages, events, effects, tasks] = await Promise.all([
      handles.prisma.message.findMany({ where: { threadId: owner.thread.id } }),
      handles.prisma.event.findMany({ where: { threadId: owner.thread.id } }),
      handles.prisma.externalEffect.findMany({ where: { spaceId: owner.me.spaceId } }),
      handles.prisma.task.findMany({ where: { botId: owner.bot.id } }),
    ]);
    expect(
      JSON.stringify({ requests: model.requests, messages, events, effects, tasks }),
    ).not.toContain(key);
  }, 120_000);

  // The runner shows confirmation cards only for sends (hooks/before-tool-guards.ts).
  it("an owner rule on request_secret keeps the card from opening", async () => {
    const before = model.requests.length;
    steps.push(
      askSecret("ruled-ask"),
      reply("That needs your confirmation first.", (request) => {
        expect(toolResult(request)).toBe(CARD_NOT_AVAILABLE_REFUSAL);
      }),
    );
    const owner = await setup("ruled");
    await handles.prisma.actionApprovalRule.create({
      data: {
        spaceId: owner.me.spaceId,
        createdByUserId: owner.me.userId,
        effect: "require_approval",
        matchKind: "tool",
        matchValue: "request_secret",
      },
    });
    const runId = await runOfSend(
      handles,
      await owner.rpc<ThreadSent>("threads/send", {
        botId: owner.bot.id,
        text: "Save the API credential.",
      }),
      { botId: owner.bot.id },
    );
    await vi.waitFor(
      async () =>
        expect((await handles.prisma.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe(
          "completed",
        ),
      { timeout: 15_000, interval: 100 },
    );
    model.assertComplete();
    expect(model.requests.length - before).toBeGreaterThanOrEqual(2);
    expect(await handles.prisma.botSecret.count({ where: { botId: owner.bot.id } })).toBe(0);
    const cards = await handles.prisma.message.findMany({ where: { runId, role: "bot" } });
    expect(JSON.stringify(cards)).not.toContain('"input":"secret"');
  }, 60_000);

  async function waitIdle(botId: string) {
    await waitForBotIntro(handles, botId, 30_000);
  }

  async function setup(label: string) {
    const email = `secrets-${label}-${randomUUID()}@rakazo.test`;
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email, password: "password12", name: `Secrets ${label}` }),
    });
    expect(response.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(response);
    // This account builds its own bot, which only the deployment owner may do.
    await makeDeploymentOwner(handles, email);
    const rpc = async <T>(procedure: string, body: unknown = {}): Promise<T> => {
      const reply = await handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie },
        body: JSON.stringify({ json: body }),
      });
      const payload = (await reply.json()) as { json?: T; error?: { message?: string } };
      if (!reply.ok || payload.error)
        throw new Error(payload.error?.message ?? `${procedure} failed (${reply.status})`);
      return payload.json as T;
    };
    await rpc("models/connect", {
      provider: model.model.provider,
      modelId: model.model.id,
      baseUrl: model.baseUrl,
      apiKey: fixtureKey,
      contextWindow: 160_000,
      maxTokens: 4096,
    });
    const me = await rpc<{ userId: string; spaceId: string }>("me");
    const bot = await rpc<{ id: string }>("bots/create", {
      name: `Secrets ${label}`,
      title: "",
      description: "",
      instructions: "Use the example API.",
      notifyOnFinish: false,
    });
    await waitForBotIntro(handles, bot.id);
    await rpc("bots/update", {
      botId: bot.id,
      modelProvider: model.model.provider,
      modelId: model.model.id,
    });
    const thread = await handles.prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    return { rpc, me, bot, thread };
  }
});
