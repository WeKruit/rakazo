import { isDeepStrictEqual } from "node:util";
import type { ArchiveMailMaterial } from "@rakazo/contracts";
import { ArchivedMailMaterialSchema, ArchiveMailMaterialInput } from "@rakazo/contracts";
import { candidateMailDispatchLock, IsolationError, roleMaterialCandidateIdentities } from "@rakazo/db";
import type { ToolCall } from "./agent-session/tools/contract.js";
import { effectKey } from "./agent-session/tools/effects.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./agent-session/tools/recruiting/turn.js";
import { driveFileReference, readDriveAccess } from "./candidate-drive-access.js";
import { lockMailDisposition, reopenMailDisposition } from "./candidate-mail-disposition.js";
import {
  MATERIAL_EFFECT,
  materialReceiptInScope,
  projectMailMaterialFiles,
  verifyMailMaterial,
} from "./candidate-mail-materials.js";

// Ownership is verified from the current original on every call. Different quotes can establish
// the same owner, and email address casing does not change the agent's filing decision.
function decision(request: unknown) {
  const parsed = ArchiveMailMaterialInput.safeParse(request).data;
  if (!parsed) return null;
  const { ownerQuote: _, ownerEmail, ...rest } = parsed;
  return { ...rest, ownerEmail: ownerEmail.toLowerCase() };
}

export async function archiveMailMaterial(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  call: ToolCall,
  roleId: string,
  input: ArchiveMailMaterial,
) {
  const { prisma } = deps;
  const { actor, thread, run } = turn;
  const {material, originalLink} = await verifyMailMaterial(
    prisma,
    actor,
    {
      roleId,
      threadId: thread.id,
      groupId: thread.groupId,
      botId: run.botId,
    },
    input,
  );
  const { source, candidateKey, category, inboxId } = material;
  const filing = decision(input);
  const key = effectKey(call.invocationId);
  const scope = {
    kind: MATERIAL_EFFECT,
    spaceId: actor.spaceId,
    run: { userId: actor.userId, threadId: thread.id },
  };
  const memo = await call.memo.getMemo("archivedMaterialReceipt");
  let original = await prisma.externalEffect.findFirst({
    where: {
      ...scope,
      ...(typeof memo === "string" ? { id: memo } : { idempotencyKey: key }),
    },
  });
  // A pre-existing open claim can settle against an equivalent filing from another run.
  if (original?.status === "completed" && typeof original.result === "string")
    original = await prisma.externalEffect.findFirstOrThrow({
      where: { ...scope, id: original.result },
    });
  if (original) {
    const previous = ArchivedMailMaterialSchema.safeParse(original.result).data;
    if (!isDeepStrictEqual(decision(original.request), filing)) throw new IsolationError();
    if (original.status === "completed") {
      if (
        !previous ||
        previous.candidateKey !== candidateKey ||
        previous.inboxId !== inboxId ||
        (candidateKey.startsWith("crm:") &&
          !materialReceiptInScope(
            await roleMaterialCandidateIdentities(prisma, actor, roleId),
            candidateKey,
            original,
          ))
      )
        throw new IsolationError();
      return {
        ...(await projectMailMaterialFiles(prisma, actor, [previous]))[0]!,
        ...originalLink,
        materialReceiptId: original.id,
      };
    }
    if (original.status !== "intended" && original.status !== "executing")
      throw Error("The earlier material filing failed. Verify the original and file it again.");
  }
  const drive = source.kind === "url" && driveFileReference(source.url);
  if (drive && source.kind === "url")
    source.driveAccess = await readDriveAccess(deps, turn, material, source.url);

  const winner = await prisma.$transaction(async (tx) => {
    if (category === "sharing_permission")
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(candidateMailDispatchLock(actor))}, 0))`;
    await lockMailDisposition(tx, inboxId);
    call.signal.throwIfAborted();
    const latest =
      !drive &&
      (await tx.externalEffect.findFirst({
        where: {
          ...scope,
          status: "completed",
          AND: [
            { result: { path: ["inboxId"], equals: inboxId } },
            { result: { path: ["candidateKey"], equals: candidateKey } },
            { result: { path: ["category"], equals: category } },
            { request: { path: ["source"], equals: input.source } },
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, request: true, result: true, createdAt: true },
      }));
    if (
      latest &&
      isDeepStrictEqual(decision(latest.request), filing) &&
      (!candidateKey.startsWith("crm:") ||
        materialReceiptInScope(
          await roleMaterialCandidateIdentities(tx, actor, roleId),
          candidateKey,
          latest,
        ))
    ) {
      if (original)
        await tx.externalEffect.updateMany({
          where: { id: original.id, status: { in: ["intended", "executing"] } },
          data: { status: "completed", result: latest.id },
        });
      return latest;
    }

    if (original) {
      await tx.externalEffect.updateMany({
        where: { id: original.id, status: { in: ["intended", "executing"] } },
        data: { status: "completed", result: material },
      });
    }
    const stored = await tx.externalEffect.upsert({
      where: { idempotencyKey: key, ...scope },
      create: {
        kind: MATERIAL_EFFECT,
        spaceId: actor.spaceId,
        runId: run.id,
        idempotencyKey: key,
        request: input,
        status: "completed",
        result: material,
      },
      update: {},
      select: { id: true, result: true, request: true },
    });
    if (!isDeepStrictEqual(decision(stored.request), filing)) throw new IsolationError();
    await reopenMailDisposition(tx, inboxId);
    return stored;
  });
  await call.memo.setMemo("archivedMaterialReceipt", winner.id);
  return {
    ...(
      await projectMailMaterialFiles(prisma, actor, [
        ArchivedMailMaterialSchema.parse(winner.result),
      ])
    )[0]!,
    ...originalLink,
    materialReceiptId: winner.id,
  };
}
