import type { Actor, RecruitingFeedbackInput } from "@rakazo/contracts";
import {
  MessageBlock as MessageBlockSchema,
  RECRUITING_CALIBRATION_ROUND_SIZE,
  RecruitingRoleRevisionSchema,
  RecruitingRoleSchema,
  RecruitingSourceRefSchema,
} from "@rakazo/contracts";
import type { Prisma } from "./client.js";
import { appendEventInTransaction } from "./events.js";
import { isNativeHumanMessage, type SourceMessage } from "./messages.js";
import type { readRecruitingFeedbackContext } from "./recruiting.js";
import { RecruitingCalibrationRoundError, RecruitingConflictError } from "./recruiting-errors.js";
import { continueRoleDiscovery, readCalibrationRejection } from "./recruiting-request-progress.js";
import { IsolationError } from "./scope.js";

type Tx = Prisma.TransactionClient;
type RoundFeedback = Extract<RecruitingFeedbackInput, { target: "round" }>;

export async function approveLatestCalibrationRound(
  tx: Tx,
  actor: Actor,
  roleId: string,
  round: number | null,
  source: Prisma.InputJsonValue,
) {
  const latest = await tx.recruitingCalibrationRound.findFirst({
    where: { roleId },
    orderBy: { round: "desc" },
  });
  if (!latest)
    throw new RecruitingCalibrationRoundError(
      "No calibration round has been recorded for this role yet, so there is nothing to accept; a round is recorded by recruiting_research operation calibration_round with ten exact candidateKeys of saved people.",
    );
  if (round !== null && latest.round !== round) {
    // The recorded decision on the asked round is the answer: an approval already made stays.
    const asked = await tx.recruitingCalibrationRound.findFirst({ where: { roleId, round } });
    if (asked?.approvedAt)
      return { round, approvedAt: asked.approvedAt.toISOString(), already: true };
    throw new RecruitingConflictError(
      `Round ${round} was ${asked ? "not approved" : "never recorded"}; round ${latest.round} is the latest round${latest.approvedAt ? `, approved at ${latest.approvedAt.toISOString()}` : ", not approved yet"}.`,
    );
  }
  if (await readCalibrationRejection(tx, latest.effectId))
    throw new RecruitingConflictError(
      "The recruiter rejected this calibration round. Only its replacement may be approved.",
    );
  if (latest.approvedAt)
    return { round: latest.round, approvedAt: latest.approvedAt.toISOString(), already: true };
  if (new Set(latest.candidateKeys).size !== RECRUITING_CALIBRATION_ROUND_SIZE)
    throw new RecruitingCalibrationRoundError(
      `Profile approval requires a sample of exactly ${RECRUITING_CALIBRATION_ROUND_SIZE} distinct people. Complete the calibration sample before asking for approval.`,
    );
  const approvedAt = new Date();
  const updated = await tx.recruitingCalibrationRound.updateMany({
    where: { id: latest.id, approvedAt: null },
    data: { approvedAt, approvedByUserId: actor.userId, approvalSource: source },
  });
  if (updated.count !== 1) throw new RecruitingConflictError();
  if (latest.ownerBotId) {
    const role = await tx.recruitingRole.findUniqueOrThrow({
      where: { id: roleId },
      select: { sourceThreadId: true },
    });
    await continueRoleDiscovery(
      tx,
      { ...actor, roleId, threadId: role.sourceThreadId, botId: latest.ownerBotId },
      `approved:${latest.round}`,
    );
  }
  return { round: latest.round, approvedAt: approvedAt.toISOString(), already: false };
}

export function replayCalibrationRejection(feedback: RoundFeedback, raw: unknown) {
  const stored = raw as {
    source: unknown;
    workspace: { role: unknown; revision: unknown };
    round: number;
    roundEffectId: string;
    status: "recorded" | "already_recorded";
  };
  if (
    stored?.round !== feedback.round ||
    !stored.roundEffectId ||
    !["recorded", "already_recorded"].includes(stored.status)
  )
    throw new IsolationError();
  return {
    feedback,
    source: RecruitingSourceRefSchema.parse(stored.source),
    workspace: {
      role: RecruitingRoleSchema.parse(stored.workspace.role),
      revision: RecruitingRoleRevisionSchema.parse(stored.workspace.revision),
    },
    round: stored.round,
    roundEffectId: stored.roundEffectId,
    status: stored.status,
  };
}

export async function recordCalibrationRejection(
  tx: Tx,
  actor: Actor,
  feedback: RoundFeedback,
  effectId: string,
  run: { id: string; threadId: string; botId: string },
  {
    message,
    source,
    workspace,
  }: Awaited<ReturnType<typeof readRecruitingFeedbackContext>> & { message: SourceMessage },
) {
  if (
    !workspace ||
    !isNativeHumanMessage(message) ||
    MessageBlockSchema.array()
      .parse(message.blocks)
      .some((block) => block.kind === "text" && block.recruitingFeedback)
  )
    throw new IsolationError(
      "Replacing a calibration sample requires the recruiter's own whole-round decision.",
    );
  const latest = await tx.recruitingCalibrationRound.findFirst({
    where: { roleId: feedback.roleId },
    orderBy: { round: "desc" },
  });
  if (!latest || latest.round !== feedback.round || message.createdAt < latest.createdAt)
    throw new RecruitingConflictError(
      "This decision does not belong to the latest published calibration round.",
    );
  if (
    await tx.recruitingCalibrationRound.findFirst({
      where: { roleId: feedback.roleId, approvedAt: { not: null } },
      select: { id: true },
    })
  )
    throw new RecruitingCalibrationRoundError(
      "Calibration is already approved. The current batch accepts ordinary feedback.",
    );
  const already = await readCalibrationRejection(tx, latest.effectId);
  const result = {
    feedback,
    source,
    workspace,
    round: latest.round,
    roundEffectId: latest.effectId,
    status: already ? ("already_recorded" as const) : ("recorded" as const),
  };
  const written = await tx.externalEffect.updateMany({
    where: { id: effectId, status: "executing" },
    data: { status: "completed", result: result as unknown as Prisma.InputJsonValue },
  });
  if (written.count !== 1) throw new IsolationError();
  await appendEventInTransaction(tx, {
    spaceId: actor.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    type: "effect.recorded",
    payload: { effectId: effectId, tool: "recruiting_feedback", result },
  });
  if (!already && latest.ownerBotId)
    await continueRoleDiscovery(
      tx,
      {
        ...actor,
        roleId: feedback.roleId,
        threadId: run.threadId,
        botId: latest.ownerBotId,
      },
      `replace:${latest.effectId}`,
    );
  return result;
}
