import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioEmulator, FakeSandboxProvider } from "@rakazo/adapters";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { waitForBotIntro } from "./bot-intro.js";
import { makeDeploymentOwner } from "./deployment-owner.js";
import { sessionCookieHeader } from "./index.js";
import { startModelEmulator } from "./model-emulator.js";
import type { ThreadSent } from "./sent-run.js";
import { runOfSend } from "./sent-run.js";

type App = { request: (input: string, init?: RequestInit) => Promise<Response> };
const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const fixtureOrigin = "http://127.0.0.1:5173";

describe.skipIf(!databaseAvailable)("offline Pi computer approval", () => {
  beforeAll(() => {
    // Use the existing compatible-endpoint capability declaration so the real
    // executor exposes computer tools without mocking its model vision gate.
    vi.stubEnv("RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS", "offline-fixture");
  });
  afterAll(() => vi.unstubAllEnvs());

  // An owner rule that asks before a computer action holds the call on its card
  // (hooks/before-tool-guards.ts `heldByRule`): nothing reaches the sandbox before the press,
  // and the pressed card runs the exact action once as that call's result.
  it("an owner rule on computer actions holds the action for its card, then runs it once", async () => {
    let sandbox: FakeSandboxProvider;
    const requestedArgs = {
      actions: [{ kind: "type", text: "unconfirmed clipboard content" }],
      observe: false,
      settle_ms: 0,
    };
    const fixtureKey = "offline-computer-approval-key";
    const model = await startModelEmulator({
      apiKey: fixtureKey,
      introReply: "Ready to use the computer.",
      steps: [
        {
          expect(request) {
            expect(request.tools).toContainEqual(
              expect.objectContaining({
                function: expect.objectContaining({ name: "computer_act" }),
              }),
            );
          },
          response: {
            type: "tool",
            id: "ruled-action",
            name: "computer_act",
            arguments: requestedArgs,
          },
        },
        {
          expect(request) {
            const result = request.messages.findLast((message) => message.role === "tool");
            expect(result?.tool_call_id).toBe("ruled-action");
            expect(String(result?.content)).toContain("completed");
          },
          response: { type: "text", text: "Done." },
        },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-computer-approval-"));
    let stop: (() => Promise<void>) | undefined;
    try {
      const { createApp } = await import("../../../apps/api/src/app.ts");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        authUrl: fixtureOrigin,
        webOrigin: fixtureOrigin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        wakeupDriver: "memory",
        signupsEnabled: "true",
        composio: new ComposioEmulator(),
        encryptionKey: "offline-computer-fixture-encryption-key",
      });
      stop = handles.stop;
      expect(handles.sandbox).toBeInstanceOf(FakeSandboxProvider);
      sandbox = handles.sandbox as FakeSandboxProvider;
      // Keep the real fake-provider implementation; observe calls and its state
      // independently of the model's claims and the persisted effect record.
      const act = vi.spyOn(sandbox, "act");
      const email = `computer-approval-${randomUUID()}@rakazo.test`;
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: fixtureOrigin },
        body: JSON.stringify({ email, password: "password12", name: "Computer approval fixture" }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      // This account builds its own bot, which only the deployment owner may do.
      await makeDeploymentOwner(handles, email);
      await rpc(handles.app, cookie, "models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey: fixtureKey,
        contextWindow: 160_000,
        maxTokens: 4096,
      });
      const bot = await rpc<{ id: string }>(handles.app, cookie, "bots/create", {
        name: "Computer fixture",
        title: "",
        description: "",
        instructions: "Complete the computer task.",
        notifyOnFinish: false,
      });
      await waitForBotIntro(handles, bot.id);
      await rpc(handles.app, cookie, "bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const storedBot = await handles.prisma.bot.findUniqueOrThrow({ where: { id: bot.id } });
      await handles.prisma.actionApprovalRule.create({
        data: {
          spaceId: storedBot.spaceId,
          createdByUserId: storedBot.userId,
          effect: "require_approval",
          matchKind: "tool",
          matchValue: "computer_act",
        },
      });
      const runId = await runOfSend(
        handles,
        await rpc<ThreadSent>(handles.app, cookie, "threads/send", {
          botId: bot.id,
          text: "Put unconfirmed clipboard content on the computer clipboard.",
        }),
        { botId: bot.id },
      );
      const card = await vi.waitFor(
        async () => {
          const run = await handles.prisma.run.findUniqueOrThrow({ where: { id: runId } });
          if (run.status === "failed") model.assertComplete();
          const messages = await handles.prisma.message.findMany({ where: { runId, role: "bot" } });
          const shown = messages.find((message) =>
            JSON.stringify(message.blocks).includes('"approvalEffectId"'),
          );
          if (!shown) throw new Error("no card yet");
          return shown;
        },
        { timeout: 15_000, interval: 100 },
      );
      expect(act).not.toHaveBeenCalled();
      await rpc(handles.app, cookie, "threads/answer", {
        botId: bot.id,
        runId,
        messageId: card.id,
        answer: "allow",
      });
      await expect
        .poll(
          async () =>
            (
              await handles.prisma.externalEffect.findFirst({
                where: { spaceId: storedBot.spaceId, kind: "computer_act" },
              })
            )?.status,
          { timeout: 15_000, interval: 100 },
        )
        .toBe("completed");
      await vi.waitFor(() => model.assertComplete(), { timeout: 15_000, interval: 100 });
      expect(act).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(act.mock.calls[0]![1].actions)).toContain(
        "unconfirmed clipboard content",
      );
    } finally {
      try {
        await stop?.();
      } finally {
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }, 45_000);
});

async function rpc<T>(
  app: App,
  cookie: string,
  procedure: string,
  input: unknown = {},
): Promise<T> {
  const response = await app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: fixtureOrigin },
    body: JSON.stringify({ json: input }),
  });
  const body = (await response.json()) as { json?: T; error?: { message?: string } };
  if (response.status >= 400 || body.error)
    throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
  return body.json as T;
}
