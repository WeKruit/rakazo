// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { pollCloseJob } from "@rakazo/adapter-kit";
import { stopBackgroundTask, stopRuns } from "@rakazo/adapters";
import { draftFeedbackId } from "@rakazo/agent";
import type { Auth } from "@rakazo/auth";
import type { ProductEvent } from "@rakazo/contracts";
import { CALL_CLIENT_NONCE_PREFIX, promptTextForAttachments, resolveGroupTargetBotIds } from "@rakazo/core";
import { createThreadMessageInTransaction, IsolationError } from "@rakazo/db";
import { authorizeRecruitingCandidateSelection, authorizeRecruitingCrmRoleReference, authorizeRecruitingFeedbackMessage, lockCandidateDecisionMail } from "@rakazo/domain/roles";
import { appendEventInTransaction, changeCanvas, isCandidateDecision, lockOwnedGroup, queueUserMessageFlag, submitConversationInput, touchGroupUpdatedAt, votePoll } from "@rakazo/domain/conversations";
import { CandidateMailReviewPending } from "@rakazo/domain/mail";
import { seesOperatorSpend } from "@rakazo/domain/billing";
import { getLogger } from "@rakazo/logging";
import { buildUserMessageBlocks, resolveGroupSendAttachments, resolveSendAttachments } from "../../artifacts.js";
import { answerClosedAsks } from "../../closed-ask-answers.js";
import { prepareConversation } from "../../conversation-prepare.js";
import { authorizeResumeReview } from "../../recruiting.js";
import { assertTeachingSendAllowed } from "../../taught-skills.js";
import { isBackgroundRun, isPeerRun, loadMessagePage, projectRecruitingApprovalEvent, projectRecruitingApprovalFiles, shouldForwardBackgroundThreadEvent, shouldForwardPeerThreadEvent } from "../../thread-message-pages.js";
import { withReplySources } from "../../thread-reply-sources.js";
import { canReadReplyPrediction, listThreadBackgroundTasks, reactToThreadMessage, resolveThreadTarget, setThreadUnreadState, stopThreadRuns, threadHead, threadSnapshot, updateQueuedThreadMessage } from "../../thread-target.js";

export function conversations_threadsRoutes(host: any) {
  const { deps, authed, ownProfile, attachMissingCrmRole, sendAsActor, THREAD_MESSAGE_PAGE_SIZE, HANG_UP_PROMPT, callMarkerClientNonce, isUniqueViolation , HEARTBEAT_MS, SESSION_RECHECK_MS } = host;
  return {
    threads: {
      head: authed.threads.head.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        return threadHead(deps.prisma, target);
      }),
      get: authed.threads.get.handler(async ({ context, input }) => {
        // Chat shell only: routines, skills, workspace and binding load via their own RPCs.
        const startedAt = performance.now();
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        if (target.kind === "group") await attachMissingCrmRole(context, target);
        const resolvedAt = performance.now();
        const snapshot = await threadSnapshot(deps, target);
        const snapshotAt = performance.now();
        const messages = await projectRecruitingApprovalFiles(
          deps.prisma,
          context.actor,
          target.threadId,
          snapshot.messages,
        );
        const finishedAt = performance.now();
        getLogger().info("thread.get.timing", {
          threadId: target.threadId,
          kind: target.kind,
          messageCount: messages.length,
          hasOlder: snapshot.hasOlder,
          resolveMs: Math.round(resolvedAt - startedAt),
          snapshotMs: Math.round(snapshotAt - resolvedAt),
          projectMs: Math.round(finishedAt - snapshotAt),
          totalMs: Math.round(finishedAt - startedAt),
        });
        return { ...snapshot, messages };
      }),
      setEffort: authed.threads.setEffort.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        await deps.prisma.thread.update({
          where: { id: target.threadId },
          data: { effortMode: input.mode === "fast" ? null : input.mode },
        });
        return { ok: true as const };
      }),
      messages: authed.threads.messages.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        const page = await loadMessagePage(
          deps.prisma,
          target.threadId,
          input.before,
          THREAD_MESSAGE_PAGE_SIZE,
          input.around,
          input.includePeerRuns,
          input.includePeerReceipts,
          input.mailReplyFor,
        );
        const messages = await projectRecruitingApprovalFiles(
          deps.prisma,
          context.actor,
          target.threadId,
          page.messages,
        );
        return {
          ...page,
          messages: input.includeReplySources
            ? await withReplySources(deps.prisma, context.actor, target.threadId, messages)
            : messages,
        };
      }),
      subscribe: authed.threads.subscribe.handler(async function* ({ context, input }) {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const peerRunCache = new Map<string, Promise<boolean>>();
        const backgroundRunCache = new Map<string, Promise<boolean>>();
        const follow = deps.events.follow(target.threadId, input.cursor, context.signal);
        // A half-open stream looks identical to an idle one, so punctuate silence:
        // the client treats any frame as liveness and reconnects once they stop.
        let pending: Promise<IteratorResult<ProductEvent>> | undefined;
        // Auth ran once when the stream opened. Re-check before delivering more, so a signed-out
        // or revoked session stops within SESSION_RECHECK_MS, or at the next heartbeat when idle.
        let authorizedAt = Date.now();
        const assertStillAuthorized = async () => {
          if (!context.stillAuthorized || Date.now() - authorizedAt < SESSION_RECHECK_MS) return;
          if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
          authorizedAt = Date.now();
        };
        try {
          while (!context.signal?.aborted) {
            pending ??= follow.next();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([
              pending,
              new Promise<"silent">((resolve) => {
                timer = setTimeout(() => resolve("silent"), HEARTBEAT_MS);
              }),
            ]).finally(() => clearTimeout(timer));
            if (next === "silent") {
              await assertStillAuthorized();
              // Keep `pending` so the in-flight read stays the next event in order.
              yield {
                id: "heartbeat",
                spaceId: context.actor.spaceId,
                threadId: target.threadId,
                // A bot thread's id is not the bot. Groups have no single bot, so the thread id stands in.
                botId: target.kind === "bot" ? target.botId : target.threadId,
                seq: 0,
                type: "heartbeat",
                createdAt: new Date().toISOString(),
                payload: {},
              };
              continue;
            }
            pending = undefined;
            if (next.done) return;
            const event = next.value;
            // Filtered peer events also restart the heartbeat, so check before skipping them.
            await assertStillAuthorized();
            if (await isPeerRun(deps.prisma, event.runId, peerRunCache)) {
              if (!shouldForwardPeerThreadEvent(event)) continue;
            } else if (await isBackgroundRun(deps.prisma, event.runId, backgroundRunCache)) {
              if (!shouldForwardBackgroundThreadEvent(event)) continue;
            }
            if (
              event.type === "thread.suggestion" &&
              event.payload.card !== true &&
              !(await canReadReplyPrediction(
                deps.prisma,
                context.actor,
                Date.parse(event.createdAt),
              ))
            )
              continue;
            // Tool receipts and read artifacts belong to the audit, never the conversation.
            if (
              event.type === "effect.recorded" ||
              event.type === "effect.reconciled" ||
              event.type === "recruiting.read"
            )
              continue;
            yield await projectRecruitingApprovalEvent(
              deps.prisma,
              context.actor,
              target.threadId,
              event,
            );
          }
        } finally {
          // Not awaited: closing can queue behind a read that the abort has not landed on yet.
          void follow.return(undefined).catch(() => {});
        }
      }),
      send: authed.threads.send.handler(async ({ context, input }) =>
        sendAsActor(context.actor, input),
      ),
      updateQueued: authed.threads.updateQueued.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await updateQueuedThreadMessage(deps, context.actor, target, input);
        return { ok: true as const };
      }),
      prepare: authed.threads.prepare.handler(async ({ context, input }) => {
        await prepareConversation(deps, context.actor, input);
        return { ok: true as const };
      }),
      reportDraftFeedback: authed.threads.reportDraftFeedback.handler(({ context, input }) => {
        // Count distinct suggestions across tabs and reloads without logging identity or text.
        const suggestionId = draftFeedbackId(context.actor, input.messageId);
        getLogger().info("client.draft.suggestion", {
          suggestionId,
          source: input.source,
          field: input.field,
          action: input.action,
          ...(input.action === "accepted" ? { method: input.method } : {}),
        });
        return { ok: true as const };
      }),
      reportTiming: authed.threads.reportTiming.handler(({ context, input }) => {
        getLogger().info("client.turn.timing", { spaceId: context.actor.spaceId, ...input });
        return { ok: true as const };
      }),
      react: authed.threads.react.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const result = await reactToThreadMessage(deps, context.actor, target, input);
        if (result.eventSeq != null) {
          await deps.events.notify(target.threadId, result.eventSeq).catch((error) => {
            getLogger().error("thread reaction realtime notification", error);
          });
        }
        return { ok: true as const };
      }),
      saveCanvasState: authed.threads.saveCanvasState.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const changed = await changeCanvas(deps.prisma, {
          threadId: target.threadId,
          canvasId: input.canvasId,
          change: { state: input.state },
        });
        if (!changed.ok) throw new ORPCError("CONFLICT", { message: changed.error });
        await deps.events.notify(changed.threadId, changed.eventSeq).catch((error) => {
          getLogger().error("canvas state realtime notification", error);
        });
        return { ok: true as const };
      }),
      votePoll: authed.threads.votePoll.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const user = await ownProfile.read(context.actor);
        const voted = await votePoll(deps.prisma, {
          threadId: target.threadId,
          pollId: input.pollId,
          vote: {
            voter: "user",
            voterId: context.actor.userId,
            name: user?.name?.trim() || "You",
            optionIds: input.optionIds,
          },
        });
        if (!voted.ok) throw new ORPCError("CONFLICT", { message: voted.error });
        await deps.events.notify(voted.threadId, voted.eventSeq).catch((error) => {
          getLogger().error("poll vote realtime notification", error);
        });
        if (voted.complete)
          await deps.jobs.enqueue(
            pollCloseJob({ messageId: voted.messageId, pollId: input.pollId }),
          );
        return { ok: true as const };
      }),
      stop: authed.threads.stop.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await stopThreadRuns(
          deps,
          context.actor,
          target,
          input.runId,
          input.scope,
          true,
          input.uiLocale,
        );
        return { ok: true as const };
      }),
      backgroundTasks: authed.threads.backgroundTasks.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        return listThreadBackgroundTasks(deps.prisma, target);
      }),
      cancelTask: authed.threads.cancelTask.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await stopBackgroundTask(
          deps,
          { ...context.actor, threadId: target.threadId },
          { id: input.id, kind: input.kind },
        );
        return { ok: true as const };
      }),
      clear: authed.threads.clear.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const contextBotId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
        if (!contextBotId) throw new IsolationError();
        // Clearing deletes the conversation's sessions, so their runs' stops land first.
        await stopRuns(
          deps,
          {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            threadId: target.threadId,
            ...(target.kind === "bot" ? { botId: target.botId } : {}),
          },
          context.actor,
          { untilEnded: true },
        );
        await deps.events.clearThread({
          spaceId: context.actor.spaceId,
          threadId: target.threadId,
          botId: contextBotId,
          ...(target.kind === "group" ? { groupId: target.groupId } : {}),
        });
        return { ok: true as const };
      }),
      followUp: authed.threads.followUp.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind === "bot") {
          if (input.crmRoleReference) throw new IsolationError();
          const review = input.recruitingContext?.materialReview;
          if (review)
            await deps.prisma.$transaction((tx) =>
              authorizeResumeReview(tx, context.actor, target.threadId, review),
            );
          if (input.mentions?.length) {
            throw new ORPCError("BAD_REQUEST", { message: "Recipients require a group chat." });
          }
          await assertTeachingSendAllowed(deps.prisma, context.actor.spaceId, target.botId);
          const { blocks: attachmentBlocks, artifacts } = await resolveSendAttachments(
            deps,
            context.actor,
            target.botId,
            input.artifactIds,
          );
          const blocks = buildUserMessageBlocks(
            input.text,
            attachmentBlocks,
            undefined,
            input.recruitingContext,
          ).map((block) =>
            block.kind === "text" && input.recruitingFeedback
              ? { ...block, recruitingFeedback: input.recruitingFeedback }
              : block,
          );
          await deps.events.sendUserMessage({
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            userId: context.actor.userId,
            blocks,
            prompt: promptTextForAttachments(
              input.text,
              artifacts,
              undefined,
              undefined,
              input.recruitingContext,
            ),
            trigger: "follow_up",
            clientNonce: input.clientNonce,
          });
          return { ok: true as const };
        }
        const committed = await deps.prisma.$transaction(async (tx) => {
          if (isCandidateDecision(input.recruitingFeedback)) await lockCandidateDecisionMail(tx, context.actor);
          await lockOwnedGroup(tx, context.actor, target.groupId);
          if (input.recruitingContext?.materialReview)
            await authorizeResumeReview(
              tx,
              context.actor,
              target.threadId,
              input.recruitingContext.materialReview,
            );
          if (input.crmRoleReference)
            await authorizeRecruitingCrmRoleReference(
              tx,
              context.actor,
              target.threadId,
              input.crmRoleReference,
            );
          if (input.clientNonce) {
            const existing = await tx.message.findUnique({
              where: {
                threadId_clientNonce: { threadId: target.threadId, clientNonce: input.clientNonce },
              },
            });
            if (existing) return null;
          }
          const group = await tx.chatGroup.findFirst({
            where: {
              id: target.groupId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: null,
              thread: { id: target.threadId },
            },
            include: {
              members: {
                where: {
                  bot: {
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    archivedAt: null,
                  },
                },
                include: { bot: { select: { id: true, name: true } } },
                orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
              },
            },
          });
          if (!group?.members.length) throw new IsolationError();
          const members = group.members.map((member) => member.bot);
          if (input.mentions?.some((botId) => !members.some((member) => member.id === botId))) {
            throw new IsolationError();
          }
          const botIds = resolveGroupTargetBotIds({
            members,
            explicitMentions: input.mentions,
          });
          const { blocks: attachmentBlocks, artifacts } = await resolveGroupSendAttachments(
            { prisma: tx },
            context.actor,
            target.groupId,
            members.map((member) => member.id),
            input.artifactIds,
          );
          const blocks = buildUserMessageBlocks(input.text, attachmentBlocks).map((block) =>
            block.kind === "text"
              ? {
                  ...block,
                  ...(input.recruitingFeedback
                    ? { recruitingFeedback: input.recruitingFeedback }
                    : {}),
                  ...(input.crmRoleReference ? { crmRoleReference: input.crmRoleReference } : {}),
                  ...(input.recruitingContext
                    ? { recruitingContext: input.recruitingContext }
                    : {}),
                }
              : block,
          );
          const message = await createThreadMessageInTransaction(tx, {
            threadId: target.threadId,
            role: "user",
            blocks,
            clientNonce: input.clientNonce,
          });
          if (input.recruitingContext?.selection)
            await authorizeRecruitingCandidateSelection(tx, context.actor, target.threadId, input.recruitingContext.selection);
          if (input.recruitingFeedback)
            await authorizeRecruitingFeedbackMessage(
              tx,
              context.actor,
              target.threadId,
              input.recruitingFeedback,
              message.id,
            );
          // Each addressed agent's session takes the message: answered now when idle, steered
          // into its live run otherwise.
          const prompt = promptTextForAttachments(
            input.text,
            artifacts,
            undefined,
            input.crmRoleReference,
            input.recruitingContext,
          );
          const sessionIds: string[] = [];
          for (const botId of botIds) {
            const submitted = await submitConversationInput(
              tx,
              {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                threadId: target.threadId,
                botId,
              },
              {
                kind: "message",
                trigger: input.recruitingFeedback ? "user" : "follow_up",
                messageId: message.id,
                payload: { text: prompt },
              },
            );
            sessionIds.push(submitted.sessionId);
          }
          const event = await appendEventInTransaction(tx, {
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: botIds[0]!,
            type: "thread.message.created",
            payload: {
              messageId: message.id,
              role: "user",
              blocks,
              queued: true,
              clientNonce: input.clientNonce,
            },
          });
          await touchGroupUpdatedAt(tx, target.groupId);
          return { sessionIds, eventSeq: event.seq, messageId: message.id };
        });
        if (committed) {
          await deps.events.notify(target.threadId, committed.eventSeq).catch((error) => {
            getLogger().error("group follow-up realtime notification", error);
          });
          await deps.events.wakeSessions(committed.sessionIds);
          await queueUserMessageFlag(deps.jobs, committed.messageId);
        }
        return { ok: true as const };
      }),
      endCall: authed.threads.endCall.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind !== "bot") throw new IsolationError();
        await assertTeachingSendAllowed(deps.prisma, context.actor.spaceId, target.botId);
        const { botId, threadId } = target;
        const blocks = [
          { kind: "voice_call" as const, callId: input.callId, title: "", farewell: "" },
        ];
        const committed = await deps.prisma
          .$transaction(async (tx) => {
            // A late provider hang-up is harmless when the call never produced a
            // user utterance; do not create a phantom marker or follow-up run.
            const userUtterance = await tx.message.findFirst({
              where: {
                threadId,
                role: "user",
                clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${input.callId}:` },
              },
              select: { id: true },
            });
            if (!userUtterance) return null;
            // The marker's deterministic nonce is the idempotency key: the unique
            // (threadId, clientNonce) index rejects a second hang-up, concurrent or not.
            const message = await createThreadMessageInTransaction(tx, {
              threadId,
              role: "bot",
              botId,
              blocks,
              clientNonce: callMarkerClientNonce(input.callId),
            });
            await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.message.created",
              payload: { messageId: message.id, role: "bot", blocks, callId: input.callId },
            });
            const submitted = await submitConversationInput(
              tx,
              { spaceId: context.actor.spaceId, userId: context.actor.userId, threadId, botId },
              {
                kind: "message",
                trigger: "call_end",
                payload: { text: HANG_UP_PROMPT, internal: true },
              },
            );
            const ended = await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.call.ended",
              payload: {
                botId,
                threadId,
                callId: input.callId,
                title: "",
                farewell: "",
                messageId: message.id,
              },
            });
            return { sessionId: submitted.sessionId, eventSeq: ended.seq };
          })
          .catch((error) => {
            if (!isUniqueViolation(error)) throw error;
            return null;
          });
        if (!committed) return { ok: true as const };
        await deps.events.notify(threadId, committed.eventSeq).catch((error) => {
          getLogger().error("call end realtime notification", error);
        });
        await deps.events.wakeSessions([committed.sessionId]);
        return { ok: true as const };
      }),
      answer: authed.threads.answer.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        // A question stack's picks go together, as one message (answerClosedAsks).
        const together = input.together ?? [];
        if (input.selection && (together.length || typeof input.answer !== "string"))
          throw new ORPCError("BAD_REQUEST");
        const answered =
          together.length === 0 &&
          (await deps.events
            .answerRunInput({
              spaceId: context.actor.spaceId,
              threadId: target.threadId,
              runId: input.runId,
              messageId: input.messageId,
              answeredByUserId: context.actor.userId,
              selection: input.selection,
              answer: input.answer,
              clientNonce: input.clientNonce,
              username: input.username,
            })
            .catch((error: unknown) => {
              if (error instanceof CandidateMailReviewPending)
                throw new ORPCError("CONFLICT", { message: error.message });
              throw error;
            }));
        if (!answered) {
          const groupId = target.kind === "group" ? target.groupId : null;
          const seqs = await answerClosedAsks(
            deps.prisma,
            { spaceId: context.actor.spaceId, threadId: target.threadId },
            [...together, { runId: input.runId, messageId: input.messageId, answer: input.answer }],
            ({ botId, ...message }) =>
              sendAsActor(context.actor, {
                ...(groupId
                  ? { groupId, mentions: [{ kind: "bot" as const, id: botId }] }
                  : { botId }),
                ...message,
                ...(input.selection ? { recruitingContext: { selection: input.selection } } : {}),
              }),
          );
          if (!seqs)
            throw new ORPCError("CONFLICT", {
              message: "This prompt is no longer awaiting an answer",
            });
          for (const seq of seqs) {
            await deps.events.notify(target.threadId, seq).catch((error) => {
              getLogger().error("closed ask realtime notification", error);
            });
          }
        }
        return { ok: true as const };
      }),
      markRead: authed.threads.markRead.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await setThreadUnreadState(deps.prisma, context.actor, target, false);
        return { ok: true as const };
      }),
      markUnread: authed.threads.markUnread.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await setThreadUnreadState(deps.prisma, context.actor, target, true);
        return { ok: true as const };
      }),
    },
  };
}
