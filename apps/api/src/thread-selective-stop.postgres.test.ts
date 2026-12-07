import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { boundDirectApprovalRequest } from "@rakazo/core";
import { createDb, createThreadEvents, createThreadMessage } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import type { BuiltinServices } from "../../../packages/adapters/src/agent-session/tools/builtin/services.js";
import type {
  ToolCall,
  ToolServices,
} from "../../../packages/adapters/src/agent-session/tools/contract.js";
import { coordinationTools } from "../../../packages/adapters/src/agent-session/tools/coordination/index.js";
import { toHarnessTool } from "../../../packages/adapters/src/agent-session/tools/factory.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../../../packages/adapters/src/recruiting/search/people-search-runs.js";
import { createRouter, type RouterDeps } from "./router.js";

it.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)(
  "reads two role tasks and stops only the chosen original handoff after a fresh SDK operation",
  async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const owner = randomUUID();
    const otherOwner = randomUUID();
    try {
      for (const id of [owner, otherOwner]) {
        await prisma.user.create({
          data: { id, name: "Synthetic recruiter", email: `${id}@example.test` },
        });
        await prisma.organization.create({
          data: { id, name: id, slug: id, createdAt: new Date() },
        });
        await prisma.space.create({ data: { id, organizationId: id, name: "Recruiting" } });
        await prisma.bot.create({
          data: { id, spaceId: id, userId: id, name: "Main", color: "ink" },
        });
      }
      async function room(userId: string) {
        const group = await prisma.chatGroup.create({
          data: {
            userId,
            spaceId: userId,
            name: "Role",
            members: { create: { botId: userId } },
            thread: { create: { userId, spaceId: userId } },
          },
          include: { thread: true },
        });
        return group.thread!.id;
      }
      const role = await room(owner);
      const other = await room(owner);
      const foreign = await room(otherOwner);
      const task = async (userId: string, threadId: string, text: string) => {
        const bot = await prisma.bot.create({
          data: { spaceId: userId, userId, name: text, color: "ink" },
        });
        const thread = await prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
        await prisma.chatGroupMember.create({ data: { groupId: thread.groupId!, botId: bot.id } });
        const source = await createThreadMessage(prisma, {
          threadId,
          role: "user",
          blocks: [{ kind: "handoff", fromBotId: userId, toBotId: bot.id, text }],
        });
        return prisma.run.create({
          data: {
            spaceId: userId,
            userId,
            botId: bot.id,
            threadId,
            trigger: "user",
            status: "waiting_input",
            sourceMessageId: source.id,
          },
        });
      };
      const submission = await task(owner, role, "Prepare the client submission");
      const interview = await task(owner, role, "Book the interview");
      const otherRole = await task(owner, other, "Other role");
      const otherAccount = await task(otherOwner, foreign, "Other account");
      const approval = async (run: typeof submission, text: string) => {
        const effect = await prisma.externalEffect.create({
          data: {
            spaceId: owner,
            runId: run.id,
            kind: "mcp",
            idempotencyKey: randomUUID(),
            status: "intended",
            request: { tool: text },
          },
        });
        const card = await createThreadMessage(prisma, {
          threadId: role,
          runId: run.id,
          botId: run.botId,
          role: "bot",
          blocks: [
            {
              kind: "ask",
              text,
              status: "pending",
              approvalEffectId: effect.id,
              actions: [
                { id: "allow", label: "Approve" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        });
        return { effectId: effect.id, messageId: card.id, runId: run.id };
      };
      const send = await approval(submission, "Submit to client");
      const book = await approval(interview, "Book the interview");
      const finished = await prisma.externalEffect.create({
        data: {
          spaceId: owner,
          runId: submission.id,
          kind: "mcp",
          idempotencyKey: randomUUID(),
          status: "succeeded",
          request: { prior: true },
          result: { receipt: "prior-result" },
        },
      });
      const control = await prisma.run.create({
        data: {
          spaceId: owner,
          userId: owner,
          threadId: role,
          botId: owner,
          trigger: "user",
          status: "running",
        },
      });
      const sdk = () => {
        const services = {
          deps: { prisma, events: createThreadEvents(prisma) },
          operation: async (call: ToolCall) => ({
            run: await prisma.run.findUniqueOrThrow({ where: { id: call.operationId } }),
            thread: { id: role },
          }),
        } as unknown as BuiltinServices;
        const definition = coordinationTools(services).find((item) => item.name === "stop_work")!;
        const tool = toHarnessTool(definition, { services: {} as ToolServices });
        return async (args: Record<string, unknown>) => {
          const invocation = {
            operationId: control.id,
            turnId: randomUUID(),
            invocationId: randomUUID(),
            getMemo: async () => undefined,
            setMemo: async () => {},
          };
          const result = await tool.execute(
            randomUUID(),
            tool.prepareArguments?.(args) ?? args,
            () => {},
            {
              spaceId: owner,
              userId: owner,
              threadId: role,
              botId: owner,
              sessionId: role,
              roleId: null,
              hideVendors: true,
            },
            invocation,
            { abortSignal: new AbortController().signal } as Parameters<typeof tool.execute>[5],
          );
          return result.details;
        };
      };
      const status = (id: string) =>
        prisma.run
          .findUniqueOrThrow({ where: { id }, select: { status: true } })
          .then((row) => row.status);
      const api = createRouterClient(
        createRouter({
          prisma,
          events: createThreadEvents(prisma),
          env: { webOrigin: "http://127.0.0.1", screenProxySecret: "synthetic-only" },
        } as unknown as RouterDeps),
        {
          context: {
            actor: {
              userId: owner,
              spaceId: owner,
              email: `${owner}@example.test`,
              isDeploymentOwner: false,
            },
          },
        },
      );
      const { groupId } = await prisma.thread.findUniqueOrThrow({
        where: { id: role },
        select: { groupId: true },
      });
      const target = { groupId: groupId! };
      const listed = await sdk()({ operation: "list" });
      expect(await status(interview.id)).toBe("waiting_input");
      expect(listed).toEqual({ tasks: await api.threads.backgroundTasks(target) });
      expect(listed).toMatchObject({
        tasks: expect.arrayContaining([
          expect.objectContaining({
            id: submission.id,
            kind: "run",
            sourceMessageId: submission.sourceMessageId,
            description: "Prepare the client submission",
          }),
          expect.objectContaining({
            id: interview.id,
            kind: "run",
            sourceMessageId: interview.sourceMessageId,
            description: "Book the interview",
          }),
        ]),
      });
      for (const id of [otherRole.id, otherAccount.id, "unknown"])
        await expect(sdk()({ operation: "stop", kind: "run", id })).rejects.toThrow();
      for (const args of [
        {},
        { operation: "stop" },
        { operation: "stop_all", id: interview.id },
        { operation: "stop_all", taskId: interview.id },
      ])
        await expect(sdk()(args)).rejects.toThrow();
      expect(await status(submission.id)).toBe("waiting_input");
      await sdk()({ operation: "stop", kind: "run", id: submission.id });
      expect(await status(submission.id)).toBe("cancelled");
      expect(await status(interview.id)).toBe("waiting_input");
      await expect(sdk()({ operation: "stop", kind: "run", id: submission.id })).rejects.toThrow();
      expect(await sdk()({ operation: "list" })).toMatchObject({
        tasks: [expect.objectContaining({ id: interview.id })],
      });
      expect(await status(otherRole.id)).toBe("waiting_input");
      expect(await status(otherAccount.id)).toBe("waiting_input");
      const answer = (card: typeof send) =>
        api.threads.answer({
          ...target,
          runId: card.runId,
          messageId: card.messageId,
          answer: "allow",
        });
      await expect(answer(send)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(answer(book)).resolves.toEqual({ ok: true });
      for (const [id, status] of [
        [send.effectId, "cancelled"],
        [book.effectId, "approved"],
      ] as const)
        expect(await prisma.externalEffect.findUniqueOrThrow({ where: { id } })).toMatchObject({
          status,
        });
      const viaWeb = await task(owner, role, "Withdraw a separate application");
      await api.threads.cancelTask({ ...target, kind: "run", id: viaWeb.id });
      expect(await status(viaWeb.id)).toBe("cancelled");
      expect(
        await prisma.externalEffect.findUniqueOrThrow({ where: { id: finished.id } }),
      ).toMatchObject({ status: "succeeded", result: { receipt: "prior-result" } });
      const server = await prisma.mcpServer.create({
        data: {
          spaceId: owner,
          userId: owner,
          name: "Test search",
          slug: randomUUID(),
          endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
          transport: "streamable_http",
        },
      });
      const accepted = `agent_run_${randomUUID()}`;
      const denied = `agent_run_${randomUUID()}`;
      const provider = vi.fn(async (url: string, init: RequestInit) => {
        expect(init.method).toBe("POST");
        const endpoint = new URL(url);
        expect(endpoint.origin).toBe("https://api.exa.ai");
        if (endpoint.pathname === `/agent/runs/${denied}/cancel`)
          return new Response(null, { status: 503 });
        expect(endpoint.pathname).toBe(`/agent/runs/${accepted}/cancel`);
        return Response.json({ id: accepted, status: "cancelled" });
      });
      vi.stubGlobal("fetch", provider);
      vi.stubEnv("EXA_API_KEY", "offline-synthetic");
      for (const providerStatus of [null, "running", "completed"]) {
        const ref = `agent_run_${randomUUID()}`;
        const tracking = await prisma.externalEffect.create({
          data: {
            spaceId: owner,
            runId: control.id,
            kind: "work_estimate",
            idempotencyKey: `work_estimate:${ref}`,
            status: "running",
            request: { kind: "search" },
          },
        });
        if (providerStatus)
          await prisma.externalEffect.create({
            data: {
              spaceId: owner,
              runId: control.id,
              kind: "mcp",
              idempotencyKey: randomUUID(),
              status: "completed",
              request: boundDirectApprovalRequest(
                {
                  connectorId: "mcp",
                  resourceId: server.id,
                  resourceRevision: server.revision,
                  toolName: "agent_run",
                },
                { runId: ref },
                "__rakazoCatalogTool",
              ),
              result: {
                recruitingSearchBinding: { runId: ref },
                content: [
                  { type: "text", text: JSON.stringify({ id: ref, status: providerStatus }) },
                ],
              },
            },
          });
        expect(
          await sdk()({ operation: "stop", kind: "agent_run", id: tracking.id }),
        ).toMatchObject({
          trackingStopped: true,
          provider: {
            cancellationRequested: false,
            currentStatus: providerStatus === "completed" ? "completed" : "unconfirmed",
            lastObservation: providerStatus
              ? { status: providerStatus, receiptCreatedAt: expect.any(String) }
              : null,
          },
          refundConfirmed: false,
        });
      }
      expect(provider).not.toHaveBeenCalled();
      for (const ref of [accepted, denied]) {
        await prisma.externalEffect.create({
          data: {
            spaceId: owner,
            runId: control.id,
            kind: "work_estimate",
            idempotencyKey: `work_estimate:${ref}`,
            status: "running",
            request: { kind: "search" },
          },
        });
      }
      const otherOpen = await task(owner, role, "Continue another delegated task");
      expect(await sdk()({ operation: "stop_all" })).toMatchObject({
        providerCancellation: {
          ended: [{ id: accepted, status: "cancelled" }],
          failed: [{ id: denied, reason: "HTTP 503" }],
        },
      });
      expect(provider).toHaveBeenCalledTimes(2);
      expect(await status(otherOpen.id)).toBe("cancelled");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      const ids = [owner, otherOwner];
      try {
        await prisma.chatGroup.deleteMany({ where: { spaceId: { in: ids } } });
        await prisma.thread.deleteMany({ where: { spaceId: { in: ids } } });
        await prisma.bot.deleteMany({ where: { spaceId: { in: ids } } });
        await prisma.space.deleteMany({ where: { id: { in: ids } } });
        await prisma.organization.deleteMany({ where: { id: { in: ids } } });
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
      } finally {
        await prisma.$disconnect();
        await pool.end();
      }
    }
  },
);
