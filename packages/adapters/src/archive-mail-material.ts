import { isDeepStrictEqual } from "node:util";
import type { ArchiveMailMaterial } from "@rakazo/contracts";
import { ArchivedMailMaterialSchema, readArchiveSource } from "@rakazo/contracts";
import { IsolationError } from "@rakazo/db"
import { candidateMailDispatchLock } from "@rakazo/domain/mail"
import { roleMaterialCandidateIdentities } from "@rakazo/domain/candidates";
import type { ToolCall } from "@rakazo/agent/tools/contract";
import { effectKey } from "@rakazo/agent/tools/effects";
import type { RecruitingToolDeps, RecruitingTurn } from "@rakazo/agent/tools/recruiting/turn";
import { lockMailDisposition, reopenMailDisposition } from "./candidate-mail-disposition.js";
import {
  MATERIAL_EFFECT,
  materialReceiptInScope,
  projectMailMaterialFiles,
  verifyMailMaterial,
} from "./candidate-mail-materials.js";
import { driveFileReference, readDriveAccess } from "./recruiting/candidates/candidate-drive-access.js";
import { verifyResumeProfile } from "./recruiting/candidates/resume-profile.js";

// Ownership is verified from the current original on every call. Different quotes can establish
// the same owner, and email address casing does not change the agent's filing decision.
function decision(request: unknown, includeProfile = true) {
  const parsed = readArchiveSource(request);
  if (!parsed) return null;
  const { ownerQuote: _, ownerEmail, ...rest } = parsed;
  const resumeProfile = request && typeof request === "object" && "resumeProfile" in request && request.resumeProfile;
  return { ...rest, ...(includeProfile && resumeProfile ? {resumeProfile} : {}), ownerEmail: ownerEmail.toLowerCase() };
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
    if (!isDeepStrictEqual(decision(original.request), filing) && !(previous?.resumeProfile &&
      isDeepStrictEqual(previous.resumeProfile, input.resumeProfile) &&
      isDeepStrictEqual(decision(original.request, false), decision(input, false)))) throw new IsolationError();
    if (original.status === "completed") {
      if (
        !previous || (input.reviewReceiptId && original.id !== input.reviewReceiptId) ||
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
  // A review references the saved version, including a Drive copy that may since have changed.
  if (input.reviewReceiptId) {
    if (!input.resumeProfile) throw new IsolationError("Read and quote the selected résumé before filing its review.");
    const receipt = await prisma.externalEffect.findFirst({where: {...scope, id: input.reviewReceiptId, status: "completed"}});
    const selected = ArchivedMailMaterialSchema.safeParse(receipt?.result).data;
    if (!receipt || !selected || selected.category !== "resume" || selected.inboxId !== inboxId ||
      selected.candidateKey !== candidateKey || !isDeepStrictEqual(decision(receipt.request, false), decision(input, false)))
      throw new IsolationError();
    material.source = selected.source;
  }
  const drive = !input.reviewReceiptId && source.kind === "url" && driveFileReference(source.url);
  if (drive && source.kind === "url")
    source.driveAccess = await readDriveAccess(deps, turn, material, source.url);

  await verifyResumeProfile(deps, turn, roleId, material, input);

  const winner = await prisma.$transaction(async (tx) => {
    if (category === "sharing_permission")
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(candidateMailDispatchLock(actor))}, 0))`;
    await lockMailDisposition(tx, inboxId);
    call.signal.throwIfAborted();
    const latest =
      (!drive || !!input.resumeProfile) &&
      (await tx.externalEffect.findFirst({
        where: {
          ...scope,
          ...(input.reviewReceiptId ? {id: input.reviewReceiptId} : {}),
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
    const existing = latest && ArchivedMailMaterialSchema.safeParse(latest.result).data;
    // Evidence from a reviewed original enriches its existing receipt. A newer Drive copy
    // has its own digest and must keep a separate filing.
    if (latest && existing && material.resumeProfile &&
      isDeepStrictEqual(existing.source, material.source) &&
      isDeepStrictEqual(decision(latest.request, false), decision(input, false)) &&
      (!candidateKey.startsWith("crm:") || materialReceiptInScope(
        await roleMaterialCandidateIdentities(tx, actor, roleId), candidateKey, latest))) {
      if (!isDeepStrictEqual(existing.resumeProfile, material.resumeProfile))
        await tx.externalEffect.update({where: {id: latest.id}, data: {result: material}});
      if (original && original.id !== latest.id)
        await tx.externalEffect.updateMany({where: {id: original.id, status: {in: ["intended", "executing"]}},
          data: {status: "completed", result: latest.id}});
      return {...latest, result: material};
    }
    if (input.reviewReceiptId) throw new IsolationError("The selected résumé receipt changed during review.");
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
