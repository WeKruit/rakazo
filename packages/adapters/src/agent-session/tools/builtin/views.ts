import { createHash } from "node:crypto";
import { pollCloseJob } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { CANVAS_HTML_MAX_BYTES, ViewBlockSchema } from "@rakazo/contracts";
import {
  CALL_CLIENT_NONCE_PREFIX,
  callIdFromClientNonce,
  POLL_DEFAULT_MINUTES,
  POLL_MAX_MINUTES,
  POLL_MIN_MINUTES,
  pollResultLines,
  redactSecrets,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { canvasOf, changeCanvas, pollOf, votePoll } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { builtinAgentTools } from "../../../builtin-tools.js";
import { publishMessage } from "../../run-projection.js";
import type { ToolDefinition } from "../contract.js";
import { defineBuiltin, isUniqueViolation, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// What a bot shows in the conversation: views, canvases, polls, and the end of a voice call
// (moved from the executor closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function viewTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("end_call"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, bot, thread, voiceCall } = await services.operation(call);
      const callId = callIdFromClientNonce(voiceCall?.clientNonce ?? null);
      const title = String(args.title ?? "")
        .trim()
        .slice(0, 40);
      const farewell = String(args.farewell ?? "")
        .trim()
        .slice(0, 160);
      // The client may have hung up first and already closed the card: title that
      // marker instead of leaving a second one behind. The marker's deterministic
      // nonce is the idempotency key, so a resumed run cannot double-publish.
      const nonce = callId ? `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker` : undefined;
      const findMarker = async () =>
        nonce
          ? await deps.prisma.message.findUnique({
              where: {
                threadId_clientNonce: {
                  threadId: thread.id,
                  clientNonce: nonce,
                },
              },
              select: { id: true, blocks: true },
            })
          : null;
      let existing = await findMarker();
      let markerId = "";
      let changed = true;
      if (!existing) {
        try {
          const marker = await publishMessage(
            deps,
            run,
            "bot",
            [
              {
                kind: "voice_call",
                ...(callId ? { callId } : {}),
                title,
                farewell,
              },
            ],
            true,
            nonce,
          );
          markerId = marker?.id ?? "";
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          existing = await findMarker();
        }
      }
      if (existing) {
        const before = Array.isArray(existing.blocks) ? (existing.blocks as MessageBlock[]) : [];
        const blocks = before.map((block) =>
          block.kind === "voice_call" && block.callId === callId
            ? { ...block, title, ...(farewell ? { farewell } : {}) }
            : block,
        );
        changed = JSON.stringify(blocks) !== JSON.stringify(before);
        if (changed) {
          await deps.prisma.message.update({
            where: { id: existing.id },
            data: { blocks: blocks as Prisma.InputJsonValue },
          });
          await deps.events.append({
            spaceId: run.spaceId,
            threadId: thread.id,
            botId: bot.id,
            runId: run.id,
            type: "thread.message.updated",
            payload: {
              messageId: existing.id,
              role: "bot",
              blocks,
              callId,
            },
          });
        }
        markerId = existing.id;
      }
      if (changed) {
        await deps.events.append({
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          runId: run.id,
          type: "thread.call.ended",
          payload: {
            botId: bot.id,
            threadId: thread.id,
            runId: run.id,
            callId,
            title,
            farewell,
            messageId: markerId,
          },
        });
      }
      return {
        ok: voiceCall?.ended
          ? "The call is already closed and now carries your title. The user is reading, not listening."
          : "Call ended and your farewell was spoken. The user is now reading, not listening.",
      };
    }),
    defineBuiltin(tool("render_view"), "internal", async (args, call) => {
      const { deps } = services;
      const { run } = await services.operation(call);
      const parsed = ViewBlockSchema.safeParse({ ...args, kind: "view" });
      if (!parsed.success)
        return {
          error: `Invalid view: ${parsed.error.issues[0]?.message ?? "check the fields"}`,
        };
      const view = parsed.data;
      if (view.layout === "metrics" ? !view.metrics.length : !view.rows.length)
        return {
          error: view.layout === "metrics" ? "metrics are required" : "rows are required",
        };
      if (view.layout === "board" && !view.groupBy)
        return { error: "groupBy is required for a board" };
      if (JSON.stringify(view).length > 200_000)
        return {
          error: "This view is too large; show fewer rows or columns.",
        };
      const message = await publishMessage(deps, run, "bot", [view]);
      return message ? { ok: true } : { error: "Views cannot be shown from this kind of run." };
    }),
    defineBuiltin(tool("canvas_write"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { run } = env;
      const html = String(args.html ?? "");
      const title = env.visible(String(args.title ?? "")).trim() || "Canvas";
      if (!html.trim()) return { error: "html is required" };
      if (new TextEncoder().encode(html).length > CANVAS_HTML_MAX_BYTES)
        return {
          error: `A canvas is limited to ${CANVAS_HTML_MAX_BYTES} bytes of HTML.`,
        };
      const existing = args.canvasId ? String(args.canvasId) : undefined;
      if (existing) {
        const changed = await changeCanvas(deps.prisma, {
          threadId: run.threadId,
          canvasId: existing,
          change: { html, title },
        });
        if (!changed.ok) return { error: changed.error };
        await deps.events.notify(changed.threadId, changed.eventSeq).catch((error) => {
          getLogger().error("canvas realtime notification", error);
        });
        return {
          ok: true,
          canvasId: existing,
          revision: changed.block.revision,
        };
      }
      const canvasId = createHash("sha256")
        .update(JSON.stringify([run.id, call.invocationId]))
        .digest("hex")
        .slice(0, 24);
      const message = await publishMessage(deps, run, "bot", [
        { kind: "canvas", canvasId, title, html, revision: 1 },
      ]);
      if (!message)
        return {
          error: "Canvases cannot be posted from this kind of run.",
        };
      return { ok: true, canvasId, revision: 1 };
    }),
    defineBuiltin(tool("canvas_read"), "read", async (args, call) => {
      const { deps } = services;
      const { run } = await services.operation(call);
      const canvasId = String(args.canvasId ?? "");
      const found = await deps.prisma.message.findFirst({
        where: {
          threadId: run.threadId,
          blocks: { array_contains: [{ kind: "canvas", canvasId }] },
        },
        select: { blocks: true },
      });
      const canvas = found ? canvasOf(found.blocks as MessageBlock[], canvasId) : undefined;
      if (!canvas)
        return {
          error: "No canvas with that id in this conversation.",
        };
      return {
        canvasId,
        title: canvas.title,
        revision: canvas.revision,
        state: canvas.state ?? null,
      };
    }),
    defineBuiltin(tool("create_poll"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { run, secrets } = env;
      const options = Array.isArray(args.options)
        ? [...new Set(args.options.map((option) => env.visible(String(option)).trim()))].filter(
            Boolean,
          )
        : [];
      const question = env
        .visible(redactSecrets(String(args.question ?? ""), secrets.values))
        .trim();
      if (!question) return { error: "question is required" };
      if (options.length < 2 || options.length > 6)
        return { error: "Give two to six different options." };
      const minutes = Math.min(
        POLL_MAX_MINUTES,
        Math.max(
          POLL_MIN_MINUTES,
          Math.round(Number(args.closesInMinutes) || POLL_DEFAULT_MINUTES),
        ),
      );
      const pollId = createHash("sha256")
        .update(JSON.stringify([run.id, call.invocationId]))
        .digest("hex")
        .slice(0, 24);
      const closesAt = new Date(Date.now() + minutes * 60_000);
      const message = await publishMessage(deps, run, "bot", [
        {
          kind: "poll",
          pollId,
          question,
          options: options.map((label, index) => ({
            id: String(index + 1),
            label,
          })),
          multiple: args.multiple === true,
          includeTeam: args.includeTeam === true,
          closesAt: closesAt.toISOString(),
          status: "open",
          votes: [],
        },
      ]);
      if (!message)
        return {
          error: "Polls cannot be posted from this kind of run.",
        };
      await deps.jobs.enqueue(pollCloseJob({ messageId: message.id, pollId }, closesAt));
      return {
        ok: true,
        pollId,
        closesAt: closesAt.toISOString(),
        note: "The poll is posted; its result arrives here as a new message when it closes.",
      };
    }),
    defineBuiltin(tool("vote_poll"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, bot } = await services.operation(call);
      const pollId = String(args.pollId ?? "");
      const message = await deps.prisma.message.findFirst({
        where: {
          threadId: run.threadId,
          blocks: { array_contains: [{ kind: "poll", pollId }] },
        },
        select: { blocks: true },
      });
      const poll = message ? pollOf(message.blocks as MessageBlock[], pollId) : undefined;
      if (!poll)
        return {
          error: "No open poll with that id in this conversation.",
        };
      const wanted = (Array.isArray(args.options) ? args.options : []).map((option) =>
        String(option).trim().toLowerCase(),
      );
      const optionIds = poll.options
        .filter(
          (option) =>
            wanted.includes(option.label.trim().toLowerCase()) || wanted.includes(option.id),
        )
        .map((option) => option.id);
      const voted = await votePoll(deps.prisma, {
        threadId: run.threadId,
        pollId,
        vote: {
          voter: "bot",
          voterId: bot.id,
          name: bot.name,
          optionIds,
        },
      });
      if (!voted.ok) return { error: voted.error };
      await deps.events.notify(voted.threadId, voted.eventSeq).catch((error) => {
        getLogger().error("poll vote realtime notification", error);
      });
      if (voted.complete)
        await deps.jobs.enqueue(pollCloseJob({ messageId: voted.messageId, pollId }));
      return { ok: true, result: pollResultLines(voted.block) };
    }),
  ];
}
