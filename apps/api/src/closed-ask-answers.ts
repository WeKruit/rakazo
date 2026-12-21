import type { AskAnswer } from "@rakazo/contracts";
import { closedAskClientNonce } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { findClosedAskAnswer, recordClosedAskAnswer } from "@rakazo/domain/conversations";

export type ClosedAskPress = { runId: string; messageId: string; answer: AskAnswer };

type Send = (message: {
  botId: string;
  text: string;
  replyToMessageId: string;
  answeredCard: { messageId: string; runId: string };
  clientNonce: string;
}) => Promise<unknown>;

/**
 * Presses that no paused call can take reach the agent as the person's words, as typed text
 * does, replying to the card. Several questions answered together (a question stack, like Claude
 * Code AskUserQuestion with several questions) reach it as one message of "question: answer"
 * lines replying to the last card, so one turn reads every pick. Returns the seqs of the card
 * updates, or null when a card can no longer take the press.
 */
export async function answerClosedAsks(
  prisma: PrismaClient,
  key: { spaceId: string; threadId: string },
  presses: readonly ClosedAskPress[],
  send: Send,
): Promise<number[] | null> {
  const found = await Promise.all(
    presses.map((press) => findClosedAskAnswer(prisma, { ...key, ...press })),
  );
  if (found.some((closed) => !closed)) return null;
  const answers = found.map((closed) => closed!);
  if (answers.every((closed) => closed.alreadyApplied)) return [];
  const last = presses.at(-1)!;
  await send({
    botId: answers.at(-1)!.botId,
    text:
      answers.length === 1
        ? answers[0]!.text
        : answers.map((closed) => `${closed.question ?? ""}: ${closed.text}`).join("\n"),
    replyToMessageId: last.messageId,
    answeredCard: { messageId: last.messageId, runId: last.runId },
    clientNonce: closedAskClientNonce(last.messageId),
  });
  const seqs: number[] = [];
  for (const [at, press] of presses.entries()) {
    const seq = await recordClosedAskAnswer(prisma, { ...key, ...press, answer: answers[at]! });
    if (seq !== null) seqs.push(seq);
  }
  return seqs;
}
