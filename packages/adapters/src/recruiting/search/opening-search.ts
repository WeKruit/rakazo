import type { MessageBlock } from "@rakazo/contracts";
import { RECRUITING_CALIBRATION_ROUND_SIZE } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  originalRecruiterMessageId,
  roleRequestProgress,
  roleSearchRequirementsSnapshot,
} from "@rakazo/db";
import type {
  ActionToolDefinition,
  ToolCall,
  ToolOutput,
} from "../../agent-session/tools/contract.js";

export type ResolveOpeningSearch = () => Promise<Pick<ActionToolDefinition, "run">>;

export async function isLatestRecruiterMessage(prisma: PrismaClient, threadId: string, messageId: string) {
  const latest = await prisma.message.findFirst({
    where: { threadId, role: "user", botId: null, externalTranscriptFor: null },
    orderBy: { seq: "desc" },
    select: { id: true },
  });
  return latest?.id === messageId;
}

/**
 * A requirements save fulfills the already-recorded opening request through the role's assigned
 * search tool. The request, not the save's text, authorizes this dispatch. Its request-scoped
 * invocation goes through the connector's existing effect ledger and search reservation, so two
 * saves or workers cannot purchase this first search twice. Provider and budget admission remain
 * in that shared path; this function neither reads intent nor constructs search instructions.
 */
export async function startOpeningSearchAfterSave(
  prisma: PrismaClient,
  call: ToolCall,
  roleId: string,
  sourceMessageId: string | null,
  resolveSearch: ResolveOpeningSearch,
): Promise<ToolOutput | undefined> {
  if (!sourceMessageId) return;
  const scope = {
    userId: call.scope.userId,
    spaceId: call.scope.spaceId,
    roleId,
  };
  const progress = await roleRequestProgress(prisma, scope);
  if (
    !progress.requestId ||
    progress.stopped ||
    progress.activeSearchRunId ||
    progress.unconfirmedSearch ||
    progress.searchDelivery ||
    progress.awaitingFirstTenReview ||
    progress.limit ||
    progress.searchBudget?.firstStartedAt ||
    !progress.remaining
  )
    return;
  // Automatic dispatch belongs only to the original opening turn. A later message can narrow
  // that request before the model records its pause; the old grant must not start work first.
  const current = await prisma.message.findFirst({
    where: { id: sourceMessageId, threadId: call.scope.threadId, role: "user", botId: null,
      externalTranscriptFor: null },
    select: { clientNonce: true },
  });
  if (!current || (originalRecruiterMessageId(current.clientNonce) ?? sourceMessageId) !== progress.requestId)
    return;
  const shown = await prisma.recruitingCalibrationRound.findFirst({
    where: { roleId, role: { userId: scope.userId, spaceId: scope.spaceId } },
    select: { id: true },
  });
  if (shown) return;
  // An opening request retains the main-chat original, whose copy lives in the role. Read only
  // this actor's exact source; the search's own preparation adds the saved role requirements.
  const source = await prisma.message.findFirst({
    where: {
      id: progress.requestId,
      role: "user",
      botId: null,
      externalTranscriptFor: null,
      thread: { userId: scope.userId, spaceId: scope.spaceId },
    },
    select: { blocks: true },
  });
  if (!source)
    throw new Error(
      "The opening search's original recruiter source is unavailable.",
    );
  let query = (
    Array.isArray(source.blocks) ? (source.blocks as MessageBlock[]) : []
  )
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n");
  if (!query.trim())
    query = (await roleSearchRequirementsSnapshot(prisma, scope)).searchBrief;
  if (!query.trim())
    throw new Error(
      "The opening search's original recruiter source is unavailable.",
    );
  const search = await resolveSearch();
  // Read this last, after fetching the brief and assigned connection. Steering during either
  // read can supersede the opening without changing this SDK run's sourceMessageId.
  if (!(await isLatestRecruiterMessage(prisma, call.scope.threadId, sourceMessageId))) return;
  return search.run(
    {
      query,
      requestedPeople: Math.min(
        RECRUITING_CALIBRATION_ROUND_SIZE,
        progress.remaining,
      ),
    },
    {
      ...call,
      invocationId: `opening-search:${roleId}:${progress.requestId}`,
    },
  );
}
