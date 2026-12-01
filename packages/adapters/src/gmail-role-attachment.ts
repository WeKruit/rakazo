import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { IsolationError, type PrismaClient } from "@rakazo/db";
import { z } from "zod";
import { readActorArtifact } from "./artifact-read.js";

export const ReviewedRolePdf = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive().max(ATTACHMENT_MAX_BYTES),
});
export type ReviewedRolePdf = z.infer<typeof ReviewedRolePdf>;

/** Both the approval card and its eventual send select this immutable file in this role. */
export async function readGmailRolePdf(
  prisma: PrismaClient,
  artifacts: ArtifactStore | undefined,
  context: AdapterContext,
  id: string,
) {
  if (!artifacts || !context.runId)
    throw new Error("A saved role PDF and its storage are required.");
  const run = await prisma.run.findFirst({
    where: {
      id: context.runId,
      spaceId: context.spaceId,
      userId: context.userId,
      botId: context.botId,
    },
    select: { thread: { select: { id: true, groupId: true, activeRecruitingRoleId: true } } },
  });
  const thread = run?.thread;
  if (!thread?.groupId || !thread.activeRecruitingRoleId) throw new IsolationError();
  const { row, bytes } = await readActorArtifact({ prisma, artifacts }, context, {
    artifactId: id,
    authorize: async (file) =>
      file.groupId === thread.groupId ||
      Boolean(
        await prisma.message.findFirst({
          where: {
            threadId: thread.id,
            role: "user",
            botId: null,
            externalTranscriptFor: null,
            blocks: { array_contains: [{ artifactId: id }] },
          },
          select: { id: true },
        }),
      ),
  });
  if (
    row.mimeType !== "application/pdf" ||
    !/\.pdf$/i.test(row.name) ||
    /[\p{Cc}/\\]/u.test(row.name) ||
    !Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from("%PDF-"))
  )
    throw new Error("Select a saved PDF version with a valid filename from this role.");
  return { metadata: ReviewedRolePdf.parse(row), bytes };
}
