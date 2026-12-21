import type { ConnectorRoute, JobPublisher } from "@rakazo/adapter-kit";
import { approvalVerificationJob } from "@rakazo/adapter-kit";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { Prisma, type PrismaClient } from "@rakazo/db"
import { type ThreadEvents } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { persistMessageInTransaction } from "@rakazo/agent/runtime/run-projection";
import type { ToolScope } from "@rakazo/agent/tools/contract";
import { recruiterScreenLanguage } from "./recruiter-language.js";

const KIND = "approved_send_verification";
const WINDOW = 30 * 60_000;
const FIRST_DELAY = 4_000;
type Scope = Pick<ToolScope, "spaceId" | "threadId" | "userId" | "botId" | "sessionId" | "roleId">;
type Deps = {
  prisma: PrismaClient;
  jobs?: Pick<JobPublisher, "enqueue">;
  events?: Pick<ThreadEvents, "notify">;
};
export type ApprovalDispatchBinding = {
  deadline: number;
  effectId: string;
  roleId: string | null;
  route: ConnectorRoute;
};
type Request = Omit<ApprovalDispatchBinding, "deadline"> & {
  sessionId: string;
  chinese: boolean;
  /** The time the recruiter approved for this send; nothing goes out before it. */
  sendAt?: string;
};
const key = (id: string) => KIND + ":" + id;

function enqueue(deps: Deps, sessionId: string, effectId: string, at: Date) {
  return deps.jobs?.enqueue(approvalVerificationJob(sessionId, effectId, at)).catch((error) => {
    getLogger().error("approved send verification enqueue", error, {
      effectId,
    });
  });
}

const pending = (chinese: boolean) =>
  chinese
    ? "已批准。正在核对原审批的收件人和邮件内容，目前还没有发送回执。"
    : "Approved. I’m verifying the original recipients and email. There is no send receipt yet.";

const scheduled = (chinese: boolean, at: Date) => {
  const time = at.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return chinese
    ? `已批准，将于 ${time} 发送，在此之前不会发出。`
    : `Approved. It goes out at ${time}; nothing is sent before then.`;
};

/**
 * A failed pre-dispatch read, or a send approved for a later time (`sendAt`), leaves the original
 * approval intact. The work and its notice commit together.
 */
export async function deferApprovalVerification(
  deps: Deps,
  scope: Scope,
  effectId: string,
  route: ConnectorRoute,
  operationId: string,
  sendAt?: Date,
) {
  const { threadId, userId, botId, spaceId, sessionId, roleId } = scope;
  const chinese = (await recruiterScreenLanguage(deps.prisma, scope)) === "zh";
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id=${threadId} FOR NO KEY UPDATE`;
    const effect = await tx.externalEffect.findFirstOrThrow({
      where: {
        id: effectId,
        spaceId,
        status: "approved",
        run: { threadId, userId, botId },
      },
      select: {
        updatedAt: true,
        runId: true,
        run: { select: { status: true } },
      },
    });
    const stopped =
      effect.run.status === "cancelled" ||
      (await tx.sessionInput.findFirst({
        where: {
          sessionId,
          kind: "stop",
          createdAt: { gte: effect.updatedAt },
          OR: [
            { payload: { path: ["runId"], equals: effect.runId } },
            { payload: { path: ["runId"], equals: operationId } },
          ],
        },
        select: { id: true },
      }));
    if (stopped) {
      await tx.externalEffect.updateMany({
        where: { id: effectId, status: "approved" },
        data: { status: "cancelled", result: { dispatched: false } },
      });
      return { stopped: true } as const;
    }
    const earlier = await tx.externalEffect.findUnique({
      where: { idempotencyKey: key(effectId) },
    });
    if (earlier) return null;
    const next = sendAt ?? new Date(Date.now() + FIRST_DELAY);
    await tx.externalEffect.create({
      data: {
        spaceId,
        runId: effect.runId,
        kind: KIND,
        idempotencyKey: key(effectId),
        status: "running",
        request: {
          effectId,
          sessionId,
          roleId,
          route: { ...route },
          chinese,
          ...(sendAt ? { sendAt: sendAt.toISOString() } : {}),
        } as Prisma.InputJsonValue,
        result: { attempt: 0, next: next.toISOString() },
      },
    });
    const card = await tx.message.findFirst({
      where: {
        threadId,
        botId,
        blocks: {
          array_contains: [{ kind: "ask", approvalEffectId: effectId }],
        },
      },
      select: { id: true },
    });
    const msg = await persistMessageInTransaction(
      tx,
      { id: effect.runId, spaceId, threadId, botId },
      "bot",
      [{ kind: "text", text: sendAt ? scheduled(chinese, sendAt) : pending(chinese) }],
      undefined,
      key(effectId),
      undefined,
      card?.id,
    );
    return { seq: msg.eventSeq, next };
  });
  if (committed && "stopped" in committed) throw Error("The recruiter stopped this send.");
  if (committed) {
    await enqueue(deps, sessionId, effectId, committed.next);
    await deps.events
      ?.notify(threadId, committed.seq)
      .catch((error) =>
        getLogger().error("approval verification notification", error, { effectId }),
      );
  }
  return {
    status: "queued" as const,
    result: {
      approved: true,
      dispatched: false,
      verificationPending: true,
      effectId,
      ...(sendAt ? { scheduledFor: sendAt.toISOString() } : {}),
    },
  };
}

function summary(status: string, result: unknown, chinese: boolean): string {
  if (status === "completed") {
    const data = mcpObject(result);
    const receipt =
      data?.result && typeof data.result === "object"
        ? (data.result as Record<string, unknown>)
        : data;
    const delivered = Array.isArray(receipt?.emailed)
      ? receipt.emailed.filter((x): x is string => typeof x === "string")
      : [];
    const remaining = [
      ...(Array.isArray(receipt?.notEmailedYet) ? receipt.notEmailedYet : []),
      ...(Array.isArray(receipt?.unconfirmed) ? receipt.unconfirmed : []),
    ].filter((x) => typeof x === "string");
    const sent = delivered.length
      ? (chinese ? "发送回执已确认：" : "Send confirmed for ") +
        delivered.join(", ") +
        (chinese ? "。" : ".")
      : chinese
        ? "服务商已接受原审批的发送请求，尚无逐人发送回执。"
        : "The provider accepted the approved request. No individual send is confirmed yet.";
    return (
      sent +
      (remaining.length
        ? (chinese ? " 尚未确认发送：" : " Still awaiting send confirmation for ") +
          remaining.join(", ") +
          (chinese ? "。" : ".")
        : "")
    );
  }
  if (status === "uncertain" || status === "executing")
    return chinese
      ? "服务商可能已收到发送请求，最终结果未知。系统不会重发。"
      : "The provider may have received the request. Its outcome is unknown and it will not be sent again.";
  if (status === "cancelled")
    return chinese
      ? "原审批已停止，未发送。"
      : "The original approval was stopped before dispatch. Nothing was sent.";
  const reason = (result as { error?: unknown } | null)?.error;
  return (
    (chinese ? "原审批未能完成。" : "The original approval could not complete.") +
    (typeof reason === "string" ? " " + reason : "")
  );
}

/** Run with the session's account and current SDK tools. Only the original approved effect can be claimed. */
export async function verifyDeferredApproval(
  deps: Deps,
  scope: Omit<Scope, "roleId">,
  effectId: string,
  signal: AbortSignal,
  dispatch: (
    runId: string,
    binding: ApprovalDispatchBinding,
  ) => Promise<{
    isError?: boolean;
    content?: { type: string; text?: string }[];
  }>,
  now = new Date(),
) {
  const { spaceId, userId, botId, threadId, sessionId } = scope;
  const watch = await deps.prisma.externalEffect.findFirst({
    where: {
      spaceId,
      idempotencyKey: key(effectId),
      status: { in: ["running", "uncertain"] },
      run: { userId, threadId, botId },
    },
  });
  if (!watch) return;
  const request = watch.request as unknown as Request;
  if (request.sessionId !== sessionId || request.effectId !== effectId) return;
  const progress = watch.result as { attempt: number; next: string };
  if (Date.parse(progress.next) > now.getTime()) return;
  const scoped = { id: effectId, spaceId, run: { threadId, userId, botId } };
  let effect = await deps.prisma.externalEffect.findFirstOrThrow({
    where: scoped,
  });
  // An uncertain write is never dispatched again. Only a later authoritative result wakes its receipt.
  if (watch.status === "uncertain" && !["completed", "failed"].includes(effect.status)) return;
  // Reserve the next attempt before reading. A killed worker leaves a recoverable future wake.
  const deadline =
    (request.sendAt ? Date.parse(request.sendAt) : watch.createdAt.getTime()) + WINDOW;
  const delay = Math.min(120_000, FIRST_DELAY * 2 ** Math.min(5, progress.attempt));
  const next = new Date(Math.min(deadline, now.getTime() + delay));
  const reserved = await deps.prisma.externalEffect.updateMany({
    where: { id: watch.id, status: watch.status, result: { equals: progress } },
    data: {
      result: { attempt: progress.attempt + 1, next: next.toISOString() },
    },
  });
  if (!reserved.count) return;
  const expired = now.getTime() >= deadline;
  if (effect.status === "approved") {
    let refusal: string | undefined;
    if (expired)
      refusal = request.chinese
        ? "验证超时，未派发。请重新核对并批准。"
        : "Verification expired before dispatch. Review and approve again.";
    else {
      signal.throwIfAborted();
      const outcome = await dispatch(effect.runId, { ...request, deadline });
      signal.throwIfAborted();
      if (outcome.isError)
        refusal =
          outcome.content?.find((x) => x.type === "text")?.text ?? "Approval no longer available.";
    }
    if (refusal)
      await deps.prisma.externalEffect.updateMany({
        where: { ...scoped, status: "approved" },
        data: {
          status: "failed",
          result: { error: refusal, dispatched: false },
        },
      });
    effect = await deps.prisma.externalEffect.findFirstOrThrow({
      where: scoped,
    });
  }
  if (effect.status === "approved" || (effect.status === "executing" && !expired)) {
    await enqueue(deps, sessionId, effectId, next);
    return;
  }
  if (effect.status === "executing") {
    await deps.prisma.externalEffect.updateMany({
      where: { ...scoped, status: "executing" },
      data: { status: "uncertain", result: { uncertain: true } },
    });
    effect = await deps.prisma.externalEffect.findFirstOrThrow({
      where: scoped,
    });
  }
  const seq = await deps.prisma.$transaction(async (tx) => {
    const closed = await tx.externalEffect.updateMany({
      where: { id: watch.id, status: watch.status },
      data: {
        status: effect.status === "uncertain" ? "uncertain" : "completed",
        result: { ...progress, effectId, dispatchStatus: effect.status },
      },
    });
    if (!closed.count) return null;
    const notice = await tx.message.findFirst({
      where: { threadId, clientNonce: key(effectId) },
      select: { id: true },
    });
    const msg = await persistMessageInTransaction(
      tx,
      { id: watch.runId, spaceId, threadId, botId },
      "bot",
      [
        {
          kind: "text",
          text: summary(effect.status, effect.result, request.chinese),
        },
      ],
      undefined,
      key(effectId) + ":receipt:" + effect.status,
      undefined,
      notice?.id,
    );
    return msg.eventSeq;
  });
  if (seq !== null)
    await deps.events
      ?.notify(threadId, seq)
      .catch((error) => getLogger().error("approval receipt notification", error, { effectId }));
}

export async function reconcileApprovalVerifications(
  prisma: PrismaClient,
  jobs: Pick<JobPublisher, "enqueue">,
  now: Date,
  limit: number,
) {
  const due = await prisma.$queryRaw<
    { sessionId: string; effectId: string; next: string }[]
  >(Prisma.sql`
    SELECT v.request->>'sessionId' AS "sessionId", e.id AS "effectId", v.result->>'next' AS next
    FROM external_effects v JOIN external_effects e ON e.id=v.request->>'effectId' AND e."spaceId"=v."spaceId"
    WHERE v.kind='approved_send_verification' AND (
      (v.status='running' AND v.result->>'next' <= ${now.toISOString()})
      OR (v.status='uncertain' AND e.status IN ('completed','failed')))
    ORDER BY v."updatedAt", v.id LIMIT ${limit}`);
  await Promise.all(
    due.map((r) =>
      jobs.enqueue(approvalVerificationJob(r.sessionId, r.effectId, new Date(r.next))),
    ),
  );
}

export async function stopApprovalVerifications(
  tx: Prisma.TransactionClient,
  scope: { spaceId: string; userId: string; threadId: string },
  runId?: string,
) {
  return tx.$queryRaw<{ botId: string }[]>(Prisma.sql`
    UPDATE external_effects original SET status='cancelled', result='{"dispatched":false}'::jsonb, "updatedAt"=CURRENT_TIMESTAMP
    FROM external_effects verification JOIN runs r ON r.id=verification."runId"
    WHERE verification.kind='approved_send_verification' AND verification.status='running'
      AND verification."spaceId"=${scope.spaceId} AND r."userId"=${scope.userId} AND r."threadId"=${scope.threadId}
      ${runId ? Prisma.sql`AND r.id=${runId}` : Prisma.empty}
      AND original.id=verification.request->>'effectId' AND original."spaceId"=verification."spaceId"
      AND EXISTS (SELECT 1 FROM runs owner WHERE owner.id=original."runId" AND owner."userId"=r."userId" AND owner."threadId"=r."threadId")
      AND original.status='approved' RETURNING r."botId"`);
}
