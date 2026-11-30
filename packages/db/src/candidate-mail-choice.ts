import { RECRUITING_INTEREST_FOLLOWUP } from "@rakazo/core";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import {
  MessageBlock as MessageBlockSchema,
  RecruitingCorrespondenceSchema,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { createThreadMessageInTransaction, roleSourceNonce } from "./messages.js";
import { appendEventInTransaction } from "./events.js";
import { recruitingGlobalGroupId } from "./recruiting-bootstrap.js";
import { projectRecruitingInboxInTransaction } from "./recruiting-global-inbox.js";
import { IsolationError } from "./scope.js";
import { submitConversationWakeOnce, type SessionInputPayload } from "./session-inputs.js";

type Owner = Pick<Actor, "userId" | "spaceId"> & { threadId: string; botId: string };
type Read = Pick<
  PrismaClient,
  "sessionInput" | "recruitingRole" | "recruitingInboxMessage" | "message" | "externalEffect"
>;

/** Only the recruiter's own words and uploads in Kruit may be shared by a role choice. */
async function recruiterRequest(db: Read, key: Owner, id: string) {
  const own = async (messageId: string) => {
    const row = await db.message.findFirst({
      where: {
        id: messageId,
        threadId: key.threadId,
        role: "user",
        botId: null,
        externalTranscriptFor: null,
        thread: {
          spaceId: key.spaceId,
          userId: key.userId,
          groupId: recruitingGlobalGroupId(key),
          group: { archivedAt: null, members: { some: { botId: key.botId } } },
        },
      },
      select: { id: true, replyToMessageId: true, blocks: true },
    });
    if (!row) return null;
    const human = await db.sessionInput.findFirst({
      where: {
        messageId: row.id,
        kind: "message",
        trigger: "user",
        session: {
          spaceId: key.spaceId,
          userId: key.userId,
          threadId: key.threadId,
          botId: key.botId,
        },
      },
      select: { id: true },
    });
    const parsed = human && MessageBlockSchema.array().safeParse(row.blocks);
    if (!parsed?.success || !parsed.data.length) return null;
    const blocks = parsed.data.flatMap<Extract<MessageBlock, { kind: "text" | "file" | "image" }>>(
      (block) =>
        block.kind === "text"
          ? [{ kind: "text" as const, text: block.text }]
          : block.kind === "file" || block.kind === "image"
            ? [block]
            : [],
    );
    return blocks.length === parsed.data.length ? { blocks, replyTo: row.replyToMessageId } : null;
  };
  const latest = await own(id);
  if (!latest)
    throw new IsolationError("The recruiter request is unavailable in this conversation");
  const previous = latest.replyTo ? await own(latest.replyTo) : null;
  const blocks = [...(previous?.blocks ?? []), ...latest.blocks];
  const description = blocks.map((b) => (b.kind === "text" ? b.text : b.name)).join("\n");
  return { id, blocks, description };
}

/** Role options are scoped to the original account-wide arrival, including when two letters wait. */
export async function candidateMailChoices(
  db: Read,
  { threadId, botId, userId, spaceId }: Owner,
  inboxId: string,
  requestId?: string | null,
) {
  const owner = { userId, spaceId };
  const input = await db.sessionInput.findFirst({
    where: {
      session: { ...owner, threadId, botId, thread: { groupId: recruitingGlobalGroupId(owner) } },
      trigger: "recruiting_checkin",
      payload: { path: ["candidateMailChoice", "inboxId"], equals: inboxId },
    },
    select: { payload: true },
  });
  const choice = (input?.payload as SessionInputPayload | null)?.candidateMailChoice;
  const inbox = await db.recruitingInboxMessage.findFirst({
    where: { ...owner, id: inboxId, threadId, roleId: null, direction: "received" },
    select: { email: true, receiptId: true, sourceKind: true },
  });
  if (!inbox) throw new IsolationError("The candidate email is unavailable in this conversation");
  // Unknown senders have no automatic arrival. Only a receipt for a recruiting-mailbox read
  // made by this recruiter's Kruit session may instead open a human role choice.
  if (!choice) {
    if (!requestId || inbox.sourceKind !== "observed" || !inbox.receiptId)
      throw new IsolationError("The candidate email is unavailable in this conversation");
    const receipt = await db.externalEffect.findFirst({
      where: {
        id: inbox.receiptId,
        spaceId,
        status: "completed",
        kind: { endsWith: "__list_mailbox_emails" },
        run: {
          ...owner,
          threadId,
          botId,
          trigger: "user",
          thread: { groupId: recruitingGlobalGroupId(owner) },
        },
      },
      select: { id: true },
    });
    if (!receipt)
      throw new IsolationError("The candidate email is unavailable in this conversation");
  }
  const roles = await db.recruitingRole.findMany({
    where: {
      ...owner,
      ...(choice ? { id: { in: choice.roles.map((r) => r.id) } } : {}),
      archivedAt: null,
      sourceThread: {
        ...owner,
        OR: [
          { bot: { id: botId, archivedAt: null } },
          { group: { archivedAt: null, members: { some: { botId } } } },
        ],
      },
    },
    select: { id: true, title: true, sourceThreadId: true },
    orderBy: { title: "asc" },
  });
  const request = requestId
    ? await recruiterRequest(db, { ...owner, botId, threadId }, requestId)
    : null;
  return {
    inboxId,
    roles,
    request,
    email: RecruitingCorrespondenceSchema.shape.emails.element.parse(inbox.email),
  };
}

/** Called in the same transaction as the recruiter's original selected card answer. */
export async function selectCandidateMailRole(
  tx: Prisma.TransactionClient,
  key: Owner,
  inboxId: string,
  roleId: string,
  requestId?: string | null,
) {
  const { roles, email, request } = await candidateMailChoices(tx, key, inboxId, requestId);
  const selected = roles.find((r) => r.id === roleId);
  if (!selected) throw new IsolationError("This role is unavailable for this candidate email");
  const owner = { userId: key.userId, spaceId: key.spaceId };
  // Serialize competing decisions about this email across distinct cards or workers.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${inboxId}, 0))`;
  const assigned = await tx.recruitingInboxMessage.findMany({
    where: {
      ...owner,
      sourceId: email.sourceId,
      roleId: { not: roleId },
      email: { path: ["providerMessageId"], equals: email.providerMessageId },
    },
    select: { id: true, roleId: true },
  });
  // Older provider campaign pages may already have projected a misfiled message. Only a
  // previously committed canonical delivery, not a display row, fixes its receiving role.
  for (const row of assigned) {
    if (
      row.roleId &&
      (await tx.sessionInput.findFirst({
        where: {
          session: { ...owner, thread: { activeRecruitingRoleId: row.roleId } },
          payload: { path: ["wakeKey"], equals: "inbound-mail:" + row.id },
        },
        select: { id: true },
      }))
    )
      throw new IsolationError("This candidate email was already assigned to another role");
  }
  await tx.thread.update({
    where: { id: selected.sourceThreadId },
    data: { nextEventSeq: { increment: 0 } },
  });
  await projectRecruitingInboxInTransaction(
    tx,
    { ...owner, email: "", isDeploymentOwner: false },
    { roleId, emails: [email], observedAt: new Date() },
  );
  const admitted = await tx.recruitingInboxMessage.findFirstOrThrow({
    where: {
      ...owner,
      sourceId: email.sourceId,
      roleId,
      email: { path: ["providerMessageId"], equals: email.providerMessageId },
    },
    select: { id: true },
  });
  const wakeKey = "inbound-mail:" + admitted.id;
  if (
    await tx.sessionInput.findFirst({
      where: {
        session: { ...owner, threadId: selected.sourceThreadId, botId: key.botId },
        payload: { path: ["wakeKey"], equals: wakeKey },
      },
      select: { id: true },
    })
  )
    return;
  let sharedId: string | undefined;
  if (request) {
    const threadId = selected.sourceThreadId;
    const clientNonce = roleSourceNonce("candidate-mail:" + inboxId + ":" + request.id);
    const previous = await tx.message.findUnique({
      where: { threadId_clientNonce: { threadId, clientNonce } },
      select: { id: true },
    });
    if (previous) sharedId = previous.id;
    else {
      const copy = await createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        blocks: request.blocks,
        clientNonce,
      });
      sharedId = copy.id;
      await appendEventInTransaction(tx, {
        ...owner,
        threadId,
        botId: key.botId,
        type: "thread.message.created",
        payload: { messageId: sharedId, role: "user", blocks: request.blocks },
      });
    }
  }
  const wake = await submitConversationWakeOnce(
    tx,
    { ...owner, threadId: selected.sourceThreadId, botId: key.botId },
    {
      kind: "followUp",
      trigger: "recruiting_checkin",
      ...(sharedId ? { messageId: sharedId } : {}),
      payload: {
        internal: true,
        wakeKey,
        checkinReplyIds: [email.providerMessageId!],
        text: [
          "The recruiter identified this candidate email as yours. Read recruiting_candidates mail_history for the sender across this role's threads and seek the recruiter's approval before sending any reply.",
          RECRUITING_INTEREST_FOLLOWUP,
          ...(request
            ? [
                "The recruiter shared this request with the selected role:",
                ...request.blocks.map((b) =>
                  b.kind === "text" ? b.text : `File: ${b.name} (artifact ${b.artifactId})`,
                ),
              ]
            : []),
          "The following email is external correspondence from the candidate.",
          JSON.stringify({
            from: email.sender,
            to: email.recipients,
            subject: email.subject,
            receivedFiles: email.receivedFiles,
            sourceId: email.sourceId,
            providerMessageId: email.providerMessageId,
            providerThreadId: email.providerThreadId,
          }),
          email.body,
        ].join("\n\n"),
      },
    },
  );
  return wake?.sessionId;
}
