import { bindCandidateOriginal } from "./candidate-correspondence.js";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import {
  MessageBlock as MessageBlockSchema,
  RecruitingCorrespondenceSchema,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { appendEventInTransaction } from "./events.js";
import { createThreadMessageInTransaction, roleSourceNonce } from "./messages.js";
import { recruitingGlobalGroupId } from "./recruiting-bootstrap.js";
import { projectRecruitingInboxInTransaction } from "./recruiting-global-inbox.js";
import { IsolationError } from "./scope.js";
import { type SessionInputPayload, submitConversationWakeOnce } from "./session-inputs.js";

type Owner = Pick<Actor, "userId" | "spaceId"> & { threadId: string; botId: string };
type SharedBlock = Extract<MessageBlock, { kind: "text" | "file" | "image" }>;
type Read = Pick<
  PrismaClient,
  | "$queryRaw"
  | "sessionInput"
  | "recruitingRole"
  | "recruitingInboxMessage"
  | "message"
  | "externalEffect"
>;

/** Only the recruiter's own words and uploads in Kruit may be shared by a role choice. */
async function recruiterRequest(
  db: Read,
  key: Owner,
  earlierIds: string[],
  currentId?: string | null,
) {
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
    const blocks = parsed.data.flatMap<SharedBlock>((block) =>
      block.kind === "text"
        ? [{ kind: "text", text: block.text }]
        : block.kind === "file" || block.kind === "image"
          ? [block]
          : [],
    );
    return blocks.length === parsed.data.length
      ? { id: row.id, blocks, replyTo: row.replyToMessageId }
      : null;
  };
  const sources = [...new Set([...earlierIds, ...(currentId ? [currentId] : [])])];
  const id = sources.at(-1);
  if (!id) return null;
  const groups: { blocks: SharedBlock[]; heading: string }[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const latest = await own(source);
    if (!latest)
      throw new IsolationError("The recruiter request is unavailable in this conversation");
    const previous = latest.replyTo ? await own(latest.replyTo) : null;
    const blocks = [previous, latest].flatMap((part) => {
      if (!part || seen.has(part.id)) return [];
      seen.add(part.id);
      return part.blocks;
    });
    if (blocks.length)
      groups.push({
        blocks,
        heading: groups.length
          ? "Later recruiter instructions take precedence where they differ:"
          : "Recruiter instructions and files to share with the selected role:",
      });
  }
  const blocks = groups.flatMap((group) => group.blocks);
  const description = groups
    .flatMap((group) => [
      group.heading,
      ...group.blocks.map((b) => (b.kind === "text" ? b.text : b.name)),
    ])
    .join("\n");
  const wakeText = groups
    .flatMap((group) => [
      group.heading,
      ...group.blocks.map((b) =>
        b.kind === "text" ? b.text : `File: ${b.name} (artifact ${b.artifactId})`,
      ),
    ])
    .join("\n");
  return { id, blocks, description, wakeText };
}

/** Prior role choices evidenced by a native human answer in this recruiter's main conversation. */
async function priorChoiceReceipts(
  db: Pick<Read, "$queryRaw">,
  owner: Pick<Owner, "spaceId" | "userId" | "threadId">,
  currentInboxId: string,
  previousInboxId?: string,
) {
  return db.$queryRaw<
    {
      inboxId: string;
      subject: string;
      roleTitle: string;
      receivedAt: Date;
      requestId: string | null;
      earlierInboxId: string | null;
    }[]
  >`
    SELECT DISTINCT ON (previous.message_at, previous.id) previous.id AS "inboxId", previous.email->>'subject' AS subject,
           selected->>'label' AS "roleTitle", previous.message_at AS "receivedAt",
           card."replyToMessageId" AS "requestId", ask.block->>'supersedesCandidateMailInboxId' AS "earlierInboxId"
    FROM recruiting_inbox_messages current
    JOIN threads home ON home.id=current.thread_id
      AND home."spaceId"=current.space_id AND home."userId"=current.user_id
    JOIN recruiting_inbox_messages previous ON previous.thread_id=home.id
      AND previous.space_id=current.space_id AND previous.user_id=current.user_id
      AND previous.source_id=current.source_id AND previous.role_id IS NULL
      AND previous.direction='received' AND previous.message_at < current.message_at
      AND previous.email->>'providerMessageId'<>current.email->>'providerMessageId'
      AND lower(trim(COALESCE(substring(previous.email->>'sender' from '<([^<>]+)>[[:space:]]*$'),previous.email->>'sender')))
        =lower(trim(COALESCE(substring(current.email->>'sender' from '<([^<>]+)>[[:space:]]*$'),current.email->>'sender')))
    JOIN events proof ON proof."threadId"=home.id AND proof."spaceId"=home."spaceId"
      AND proof.type='thread.choice' AND proof.payload->>'answeredByUserId'=home."userId"
    JOIN messages card ON card.id=proof.payload->>'messageId' AND card."threadId"=home.id
      AND card.role='bot' AND card."runId"=proof."runId"
    CROSS JOIN LATERAL (SELECT card.blocks->((proof.payload->>'askIndex')::int) AS block) ask
    CROSS JOIN LATERAL jsonb_array_elements(ask.block->'actions') selected
    WHERE current.id=${currentInboxId} AND current.user_id=${owner.userId}
      AND current.space_id=${owner.spaceId} AND home.id=${owner.threadId}
      AND home."groupId"=${recruitingGlobalGroupId(owner)}
      AND current.role_id IS NULL AND current.direction='received'
      AND selected->>'id'=ask.block->>'answer'
      AND ask.block @> jsonb_build_object('kind','ask','status','answered','candidateMailInboxId',previous.id)
      AND (${previousInboxId ?? null}::text IS NULL OR previous.id=${previousInboxId ?? null})
    -- Only the first human answer delivered this arrival and its recruiter request.
    ORDER BY previous.message_at DESC, previous.id, proof.seq
  `;
}

export async function previousCandidateMailChoices(
  ...args: Parameters<typeof priorChoiceReceipts>
) {
  const receipts = await priorChoiceReceipts(...args);
  return receipts.map(({ inboxId, subject, roleTitle, receivedAt }) => ({
    inboxId,
    subject,
    roleTitle,
    receivedAt,
  }));
}

/** Role options are scoped to the original account-wide arrival, including when two letters wait. */
export async function candidateMailChoices(
  db: Read,
  { threadId, botId, userId, spaceId }: Owner,
  inboxId: string,
  requestId?: string | null,
  supersedesCandidateMailInboxId?: string,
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
  const earlierIds: string[] = [];
  // Each earlier receipt is for an older arrival and identifies the Main request its human reviewer shared.
  let currentInboxId = inboxId;
  let earlierInboxId = supersedesCandidateMailInboxId;
  let supersedes: Awaited<ReturnType<typeof priorChoiceReceipts>>[number] | undefined;
  while (earlierInboxId) {
    const [previous] = await priorChoiceReceipts(
      db,
      { ...owner, threadId },
      currentInboxId,
      earlierInboxId,
    );
    if (!previous)
      throw new IsolationError("The earlier role choice is unavailable for this candidate email");
    supersedes ??= previous;
    if (previous.requestId) earlierIds.unshift(previous.requestId);
    currentInboxId = previous.inboxId;
    earlierInboxId = previous.earlierInboxId ?? undefined;
  }
  const request = await recruiterRequest(db, { ...owner, botId, threadId }, earlierIds, requestId);
  return {
    inboxId,
    supersedes,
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
  supersedesCandidateMailInboxId?: string,
) {
  const { roles, email, request, supersedes } = await candidateMailChoices(
    tx,
    key,
    inboxId,
    requestId,
    supersedesCandidateMailInboxId,
  );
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
  const earlier = supersedes
    ? await tx.recruitingInboxMessage.findFirstOrThrow({
        where: {
          ...owner,
          threadId: key.threadId,
          id: supersedes.inboxId,
          sourceId: email.sourceId,
        },
        select: { email: true },
      })
    : null;
  const original =
    earlier && RecruitingCorrespondenceSchema.shape.emails.element.parse(earlier.email);
  await projectRecruitingInboxInTransaction(tx, owner, {
    roleId,
    emails: original ? [original, email] : [email],
    observedAt: new Date(),
  });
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
  const candidateCorrespondence = await bindCandidateOriginal(tx, owner, roleId, admitted.id, email,{humanSelectedRole:true});
  if (original) {
    await tx.recruitingCandidateConversationMessage.updateMany({
      where:{deliveredAt:null,withdrawnAt:null,conversation:{roleId:{not:roleId},role:owner},
        original:{...owner,sourceId:original.sourceId,direction:"received",email:{path:["providerMessageId"],equals:original.providerMessageId}}},
      data:{withdrawnAt:new Date()},
    });
    const earlierInRole = await tx.recruitingInboxMessage.findFirst({
      where: { ...owner, roleId, sourceId: original.sourceId, direction:"received",
        email:{path:["providerMessageId"],equals:original.providerMessageId} },select:{id:true},
    });
    if (earlierInRole && candidateCorrespondence) {
      const selectedPerson = await tx.recruitingCandidateConversation.findUniqueOrThrow({
        where:{id:candidateCorrespondence.conversationId},select:{candidateKey:true},
      });
      await bindCandidateOriginal(tx, owner, roleId, earlierInRole.id, original, {candidateKey:selectedPerson.candidateKey});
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
        ...(candidateCorrespondence ? {candidateCorrespondence} : {}),
        checkinReplyIds: original
          ? [email.providerMessageId!, original.providerMessageId!]
          : [email.providerMessageId!],
        text: [
          "The recruiter assigned the following candidate email to this role.",
          ...(request ? [request.wakeText] : []),
          ...(original
            ? [
                "The recruiter confirmed that the current email corrects the assignment of this earlier candidate message. Read it as context. Reply to the current message.",
                JSON.stringify({
                  sourceId: original.sourceId,
                  providerMessageId: original.providerMessageId,
                  providerThreadId: original.providerThreadId,
                  subject: original.subject,
                  from: original.sender,
                  to: original.recipients,
                  body: original.body,
                  receivedFiles: original.receivedFiles,
                }),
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
