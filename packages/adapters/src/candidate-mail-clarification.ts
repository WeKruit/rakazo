import { type Actor, type MailDisposition, MessageBlock } from "@rakazo/contracts";
import { type Prisma } from "@rakazo/db"
import { isCandidateReply, projectMailReplyCards } from "@rakazo/domain/mail";
import { replyAddresses } from "./mail-reply.js";

/** An explicit reference binds the agent's judgement to an existing question in this role.
 * Automatic binding requires one eligible card from the original delivery's deciding run. */
export async function mailClarificationMessage(
  db: Prisma.TransactionClient,
  owner: Pick<Actor, "userId" | "spaceId">,
  original: { threadId: string; sender: string },
  runId: string,
  decision: MailDisposition,
  wake?: { decidingRun: boolean; singleOriginal: boolean },
) {
  if (!decision.clarificationMessageId && !wake?.decidingRun) return null;
  const messageId = decision.clarificationMessageId ?? null;
  const rows = await db.$queryRaw<
    { id: string; runId: string; blocks: unknown; runStatus: string }[]
  >`
    SELECT m.id,m."runId",m.blocks,r.status AS "runStatus"
    FROM messages m JOIN runs r ON r.id=m."runId" AND r."threadId"=m."threadId" AND r."botId"=m."botId"
    WHERE r."userId"=${owner.userId} AND r."spaceId"=${owner.spaceId} AND r."threadId"=${original.threadId}
      AND m.role='bot' AND m.blocks @> '[{"kind":"ask"}]'
      AND (CASE WHEN ${messageId}::text IS NULL THEN r.id=${runId} ELSE m.id=${messageId} END)
  `;
  const cards = await projectMailReplyCards(
    db,
    { ...owner, email: "", isDeploymentOwner: false },
    rows.map((row) => ({
      ...row,
      blocks: MessageBlock.array().parse(row.blocks),
    })),
  );
  const [sender] = replyAddresses(original.sender).map((s) => s.toLowerCase());
  const matches: string[] = [];
  for (const card of cards) {
    for (const block of card.blocks) {
      if (block.kind !== "ask") continue;
      const draft = block.mailReply;
      if (draft) {
        if (
          typeof draft.canAnswer !== "boolean" ||
          !(draft.status === "sent" || (draft.status === "needs_approval" && draft.canAnswer))
        )
          continue;
        if (
          draft.inReplyTo.sourceId !== decision.sourceId ||
          draft.inReplyTo.emailId !== decision.providerMessageId ||
          !sender ||
          !replyAddresses(draft.to).some((s) => s.toLowerCase() === sender)
        )
          continue;
        const effect = await db.externalEffect.findFirst({
          where: {
            id: block.approvalEffectId,
            spaceId: owner.spaceId,
            run: { userId: owner.userId, spaceId: owner.spaceId, threadId: original.threadId },
          },
          select: { request: true, result: true },
        });
        if (effect && isCandidateReply(effect)) matches.push(card.id);
      } else if (
        block.status === "pending" &&
        card.runStatus === "waiting_input" &&
        block.toolCallId &&
        !block.approvalEffectId &&
        !block.answerTarget &&
        !block.connection &&
        !block.candidateMailInboxId &&
        block.input !== "secret" &&
        (decision.clarificationMessageId || wake?.singleOriginal)
      )
        matches.push(card.id);
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}
