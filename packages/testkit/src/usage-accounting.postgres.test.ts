import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioEmulator } from "@rakazo/adapters";
import type { InternalUsageCosts, UsageCosts } from "@rakazo/contracts";
import { recordUsage } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { runAutoReviewJudge } from "../../adapters/src/auto-review.js";
import { waitForBotIntro } from "./bot-intro.js";
import { makeDeploymentOwner } from "./deployment-owner.js";
import { sessionCookieHeader } from "./index.js";
import { startModelEmulator } from "./model-emulator.js";
import type { ThreadSent } from "./sent-run.js";
import { runOfSend } from "./sent-run.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const usage = {
  prompt_tokens: 100,
  completion_tokens: 30,
  total_tokens: 130,
  prompt_tokens_details: { cached_tokens: 40 },
  completion_tokens_details: { reasoning_tokens: 10 },
  cost: 0.00012,
};

describe.skipIf(!enabled)("persisted Pi usage accounting", () => {
  it("accounts answer, failed and background calls once and retains spend after clear/delete", async () => {
    let openedCancellation = () => {};
    const cancellationStarted = new Promise<void>((resolve) => {
      openedCancellation = resolve;
    });
    let openedDeletion = () => {};
    const deletionStarted = new Promise<void>((resolve) => {
      openedDeletion = resolve;
    });
    const model = await startModelEmulator({
      introReply: "Ready to inspect fixtures.",
      steps: [
        { expect: () => {}, response: { type: "text", text: "Done." }, usage },
        { expect: () => {}, response: { type: "disconnect", text: "Partial result." }, usage },
        // A dropped stream is retried on the same model (session-config SESSION_RETRY).
        { expect: () => {}, response: { type: "text", text: "Recovered." }, usage },
        {
          expect: () => {},
          response: { type: "hold", text: "Still working.", onOpen: openedCancellation },
          usage,
        },
        {
          expect: (request) => {
            expect(request.tools ?? []).toHaveLength(0);
          },
          response: {
            type: "text",
            text: '{"decision":"pass","reason":"Synthetic task matches."}',
          },
          usage,
        },
        {
          expect: () => {},
          response: { type: "hold", text: "Deleting while pending.", onOpen: openedDeletion },
          usage,
        },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-usage-fixture-"));
    let stop: (() => Promise<void>) | undefined;
    try {
      const { createApp } = await import("../../../apps/api/src/app.ts");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        authUrl: origin,
        webOrigin: origin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        contextStrategy: "current",
        wakeupDriver: "memory",
        signupsEnabled: "true",
        composio: new ComposioEmulator(),
        encryptionKey: "usage-fixture-encryption-key",
      });
      stop = handles.stop;
      const email = `usage-${randomUUID()}@rakazo.test`;
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          email,
          password: "password12",
          name: "Usage fixture",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      // This account builds its own bot, which only the deployment owner may do.
      await makeDeploymentOwner(handles, email);
      const rpc = async <T>(procedure: string, input: unknown = {}): Promise<T> => {
        const response = await handles.app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin },
          body: JSON.stringify({ json: input }),
        });
        const body = (await response.json()) as { json: T; error?: { message: string } };
        if (response.status >= 400 || body.error)
          throw new Error(`${procedure}: ${response.status} ${JSON.stringify(body)}`);
        return body.json;
      };
      await rpc("models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        contextWindow: 160_000,
        maxTokens: 4096,
        cacheCapabilities: {
          scope: "connection",
          retentionMode: "short",
          retentionMs: 300000,
          minimumTokens: 1024,
        },
      });
      const bot = await rpc<{ id: string }>("bots/create", {
        name: "Usage fixture",
        title: "",
        description: "",
        instructions: "Complete the synthetic task.",
        notifyOnFinish: false,
      });
      await waitForBotIntro(handles, bot.id);
      await rpc("bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const connectedThread = await handles.prisma.thread.findFirstOrThrow({
        where: { botId: bot.id },
      });
      expect(
        await handles.executor.resolveModel({
          userId: connectedThread.userId,
          spaceId: connectedThread.spaceId,
          botId: bot.id,
        }),
      ).toMatchObject({
        cacheCapabilities: {
          scope: "connection",
          retentionMode: "short",
          retentionMs: 300000,
          minimumTokens: 1024,
        },
      });
      const first = {
        runId: await runOfSend(
          handles,
          await rpc<ThreadSent>("threads/send", {
            botId: bot.id,
            text: "Inspect the fixture.",
          }),
          { botId: bot.id },
        ),
      };
      await expect
        .poll(
          async () => (await handles.prisma.run.findUnique({ where: { id: first.runId } }))?.status,
          { timeout: 15000, interval: 100 },
        )
        .toBe("completed");
      const failed = {
        runId: await runOfSend(
          handles,
          await rpc<ThreadSent>("threads/send", {
            botId: bot.id,
            text: "Inspect the failure fixture.",
          }),
          { botId: bot.id },
        ),
      };
      await expect
        .poll(
          async () =>
            (await handles.prisma.run.findUnique({ where: { id: failed.runId } }))?.status,
          { timeout: 15000, interval: 100 },
        )
        .toBe("completed");
      const cancelled = {
        runId: await runOfSend(
          handles,
          await rpc<ThreadSent>("threads/send", {
            botId: bot.id,
            text: "Inspect the cancellation fixture.",
          }),
          { botId: bot.id },
        ),
      };
      await cancellationStarted;
      // Stop reaches the session that owns the run, which aborts the call in flight.
      await rpc("threads/stop", { botId: bot.id });
      await expect
        .poll(
          async () => handles.prisma.usageRecord.count({ where: { parentRunId: cancelled.runId } }),
          { timeout: 15000, interval: 100 },
        )
        .toBe(1);
      expect(
        (await handles.prisma.run.findUnique({ where: { id: cancelled.runId } }))?.status,
      ).toBe("cancelled");
      const thread = await handles.prisma.thread.findFirstOrThrow({ where: { botId: bot.id } });
      const review = await runAutoReviewJudge({
        runtime: handles.runtime,
        checker: { provider: model.model.provider, model: model.model.id },
        baseUrl: model.baseUrl,
        contextWindow: 32768,
        maxTokens: 4096,
        prompt: "Review the synthetic fixture.",
        runId: first.runId,
        spaceId: thread.spaceId,
        userId: thread.userId,
        botId: bot.id,
        threadId: thread.id,
        onUsage: (event) =>
          recordUsage(handles.prisma, event, {
            spaceId: thread.spaceId,
            userId: thread.userId,
            botId: bot.id,
            runId: first.runId,
            parentRunId: first.runId,
            operationKind: "setup",
            operationId: `auto-review:${first.runId}`,
          }),
      });
      expect(review.decision).toBe("pass");
      const rows = await handles.prisma.usageRecord.findMany({
        where: { botId: bot.id },
        orderBy: { createdAt: "asc" },
      });
      // The intro's answer (its fixture reply reports no usage), the first run's, the retried
      // run's dropped attempt and its retry, the cancelled call and the review.
      expect(rows).toHaveLength(6);
      expect(new Set(rows.map((row) => row.callId)).size).toBe(6);
      const delivered = rows.find((row) => row.runId === first.runId)!;
      const replayEvent = {
        type: "usage" as const,
        provider: delivered.provider,
        model: delivered.model,
        callId: delivered.callId!,
        inputTokens: delivered.inputTokens,
        outputTokens: delivered.outputTokens,
      };
      await Promise.all(
        [1, 2].map(() =>
          recordUsage(handles.prisma, replayEvent, {
            spaceId: delivered.spaceId,
            userId: delivered.userId,
            botId: bot.id,
            runId: first.runId,
            parentRunId: first.runId,
          }),
        ),
      );
      expect(await handles.prisma.usageRecord.count({ where: { botId: bot.id } })).toBe(6);
      const customerUsage = await rpc<UsageCosts>("usage/costs");
      // Pi's ledger prices each call; a model the price table leaves at zero takes its highest
      // rates (harness-models.ts), so the fixture's reported cost is not the spend.
      expect(customerUsage.total).toEqual({ credits: 28.2, pending: false });
      expect(customerUsage.canViewInternalCosts).toBe(false);
      for (const procedure of ["usage/list", "usage/summary", "usage/internalCosts"]) {
        const denied = await handles.app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin },
          body: JSON.stringify({ json: {} }),
        });
        expect(denied.status).toBe(403);
      }
      // Staff access follows the stored, verified mailbox, never deployment ownership.
      await handles.prisma.user.update({
        where: { id: delivered.userId },
        data: { email: `staff-${randomUUID()}@wekruit.com`, emailVerified: false },
      });
      expect((await rpc<UsageCosts>("usage/costs")).canViewInternalCosts).toBe(false);
      await expect(rpc("usage/internalCosts")).rejects.toThrow("403");
      await handles.prisma.user.update({
        where: { id: delivered.userId },
        data: { emailVerified: true },
      });
      expect((await rpc<UsageCosts>("usage/costs")).canViewInternalCosts).toBe(true);
      const otherUserId = `other-usage-${randomUUID()}`;
      await handles.prisma.user.create({
        data: { id: otherUserId, email: `${otherUserId}@example.test`, name: "Other fixture" },
      });
      await recordUsage(
        handles.prisma,
        {
          type: "usage",
          provider: "other-vendor",
          model: "other-model",
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 120,
          costUsd: 0.007,
          costSource: "provider-reported",
        },
        { spaceId: delivered.spaceId, userId: otherUserId },
      );
      const report = await rpc<InternalUsageCosts>("usage/internalCosts");
      expect(report.accounts.find((account) => account.userId === otherUserId)).toMatchObject({
        credits: 1.4,
        costUsd: 0.007,
        vendors: [
          {
            vendor: "other-vendor",
            models: [
              {
                model: "other-model",
                tokens: 120,
                inputTokens: 100,
                outputTokens: 20,
                costUsd: 0.007,
                credits: 1.4,
              },
            ],
          },
        ],
      });
      expect((await rpc<UsageCosts>("usage/costs")).total).toEqual({
        credits: 28.2,
        pending: false,
      });
      const summary = await rpc<{ totalTokens: number; modelCalls: number; runs: number }>(
        "usage/summary",
      );
      // The fixture reports no cache writes, so no row has a measured total (pi-usage.ts), and
      // the intro's run counts as a run.
      expect(summary).toMatchObject({ totalTokens: null, modelCalls: 6, runs: 4 });
      const priced = rows.filter((row) => row.inputTokens !== null);
      expect(priced).toHaveLength(5);
      for (const row of priced) {
        expect(row).toMatchObject({
          inputTokens: 60,
          outputTokens: 30,
          cacheReadTokens: 40,
          reasoningTokens: 10,
          costSource: "pi-ledger",
        });
        expect(row.costUsd).toBeCloseTo(0.0282, 6);
      }
      expect(rows.filter((row) => row.operationKind === "answer")).toHaveLength(5);
      await rpc("threads/clear", { botId: bot.id });
      expect(await handles.prisma.usageRecord.count({ where: { botId: bot.id } })).toBe(6);
      const deletedWhilePending = {
        runId: await runOfSend(
          handles,
          await rpc<ThreadSent>("threads/send", {
            botId: bot.id,
            text: "Inspect the deletion fixture.",
          }),
          { botId: bot.id },
        ),
      };
      await deletionStarted;
      // Deleting the bot ends its session's run, whose call in flight is still accounted.
      await rpc("bots/remove", { botId: bot.id, deleteMemories: false });
      await expect
        .poll(
          async () =>
            handles.prisma.usageRecord.count({ where: { parentRunId: deletedWhilePending.runId } }),
          { timeout: 15000, interval: 100 },
        )
        .toBe(1);
      model.assertComplete();
      const retained = await handles.prisma.usageRecord.findMany({ where: { botId: bot.id } });
      expect(retained).toHaveLength(7);
      expect(retained.find((row) => row.parentRunId === deletedWhilePending.runId)).toMatchObject({
        inputTokens: 60,
        cacheReadTokens: 40,
        outputTokens: 30,
        costSource: "pi-ledger",
        runId: null,
      });
      expect(retained.filter((row) => row.parentRunId === first.runId)).toHaveLength(2);
      expect(retained.every((row) => row.runId === null)).toBe(true);
    } finally {
      await stop?.();
      await model.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 45000);
});
