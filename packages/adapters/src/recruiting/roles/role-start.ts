import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { extractLinksFromText, recruitingLinkedinCompanyUrl, standingClientRequirement } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { BotSectionNameConflictError, createThreadMessageInTransaction, nativeRecruiterDeliveryKey, roleSourceNonce, withTransactionRetry } from "@rakazo/db"
import { type ConversationSessionKey, appendEventInTransaction, createGroupInTransaction, lockSpaceForContentCreation } from "@rakazo/domain/conversations"
import { createBotSectionInTransaction } from "@rakazo/domain/accounts"
import { recordOpeningRequest } from "@rakazo/domain/search";
import { RECRUITING_ROLE_ACCESS, recruitingGlobalGroupId, editRecruitingRequirements, openRecruitingRoleInTransaction } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "../../executor.js";

export type RoleSource = { messageId: string; clientUrl?: string; materialMessageIds?: string[]; materialRef?: string; originalRequestId?: string | null; confirmedOriginalTerms?: boolean };
type RequestSource = Pick<RoleSource, "materialMessageIds" | "materialRef" | "originalRequestId"> & { messageId?: string | null };

/** The parts of a recruiter's own message that a new role conversation starts from. */
function recruiterBlocks(message: {
  role: string;
  botId: string | null;
  clientNonce: string | null;
  blocks: unknown;
}): MessageBlock[] | undefined {
  if (message.role !== "user" || message.botId !== null) return undefined;
  const blocks = Array.isArray(message.blocks) ? (message.blocks as MessageBlock[]) : [];
  if (!blocks.length || !blocks.every((b) => ["text", "file", "image"].includes(b.kind)))
    return undefined;
  // The global conversation's chat context does not belong to the new role.
  return blocks.map((block) =>
    block.kind === "text" ? { kind: "text" as const, text: block.text } : block,
  );
}

/** The recruiter's own messages in a conversation, newest first, with the blocks a role starts from. */
async function recruiterMessages(
  prisma: Pick<PrismaClient, "message">,
  threadId: string,
  count: number,
  /** The newest message to count from; messages written after it are left out. */
  upToId: string,
  owner?: Pick<Actor, "spaceId" | "userId">,
  selected?: Set<string>,
): Promise<{ id: string; seq: number; blocks: MessageBlock[] }[]> {
  const recent = await prisma.message.findMany({
    where: { threadId, role: "user", botId: null, thread: owner, ...(selected && { id: { in: [...selected] } }) },
    orderBy: { seq: "desc" },
    cursor: { id: upToId },
    take: selected?.size ?? 10 + count,
    select: {
      id: true,
      seq: true,
      role: true,
      botId: true,
      clientNonce: true,
      blocks: true,
      externalTranscriptFor: { select: { id: true } },
    },
  });
  const own = recent.flatMap((message) => {
    const blocks = message.externalTranscriptFor ? undefined : recruiterBlocks(message);
    return blocks ? [{ id: message.id, seq: message.seq, blocks }] : [];
  });
  const from = own.findIndex((message) => message.id === upToId);
  return from < 0 ? [] : own.slice(from, from + (selected?.size ?? count));
}

/** Resolve a unique attachment name to its immutable id, or verify an exact recruiter URL. */
function bindMaterial(messages: { blocks: MessageBlock[] }[], ref: string) {
  const matches = new Set<string>();
  for (const { blocks } of messages) {
    for (const block of blocks) {
      if (block.kind === "text" && extractLinksFromText(block.text).includes(ref) &&
          URL.canParse(ref)) matches.add(ref);
      if ((block.kind === "file" || block.kind === "image") &&
          (block.artifactId === ref || block.name === ref)) matches.add(block.artifactId);
    }
  }
  const [selected] = matches;
  if (!selected || matches.size !== 1)
    throw new Error("materialRef must identify one exact recruiter URL or attachment in this request.");
  return selected;
}

/** Exact human input, plus the original request when this input answers a card. */
export async function requestMessages(
  prisma: Pick<PrismaClient, "message">,
  threadId: string,
  request: RequestSource,
  earlierCount: number,
  owner?: Pick<Actor, "spaceId" | "userId">,
) {
  if (!request.messageId) return [];
  // Explicit material replaces a count of adjacent messages. A single missing source invalidates the selection.
  const selected = request.materialMessageIds && new Set(request.materialMessageIds);
  if (selected?.has(request.messageId)) throw new Error("The selected earlier material is unavailable.");
  selected?.add(request.messageId);
  if (request.originalRequestId) selected?.add(request.originalRequestId);
  const messages = await recruiterMessages(prisma, threadId, earlierCount + 1, request.messageId, owner, selected);
  if (selected && messages.length !== selected.size)
    throw new Error("The selected earlier material is unavailable.");
  if (!messages.length) return [];
  if (request.originalRequestId && !messages.some(({ id }) => id === request.originalRequestId)) {
    const [original] = await recruiterMessages(prisma, threadId, 1, request.originalRequestId, owner);
    if (!original || original.seq >= messages[0]!.seq) throw new Error("The original recruiter request is unavailable.");
    messages.push(original);
  }
  if (request.materialRef !== undefined) bindMaterial(messages, request.materialRef);
  return messages.sort((a, b) => b.seq - a.seq);
}

/** The human messages and attachments that belong to one delivered request. */
export async function roleRequestParts(
  prisma: Pick<PrismaClient, "message">,
  threadId: string,
  request: RequestSource & { words: string },
  earlierCount: number,
) {
  const [latest, ...previous] = await requestMessages(prisma, threadId, request, earlierCount);
  const text = (message: { blocks: MessageBlock[] }) =>
    message.blocks
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("\n")
      .trim();
  const earlier = previous.reverse();
  const attachments = [...earlier, ...(latest ? [latest] : [])].flatMap((message) =>
    message.blocks.flatMap((block) =>
      block.kind === "file" || block.kind === "image"
        ? [{ artifactId: block.artifactId, name: block.name, messageId: message.id }]
        : [],
    ),
  );
  return {
    words: latest ? text(latest) : request.words,
    earlier: earlier.map(text).filter(Boolean),
    ...(attachments.length ? { fileBlocks: [...earlier, ...(latest ? [latest] : [])].flatMap(message =>
      message.blocks.filter(block => block.kind === "file" || block.kind === "image")) } : {}),
    files: attachments.map((file) => `${file.name} (artifact ${file.artifactId})`),
    attachments,
  };
}

/** The id of the role conversation opened under a key. */
export function roleGroupId(key: string): string {
  return `role-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

/**
 * Open (or find) the role conversation for one new role (delegate_work new_role). The key is chosen under the
 * space's content lock, so roles asked for in parallel see each other. Staging 11-16: three
 * parallel calls for Java, Android and Data Engineer each found no role yet, all took the
 * message's first-role key, and only "Java" was opened while Kruit said all three were.
 *
 * The same delivered human message identifies both the role and its opening material.
 */
export async function openRoleGroup(
  prisma: Pick<PrismaClient, "$transaction">,
  input: {
    spaceId: string;
    userId: string;
    threadId: string;
    title: string;
    client?: string;
    clientUrl?: string;
    askedMessageId: string;
    /** The recruiter's input the caller has actually consumed. */
    decisionMessageId?: string;
    materialMessageIds?: string[];
    materialRef?: string;
    botIds: string[];
  },
) {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockSpaceForContentCreation(tx, input);
      const messageId = input.decisionMessageId ?? input.askedMessageId;
      const messages = await requestMessages(tx, input.threadId, {
        messageId, originalRequestId: input.askedMessageId, materialMessageIds: input.materialMessageIds,
      }, 0, { spaceId: input.spaceId, userId: input.userId });
      const asked = messages.find(m => m.id === input.askedMessageId);
      if (!asked || messages[0]?.id !== messageId)
        throw new Error("The request that opened this role is no longer in this conversation.");
      const { clientUrl } = input;
      if (clientUrl !== undefined) {
        const url = URL.parse(clientUrl);
        if (!input.client || !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
            (url.pathname !== "/" && !recruitingLinkedinCompanyUrl(clientUrl)) ||
            !messages.some(({ blocks }) => blocks.some(block =>
              block.kind === "text" && extractLinksFromText(block.text).includes(clientUrl),
            )))
          throw new Error("clientUrl must be the exact homepage or LinkedIn company page supplied by the recruiter in this request.");
      }
      // A bound brief survives a revised title. Without one, a single request can still name several roles.
      const material = input.materialRef === undefined ? undefined : bindMaterial(messages, input.materialRef);
      const prior = messages.slice(1).reverse().map(m => m.id).filter(id => id !== asked.id);
      const title = input.title.trim().toLowerCase();
      const roleKey = material
        ? JSON.stringify([asked.id, material])
        : prior.length ? JSON.stringify([asked.id, ...prior, title]) : `${asked.id}:${title}`;
      const actor = {
        spaceId: input.spaceId,
        userId: input.userId,
        email: "",
        isDeploymentOwner: false,
      };
      const name = input.title.slice(0, 120);
      const group = await createGroupInTransaction(tx, actor, {
        id: roleGroupId(roleKey),
        name,
        botIds: input.botIds,
      });
      let roleId = group.thread?.activeRecruitingRoleId ?? undefined;
      if (group.thread && !roleId) {
        // The native message counter takes this same lock when admitting a new answer.
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR NO KEY UPDATE`;
        const [revision] = await tx.$queryRaw<{ id: string }[]>`
          SELECT revised.id FROM events choice
          JOIN conversation_sessions lane ON lane."threadId" = choice."threadId"
            AND lane."botId" = choice."botId" AND lane."userId" = ${input.userId}
          JOIN session_inputs original ON original."sessionId" = lane.id
            AND original.kind = 'cardAnswer' AND original."messageId" = choice.payload->>'answerMessageId'
          JOIN session_inputs revised ON revised."sessionId" = lane.id AND revised.seq > original.seq
            AND revised.kind = 'message' AND revised.payload->>'runId' = choice."runId"
            AND revised.payload->>'answeredCardId' = choice.payload->>'messageId'
          WHERE choice."spaceId" = ${input.spaceId} AND choice."threadId" = ${input.threadId}
            AND choice.type = 'thread.choice' AND choice.payload->>'answeredByUserId' = ${input.userId}
            AND choice.payload->>'answerMessageId' = ${input.decisionMessageId ?? input.askedMessageId}
          LIMIT 1`;
        if (revision)
          throw new Error(
            "The recruiter submitted a newer answer to this card before the role opened, so the role was not opened from the earlier answer.",
          );
        roleId = (
          await openRecruitingRoleInTransaction(tx, actor, {
            threadId: group.thread.id,
            title: name,
            messageId: asked.id,
          })
        ).role.id;
      }
      // File before commit so a failed write cannot dispatch an unfiled role.
      // Do not move an existing role on replay after a recruiter chose another client.
      const section = group.sectionId
        ? await tx.botSection.findFirstOrThrow({
            where: { id: group.sectionId, userId: actor.userId, spaceId: actor.spaceId },
            select: { id: true, name: true },
          })
        : input.client && !group.thread?.activeRecruitingRoleId
          ? await createBotSectionInTransaction(tx, actor, {
              groupId: group.id,
              name: input.client,
              opening: { clientUrl },
            }).catch(error => {
              if (error instanceof BotSectionNameConflictError) return null;
              throw error;
            })
          : null;
      return {
        roleKey,
        materialRef: material,
        group: section ? { ...group, sectionId: section.id } : group,
        roleId,
        askedMessageId: asked.id,
        client: section?.name ?? null,
      };
    }),
  );
}

/**
 * Copy the recruiter's own message from the global conversation into a new role's conversation,
 * so the same words (and files) appear there as theirs. The role team is then given the work with
 * delegate_work like any other job, and its final answer returns the same way. Returns the
 * request to send, or undefined when the source is not a message the recruiter wrote.
 */
export async function copyRecruiterMessageToRole(
  deps: { prisma: ExecutorDeps["prisma"]; events: Pick<ExecutorDeps["events"], "notify"> },
  run: { spaceId: string; userId?: string; threadId: string; sourceMessageId?: string | null },
  role: {
    threadId: string;
    botId: string;
    deliveryKey: string;
    /** The role this conversation is for, named when the recruiter's words don't. */
    title?: string;
    /**
     * How many of the recruiter's messages before the latest also belong to this role, as Kruit
     * counted them. They are copied with the latest one, oldest first. Staging 11-26: after
     * Stop the recruiter wrote 「继续吧」 and the role opened with only those words, no JD.
     */
    earlierMessages?: number;
    /** The recruiter message the role was opened from; later messages are not copied. */
    askedMessageId: string;
    materialMessageIds?: string[]; materialRef?: string; originalRequestId?: string | null;
    /** Only from the native review of a plain-language role-opening confirmation. */
    confirmedOriginalTerms?: boolean;
  },
): Promise<string | undefined> {
  const own = await requestMessages(
    deps.prisma,
    run.threadId,
    { ...role, messageId: role.askedMessageId },
    role.earlierMessages ?? 0,
    run.userId ? { spaceId: run.spaceId, userId: run.userId } : undefined,
  );
  const blocks = own.reverse().flatMap((message) => message.blocks);
  if (!blocks.length) return undefined;
  // A JD sent only as a file still starts the role; its team reads the file.
  const text = blocks
    .flatMap((block) =>
      block.kind === "text" ? [block.text] : block.kind === "file" ? [block.name] : [],
    )
    .join("\n")
    .trim();
  if (!text && !blocks.some((block) => block.kind === "image")) return undefined;
  // Staging 11-16: 「没有就直接帮我建这三个」 opened three roles with the same words, so the
  // Java team asked what the other two are called and Data Engineer asked what 「三个」 means;
  // 「Java、Android、data engineer 三个」 names them all, and Java still set up all three.
  const title = role.title?.trim();
  // A delegated agent receives only what its request holds (Claude Code subagents: "include any file
  // paths ... directly in that prompt"), so the files go in by their saved ids.
  const files = blocks.flatMap((block) =>
    block.kind === "file" || block.kind === "image"
      ? [`${block.name} (artifact ${block.artifactId})`]
      : [],
  );
  const request = [
    `New role${title ? `: ${title}` : ""}. The recruiter's message above, copied from the main conversation, is the request${title ? "; any other roles it mentions have their own conversations. Act on and report only the portion assigned to this role; Kruit coordinates the other assignments" : ""}.`,
    ...(files.length ? [`Files the recruiter attached: ${files.join(", ")}.`] : []),
  ].join("\n\n");
  const clientNonce = roleSourceNonce(role.deliveryKey);
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${role.threadId} FOR NO KEY UPDATE`;
      const already = await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId: role.threadId, clientNonce } },
        select: { id: true, blocks: true },
      });
      if (already) {
        if (!Array.isArray(already.blocks) || isDeepStrictEqual(already.blocks, blocks)) return null;
        // Delivery takes this same thread lock. Its input and the history copy must stay in sync.
        const delivered = await tx.sessionInput.findFirst({
          where: { messageId: already.id, session: { threadId: role.threadId } },
          select: { id: true },
        });
        if (delivered) return null;
        // A retry can insert missing material, never silently omit a previously selected part.
        let matched = 0;
        for (const block of blocks)
          if (isDeepStrictEqual(block, already.blocks[matched])) matched++;
        if (matched !== already.blocks.length)
          throw new Error("The retry must select all earlier material already included in this request.");
        if (!role.materialMessageIds?.length) return null;
        const amended = blocks as Prisma.InputJsonValue;
        await tx.message.update({where:{id:already.id},data:{blocks:amended}});
        const event = await appendEventInTransaction(tx,{
          spaceId:run.spaceId,threadId:role.threadId,botId:role.botId,type:"thread.message.updated",
          payload:{messageId:already.id,role:"user",blocks:amended},
        });
        return {eventSeq:event.seq};
      }
      const message = await createThreadMessageInTransaction(tx, {
        threadId: role.threadId,
        role: "user",
        blocks,
        clientNonce,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: role.threadId,
        botId: role.botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "user", blocks, runIds: [], forwardedFromKruit: true,
          ...(role.confirmedOriginalTerms !== undefined && own.some((m) => m.id === role.originalRequestId) ? {
            confirmedOpening: { requestId: role.originalRequestId, answerId: role.askedMessageId, originalTermsUnchanged: role.confirmedOriginalTerms },
          } : {}),
        },
      });
      return { eventSeq: event.seq };
    }),
  );
  if (committed)
    await deps.events.notify(role.threadId, committed.eventSeq).catch((error) => {
      getLogger().error("role start realtime notification", error);
    });
  return request;
}

/** Only the verified role SDK receiving its opening request can mark its existing Kruit link.
 * Reading a role, preparing a destination and posting a source copy do not confirm delivery. */
export async function confirmRoleOpeningDelivery(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    sourceThreadId: string;
    roleThreadId: string;
    roleGroupId: string;
    sourceMessageId: string;
    deliveryId: string;
  },
) {
  const {
    spaceId, userId, botId, sourceThreadId, roleThreadId, roleGroupId, sourceMessageId, deliveryId,
  } = input;
  const sourceNonce = roleSourceNonce(nativeRecruiterDeliveryKey(sourceMessageId));
  const [link] = await tx.$queryRaw<{
    id: string;
    blocks: MessageBlock[];
    sourceNonce: string | null;
  }[]>`
    SELECT link.id, link.blocks, human."clientNonce" AS "sourceNonce"
    FROM messages link
    JOIN threads home ON home.id = link."threadId"
      AND home."spaceId" = ${spaceId} AND home."userId" = ${userId}
    JOIN messages human ON human.id = ${sourceMessageId} AND human."threadId" = home.id
      AND human.role = 'user' AND human."botId" IS NULL
    JOIN threads receiver ON receiver.id = ${roleThreadId} AND receiver."groupId" = ${roleGroupId}
      AND receiver."userId" = home."userId" AND receiver."spaceId" = home."spaceId"
    JOIN messages copied ON copied."threadId" = receiver.id AND copied.role = 'user'
      AND copied."botId" IS NULL AND copied."clientNonce" = ${sourceNonce}
    WHERE home.id = ${sourceThreadId} AND link."botId" = ${botId} AND link.role = 'bot'
      AND link."clientNonce" = ${"open-role:" + roleGroupId}
      AND NOT EXISTS (SELECT 1 FROM external_messages WHERE "threadMessageId" = human.id)
      AND link.blocks @> jsonb_build_array(jsonb_build_object(
        'kind', 'role_link', 'groupId', ${roleGroupId}::text, 'openingRequestMessageId', ${sourceMessageId}::text))
    FOR UPDATE OF link`;
  if (!link) return;
  const opening = link.blocks.find(
    (b) => b.kind === "role_link" && b.groupId === roleGroupId && b.openingRequestMessageId === sourceMessageId,
  );
  if (opening?.kind !== "role_link" || opening.assignmentDeliveryId) return;
  const delivered = {
    ...opening,
    assignmentDeliveryId: deliveryId,
    ...(link.sourceNonce ? { openedFromClientNonce: link.sourceNonce } : {}),
  };
  const blocks = link.blocks.map((block) => block === opening ? delivered : block);
  await tx.message.update({
    where: { id: link.id },
    data: { blocks: blocks as Prisma.InputJsonValue },
  });
  const event = await appendEventInTransaction(tx, {
    spaceId,
    threadId: sourceThreadId,
    botId,
    type: "thread.message.updated",
    payload: { messageId: link.id, role: "bot", blocks },
  });
  return { threadId: sourceThreadId, seq: event.seq };
}

/**
 * A role opened for a named client starts with the recruiters' standing must-have (#2346), saved
 * through the same requirement edit the role page uses, so it shows and is lifted like any other
 * (gap board S21: when the role saved it itself, it was missed 1 time in 3). Only a role still
 * at its opening version gets it: a replay or a role the recruiter already shaped is left as is.
 */
export async function holdClientStandingRequirement(
  prisma: PrismaClient,
  actor: Actor,
  role: { threadId: string; roleId: string; client: string },
) {
  const current = await prisma.recruitingRole.findFirst({
    where: { id: role.roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { revision: true, currentRevision: { select: { criteria: true } } },
  });
  if (!current || current.revision !== 1) return null;
  if (Array.isArray(current.currentRevision.criteria) && current.currentRevision.criteria.length) return null;
  return editRecruitingRequirements(prisma, actor, {
    threadId: role.threadId,
    roleId: role.roleId,
    expectedRevision: current.revision,
    add: [{ statement: standingClientRequirement(role.client), priority: "hard" }],
  }, "product");
}

type OpeningScope = ConversationSessionKey & { prisma: PrismaClient; notify?: (threadId: string, seq: number) => Promise<unknown> };

export function copyRoleSource(scope: OpeningScope, targetId: string, source: RoleSource) {
  return copyRecruiterMessageToRole(
    { prisma: scope.prisma, events: { notify: async (id, seq) => { await scope.notify?.(id, seq); } } },
    scope,
    {
      ...source,
      threadId: targetId,
      botId: scope.botId,
      deliveryKey: nativeRecruiterDeliveryKey(source.messageId),
      askedMessageId: source.messageId,
    },
  );
}

/** Persist the assignment and read back its current facts before publishing its card. */
export async function openRoleAssignment(
  scope: OpeningScope,
  label: string,
  source: RoleSource,
  client?: string,
  search?: { peopleWanted: number; notYetQuote?: string },
) {
  const { prisma, threadId, spaceId, userId } = scope;
  const actor = { spaceId, userId };
  const team = await prisma.chatGroupMember.findMany({
    where: { groupId: recruitingGlobalGroupId(actor) },
    select: { botId: true },
    orderBy: { createdAt: "asc" },
  });
  const opened = await openRoleGroup(prisma, {
    ...actor,
    threadId,
    title: label,
    client,
    clientUrl: source.clientUrl,
    askedMessageId: source.originalRequestId ?? source.messageId,
    decisionMessageId: source.messageId,
    materialMessageIds: source.materialMessageIds,
    materialRef: source.materialRef,
    botIds: team.map((b) => b.botId),
  });
  if (!opened.group.thread || !opened.roleId)
    throw new Error("The role conversation could not be opened.");
  const targetId = opened.group.thread.id;
  // Before the request reaches the role, so its first read already holds the must-have.
  if (opened.client)
    await holdClientStandingRequirement(
      prisma,
      { ...actor, email: "", isDeploymentOwner: false },
      { threadId: targetId, roleId: opened.roleId, client: opened.client },
    ).catch((error: unknown) =>
      getLogger().warn("recruiting.role.standing_requirement_skipped", { roleId: opened.roleId, error: String(error) }),
    );
  await copyRoleSource(scope, targetId, source);
  if (search)
    await recordOpeningRequest(
      prisma,
      { ...actor, roleId: opened.roleId, threadId: targetId },
      roleSourceNonce(nativeRecruiterDeliveryKey(source.messageId)),
      search.peopleWanted,
      search.notYetQuote,
    ).catch((error: unknown) =>
      getLogger().warn("recruiting.role.opening_request_skipped", { roleId: opened.roleId, error: String(error) }),
    );
  const saved = await prisma.recruitingRole.findUniqueOrThrow({
    where: { id: opened.roleId, ...actor },
    select: {
      title: true, revision: true, currentRevision: { select: { criteria: true } },
      searchRequests: { orderBy: { sourceSeq: "desc" }, take: 1, select: { target: true, stoppedAt: true } },
    },
  });
  const original = await prisma.message.findFirst({ where: { id: source.messageId, threadId, role: "user", botId: null }, select: { clientNonce: true } });
  return {
    openedFromClientNonce: original?.clientNonce,
    materialRef: opened.materialRef,
    address: `role-${opened.roleId}`,
    label: saved.title,
    revision: saved.revision,
    requirements: saved.currentRevision.criteria,
    // The read above is bound to this recruiter and space. Preserve an empty result on the wire.
    ...RECRUITING_ROLE_ACCESS,
    search: saved.searchRequests[0] ?? null,
    groupId: opened.group.id,
    threadId: targetId,
    roleId: opened.roleId,
    client: opened.client,
  };
}
