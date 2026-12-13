import { isDeepStrictEqual } from "node:util";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import {
  type Actor,
  ArchivedMailMaterialSchema,
  type MailDisposition,
  MailDispositionSchema,
  type ResolveMailMaterials,
} from "@rakazo/contracts";
import { IsolationError, type Prisma, type PrismaClient } from "@rakazo/db";
import * as z from "zod";
import type { RecruitingTurn } from "./agent-session/tools/recruiting/turn.js";
import { mailClarificationMessage } from "./candidate-mail-clarification.js";
import {
  MATERIAL_EFFECT,
  readCandidateMailMaterialsInTransaction,
} from "./candidate-mail-materials.js";

const DISPOSITION_EFFECT = "recruiting_mail_disposition";
type Owner = Pick<Actor, "userId" | "spaceId">;
type Original = { roleId: string; sourceId: string; providerMessageId: string };
const dispositionKey = (inboxId: string) => JSON.stringify([DISPOSITION_EFFECT, inboxId]);

/** A correction wake may cover two originals. A later delivery to another role supersedes
 * the prior assignment of that original. A passive Inbox projection grants no authority. */
async function assignedOriginal(
  db: Prisma.TransactionClient,
  owner: Owner,
  original: Pick<Original, "sourceId" | "providerMessageId">,
) {
  const [row] = await db.$queryRaw<
    { id: string; roleId: string; threadId: string; sender: string }[]
  >`
    SELECT m.id, r.id AS "roleId", r."sourceThreadId" AS "threadId", m.email->>'sender' AS sender
    FROM recruiting_inbox_messages m
    JOIN recruiting_roles r ON r.id=m.role_id AND r."userId"=m.user_id AND r."spaceId"=m.space_id
    JOIN conversation_sessions s ON s."threadId"=r."sourceThreadId"
      AND s."userId"=m.user_id AND s."spaceId"=m.space_id
    JOIN session_inputs i ON i."sessionId"=s.id AND i.kind='followUp' AND i.trigger='recruiting_checkin'
      AND i.payload @> '{"internal":true}' AND NOT (i.payload ? 'candidateMailChoice')
      AND i.payload->'checkinReplyIds' ? ${original.providerMessageId}
    JOIN recruiting_inbox_messages anchor ON i.payload->>'wakeKey'='inbound-mail:' || anchor.id
      AND anchor.role_id=m.role_id AND anchor.user_id=m.user_id AND anchor.space_id=m.space_id
      AND anchor.source_id=m.source_id AND anchor.source_kind='observed' AND anchor.direction='received'
      AND i.payload->'checkinReplyIds' ? (anchor.email->>'providerMessageId')
    WHERE m.user_id=${owner.userId} AND m.space_id=${owner.spaceId} AND m.source_id=${original.sourceId}
      AND m.source_kind='observed' AND m.direction='received' AND m.email->>'sourceId'=m.source_id
      AND m.email->>'providerMessageId'=${original.providerMessageId}
    ORDER BY i."createdAt" DESC, i.id DESC LIMIT 1
  `;
  return row;
}

export async function lockMailDisposition(tx: Prisma.TransactionClient, inboxId: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM recruiting_inbox_messages WHERE id=${inboxId} FOR UPDATE`;
  if (!rows.length) throw new IsolationError("The original no longer exists.");
}

/** Called inside a new filing's commit, while holding the same original lock as settlement.
 * Keep a clarification question until the role agent resolves it. */
export async function reopenMailDisposition(tx: Prisma.TransactionClient, inboxId: string) {
  await tx.externalEffect.updateMany({
    where: {
      kind: DISPOSITION_EFFECT,
      idempotencyKey: dispositionKey(inboxId),
      status: "completed",
    },
    data: { status: "intended" },
  });
}

async function readDisposition(
  db: Prisma.TransactionClient,
  owner: Owner,
  row: { id: string; threadId: string },
  includePriorQuestion = false,
) {
  const found = await db.externalEffect.findUnique({
    where: {
      idempotencyKey: dispositionKey(row.id),
      kind: DISPOSITION_EFFECT,
      ...(includePriorQuestion
        ? {
            OR: [
              { status: "completed" },
              { status: "intended", result: { path: ["outcome"], equals: "needs_clarification" } },
            ],
          }
        : { status: "completed" }),
      spaceId: owner.spaceId,
      run: { userId: owner.userId, spaceId: owner.spaceId, threadId: row.threadId },
    },
    select: { result: true, runId: true },
  });
  return found ? { decision: MailDispositionSchema.parse(found.result), runId: found.runId } : null;
}

export async function readCandidateMailDisposition(
  db: PrismaClient,
  owner: Owner,
  input: Original,
) {
  const row = await assignedOriginal(db, owner, input);
  if (row?.roleId !== input.roleId) return null;
  const receipt = await readDisposition(db, owner, row, true);
  return receipt?.decision ?? null;
}

function itemKey(material: z.infer<typeof ArchivedMailMaterialSchema>) {
  const source = material.source;
  return JSON.stringify([
    material.category,
    source.kind,
    source.kind === "attachment"
      ? source.artifactId
      : source.kind === "url"
        ? source.url
        : source.text,
  ]);
}

async function verifyFiledMaterials(
  tx: Prisma.TransactionClient,
  actor: Actor,
  roleId: string,
  inboxId: string,
  threadId: string,
  decision: MailDisposition,
) {
  const receipts = await tx.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      kind: MATERIAL_EFFECT,
      status: "completed",
      run: { userId: actor.userId, spaceId: actor.spaceId, threadId },
      result: { path: ["inboxId"], equals: inboxId },
    },
    select: { id: true, result: true },
  });
  const saved = receipts.map((r) => ArchivedMailMaterialSchema.parse(r.result));
  // The author's newly supplied items, as the agent listed them, each need a cited receipt.
  const cited = new Set(decision.materialReceiptIds);
  const filed = new Set(
    receipts.flatMap((r, i) => (cited.has(r.id) ? [saved[i]!.category] : [])),
  );
  const unfiled =
    decision.outcome === "archived"
      ? (decision.suppliedCategories ?? []).filter((c) => !filed.has(c))
      : [];
  if (unfiled.length)
    throw new IsolationError(
      `No cited receipt files the supplied ${unfiled.join(", ")}. File each with archive_material and cite its receipt.`,
    );
  let unavailable = false;
  const visible = new Set<string>();
  for (const candidateKey of new Set(saved.map((m) => m.candidateKey))) {
    const remaining = new Set(
      saved.filter((item) => item.candidateKey === candidateKey).map(itemKey),
    );
    const profile = await readCandidateMailMaterialsInTransaction(tx, actor, {
      roleId,
      candidateKeys: [candidateKey],
    });
    for (const item of profile.items) {
      if (
        item.inboxId !== inboxId ||
        item.sourceId !== decision.sourceId ||
        item.providerMessageId !== decision.providerMessageId ||
        !item.materialReceiptId ||
        item.source.kind === "removed_attachment"
      )
        continue;
      visible.add(item.materialReceiptId);
      remaining.delete(itemKey({ ...item, source: item.source }));
    }
    if (remaining.size) unavailable = true;
  }
  if (
    (unavailable && decision.outcome !== "needs_clarification") ||
    visible.size !== decision.materialReceiptIds.length ||
    decision.materialReceiptIds.some((id) => !visible.has(id))
  )
    throw new IsolationError(
      "Include every current material receipt on the candidate profiles for this exact original. Record a clarification for any unavailable material.",
    );
}

export async function resolveMailMaterials(
  db: PrismaClient,
  turn: RecruitingTurn,
  roleId: string,
  input: ResolveMailMaterials,
) {
  const { operation: _, ...fields } = input;
  const decision = { ...fields, materialReceiptIds: [...fields.materialReceiptIds].sort() };
  return db.$transaction(async (tx) => {
    const row = await assignedOriginal(tx, turn.actor, input);
    if (!row || row.roleId !== roleId || row.threadId !== turn.thread.id)
      throw new IsolationError(
        "This role has no assigned original for that source and provider message.",
      );
    await lockMailDisposition(tx, row.id);
    const previous = (await readDisposition(tx, turn.actor, row))?.decision;
    if (previous && previous.outcome !== "needs_clarification") {
      if (
        isDeepStrictEqual(
          { ...previous, recruiterUpdate: undefined },
          { ...decision, recruiterUpdate: undefined },
        )
      )
        return previous;
      throw new IsolationError("This original already has a final material disposition.");
    }
    if (
      decision.clarificationMessageId &&
      !(await mailClarificationMessage(tx, turn.actor, row, turn.run.id, decision))
    )
      throw new IsolationError(
        "The cited role message has no open recruiter question or matching candidate clarification draft.",
      );
    await verifyFiledMaterials(tx, turn.actor, roleId, row.id, row.threadId, decision);
    const data = { runId: turn.run.id, request: input, result: decision, status: "completed" };
    await tx.externalEffect.upsert({
      where: { idempotencyKey: dispositionKey(row.id) },
      create: {
        ...data,
        kind: DISPOSITION_EFFECT,
        spaceId: turn.actor.spaceId,
        idempotencyKey: dispositionKey(row.id),
      },
      update: data,
    });
    return decision;
  });
}

const roleWake = z.object({
  internal: z.literal(true),
  wakeKey: z.string().startsWith("inbound-mail:"),
  checkinReplyIds: z.array(z.string().min(1)).min(1),
  candidateMailChoice: z.never().optional(),
});

export async function roleMailDispositionProgress(
  db: PrismaClient,
  scope: Owner & { sessionId: string; threadId: string; botId: string },
  inputId: string,
) {
  const { sessionId, ...session } = scope;
  const wake = await db.sessionInput.findFirstOrThrow({
    where: { id: inputId, sessionId, session, kind: "followUp", trigger: "recruiting_checkin" },
    select: {
      payload: true,
      operationId: true,
      session: { select: { thread: { select: { activeRecruitingRoleId: true } } } },
    },
  });
  const payload = roleWake.parse(wake.payload);
  const roleId = wake.session.thread.activeRecruitingRoleId;
  if (!roleId) throw new IsolationError("This conversation has no assigned role.");
  const anchor = await db.recruitingInboxMessage.findFirstOrThrow({
    where: {
      id: payload.wakeKey.slice("inbound-mail:".length),
      userId: scope.userId,
      spaceId: scope.spaceId,
      roleId,
      sourceKind: "observed",
      direction: "received",
    },
    select: { sourceId: true, email: true },
  });
  const mail = z
    .object({
      providerMessageId: z.string(),
      sender: z.string().nullish(),
      subject: z.string().nullish(),
      body: z.string().nullish(),
    })
    .parse(anchor.email);
  if (!payload.checkinReplyIds.includes(mail.providerMessageId))
    throw new IsolationError("The wake is missing its original.");
  const missing: string[] = [];
  let pendingClarification = false;
  let candidateUpdate: string | undefined;
  for (const providerMessageId of new Set(payload.checkinReplyIds)) {
    const row = await assignedOriginal(db, scope, {
      sourceId: anchor.sourceId,
      providerMessageId,
    });
    if (!row) throw new IsolationError("The assigned original is unavailable for this wake.");
    if (row.roleId !== roleId) continue;
    const stored = await readDisposition(db, scope, row);
    if (!stored) missing.push(providerMessageId);
    else if (
      payload.checkinReplyIds.length === 1 &&
      stored.decision.outcome !== "needs_clarification"
    ) {
      const original =
        mail.body && /<\/?[a-z][^>]*>/i.test(mail.body) ? htmlToPlainText(mail.body) : mail.body;
      const quotedBody = original?.trim();
      candidateUpdate =
        stored.decision.recruiterUpdate ??
        (mail.sender && quotedBody
          ? [
              mail.sender,
              mail.subject,
              quotedBody
                .split("\n")
                .map((line) => "> " + line)
                .join("\n"),
            ]
              .filter(Boolean)
              .join("\n\n")
          : undefined);
    } else if (stored.decision.outcome === "needs_clarification") {
      if (
        await mailClarificationMessage(db, scope, row, stored.runId, stored.decision, {
          decidingRun: stored.runId === inputId || stored.runId === wake.operationId,
          singleOriginal: payload.checkinReplyIds.length === 1,
        })
      )
        pendingClarification = true;
      else missing.push(providerMessageId);
    }
  }
  return { missing, pendingClarification, ...(candidateUpdate ? { candidateUpdate } : {}) };
}

/** Each given correspondent's latest email delivered to this role for filing that has no filing
 * decision yet: its contacts and sharing limits are not on record until it is filed. */
export async function unfiledCorrespondence(
  db: PrismaClient,
  owner: Owner,
  roleId: string,
  /** The correspondents to check; null checks everyone who wrote to this role. */
  emails: string[] | null,
) {
  if (emails && !emails.length) return [];
  const everyone = emails === null;
  const lowered = (emails ?? []).map((email) => email.toLowerCase());
  const latest = await db.$queryRaw<
    { id: string; sender: string; providerMessageId: string; messageAt: Date | null }[]
  >`
    SELECT latest.id, latest.sender, latest."providerMessageId", latest."messageAt" FROM (
      SELECT DISTINCT ON (lower(m.email->>'sender')) m.id, lower(m.email->>'sender') AS sender,
        m.email->>'providerMessageId' AS "providerMessageId", m.message_at AS "messageAt"
      FROM recruiting_inbox_messages m
      WHERE m.role_id=${roleId} AND m.user_id=${owner.userId} AND m.space_id=${owner.spaceId}
        AND m.source_kind='observed' AND m.direction='received'
        AND (${everyone}::boolean OR lower(m.email->>'sender') = ANY(${lowered}::text[]))
      ORDER BY lower(m.email->>'sender'), m.message_at DESC NULLS LAST, m.id DESC
    ) latest
    JOIN recruiting_roles r ON r.id=${roleId}
    WHERE EXISTS (
      SELECT 1 FROM conversation_sessions s
      JOIN session_inputs i ON i."sessionId"=s.id AND i.kind='followUp' AND i.trigger='recruiting_checkin'
      WHERE s."threadId"=r."sourceThreadId" AND s."userId"=${owner.userId} AND s."spaceId"=${owner.spaceId}
        AND i.payload->'checkinReplyIds' ? latest."providerMessageId")
  `;
  if (!latest.length) return [];
  const filed = await db.externalEffect.findMany({
    where: {
      idempotencyKey: { in: latest.map((row) => dispositionKey(row.id)) },
      kind: DISPOSITION_EFFECT,
      spaceId: owner.spaceId,
      OR: [
        { status: "completed" },
        { status: "intended", result: { path: ["outcome"], equals: "needs_clarification" } },
      ],
    },
    select: { idempotencyKey: true },
  });
  const done = new Set(filed.map((row) => row.idempotencyKey));
  return latest
    .filter((row) => !done.has(dispositionKey(row.id)))
    .map(({ sender, providerMessageId, messageAt }) => ({ sender, providerMessageId, messageAt }));
}
