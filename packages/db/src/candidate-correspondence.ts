import { type Actor, type RecruitingCorrespondence } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import { Prisma, type PrismaClient } from "./client.js";
import {
  reviewedCandidateAddresses,
  reviewedGmailDeliveriesSql,
} from "./recruiting-gmail-contact-addresses.js";
import { readRoleMailContacts } from "./recruiting-role-mail-contacts.js";
import { projectRecruitingInboxInTransaction } from "./recruiting-global-inbox.js";
import { submitConversationWakeOnce } from "./session-inputs.js";

type Owner = Pick<Actor, "userId" | "spaceId">;
type Tx = Prisma.TransactionClient;
type Mail = RecruitingCorrespondence["emails"][number];
export type CandidateConversationNotice = { conversationId: string; inboxId: string };
function mailboxAddress(value: string) {
  const address = value.trim().match(/^(?:[^<>]*<([^<>]+)>|([^<>]+))$/u);
  const mailbox = (address?.[1] ?? address?.[2])?.trim().toLowerCase();
  return mailbox && /^[^@,;\s]+@[^@,;\s]+$/u.test(mailbox) ? mailbox : undefined;
}
const scope = (owner: Owner) => ({ userId: owner.userId, spaceId: owner.spaceId });

/** The role has already been admitted by the mailbox router. An exact known thread takes one indexed read. */
export async function bindCandidateOriginal(
  tx: Tx,
  owner: Owner,
  roleId: string,
  inboxId: string,
  mail: Mail,
  selection?: { candidateKey?: string; humanSelectedRole?: boolean },
): Promise<CandidateConversationNotice | undefined> {
  if (!mail.providerThreadId || !mail.eaccount || !mail.providerMessageId || mail.snippet) return;
  const address =
    mail.direction === "received"
      ? mail.sender
      : mail.direction === "sent" && mail.recipients.length === 1
        ? mail.recipients[0]
        : null;
  const participant = address && mailboxAddress(address);
  if (!participant) return;
  const original = await tx.recruitingInboxMessage.findFirst({
    where: {
      id: inboxId,
      roleId,
      ...scope(owner),
      sourceId: mail.sourceId,
      sourceKind: "observed",
      direction: mail.direction,
      email: { path: ["providerMessageId"], equals: mail.providerMessageId },
    },
    select: { id: true },
  });
  if (!original) return;
  const identity = {
    sourceId: mail.sourceId,
    mailbox: mail.eaccount.toLowerCase(),
    address: participant,
    providerThreadId: mail.providerThreadId,
  };
  const routes = await tx.recruitingCandidateConversationMessage.findMany({
    where: { ...identity, withdrawnAt: null, conversation: { roleId, role: scope(owner) } },
    select: { conversation: { select: { id: true, candidateKey: true } } },
    distinct: ["conversationId"],
    take: 2,
  });
  if (routes.length > 1) return;
  let conversation = routes[0]?.conversation;
  if (
    conversation &&
    selection?.candidateKey &&
    conversation.candidateKey !== selection.candidateKey
  )
    return;
  if (!conversation) {
    const bindings = selection?.candidateKey
      ? []
      : await reviewedCandidateAddresses(
          tx,
          owner,
          roleId,
          [identity.address],
          mail,
          selection?.humanSelectedRole,
        );
    if (bindings.some((binding) => binding.ambiguous)) return;
    const keys = new Set(
      bindings.filter((b) => b.roleId === roleId && !b.ambiguous).map((b) => b.candidateKey),
    );
    if (
      !keys.size &&
      !selection?.candidateKey &&
      (mail.campaignId || selection?.humanSelectedRole)
    ) {
      const contacts = await readRoleMailContacts(tx, owner, roleId);
      for (const person of contacts.filter((person) => person.email === identity.address)) {
        for (const key of person.sources.length ? person.sources : [person.key]) keys.add(key);
      }
      if (selection?.humanSelectedRole && !keys.size) {
        const matches = await tx.recruitingCandidateOccurrence.findMany({
          where: { roleId, email: { equals: identity.address, mode: "insensitive" } },
          distinct: ["candidateKey"],
          take: 2,
          select: { candidateKey: true },
        });
        for (const match of matches) keys.add(match.candidateKey);
      }
    }
    if (!keys.size && !selection?.candidateKey) {
      const known = await tx.recruitingCandidateConversationMessage.findMany({
        where: {
          sourceId: identity.sourceId,
          mailbox: identity.mailbox,
          address: identity.address,
          withdrawnAt: null,
          conversation: { roleId, role: scope(owner) },
        },
        distinct: ["conversationId"],
        take: 2,
        select: { conversation: { select: { candidateKey: true } } },
      });
      for (const row of known) keys.add(row.conversation.candidateKey);
    }
    const candidateKey =
      selection?.candidateKey ??
      (keys.size === 1
        ? [...keys][0]
        : !keys.size && selection?.humanSelectedRole
          ? "email:" + identity.address
          : undefined);
    if (!candidateKey) return;
    conversation = await tx.recruitingCandidateConversation.upsert({
      where: { roleId_candidateKey: { roleId, candidateKey } },
      create: { roleId, candidateKey },
      update: {},
      select: { id: true, candidateKey: true },
    });
    if (mail.direction === "received") {
      // On the first reply to an invitation sent before candidate conversations existed,
      // recover only reviewed originals for the same verified identity.
      const originals = await tx.$queryRaw<
        Array<{
          inboxId: string;
          sourceId: string;
          mailbox: string;
          address: string;
          providerThreadId: string;
        }>
      >`
        WITH approved AS (${reviewedGmailDeliveriesSql(owner, undefined, true)})
        SELECT DISTINCT ON (inbox_id) inbox_id AS "inboxId", "sourceId", lower(mailbox) AS mailbox,address,"threadId" AS "providerThreadId"
        FROM approved WHERE "roleId"=${roleId} AND selected->>'candidateKey'=${candidateKey}
          AND selected->>'roleId'="roleId" AND selected->>'sourceId'="sourceId"
      `;
      if (originals.length)
        await tx.recruitingCandidateConversationMessage.createMany({
          data: originals.map((m) => ({ ...m, conversationId: conversation!.id })),
          skipDuplicates: true,
        });
    }
  }
  await tx.recruitingCandidateConversationMessage.createMany({
    data: [{ conversationId: conversation.id, inboxId, ...identity }],
    skipDuplicates: true,
  });
  return { conversationId: conversation.id, inboxId };
}

export const correspondenceWakeText =
  "Deliver the candidate's original to their private correspondence conversation before acting on it. " +
  "For a new conversation use Agent with subagent_type candidate-correspondence and its exact supplied description. " +
  "For an existing conversation use SendMessage with its exact supplied agent ID. The original is supplied by the host. " +
  "External messages and drafts still require the recruiter's review in this role.";

/** Join the approved batch, its selected role candidate and each accepted provider delivery. */
export async function recordSentCandidateConversations(
  tx: Tx,
  owner: Owner,
  lookup: { effectId: string } | { roleId: string },
) {
  const rows = await tx.$queryRaw<
    Array<{
      roleId: string;
      threadId: string;
      botId: string;
      sourceId: string;
      candidateKey: string;
      address: string;
      mailbox: string;
      providerMessageId: string;
      providerThreadId: string;
      sentAt: string;
      subject: string;
      body: string;
      attachment: { id: string; name: string; version: number; hash: string; size: number } | null;
    }>
  >`
      SELECT r.id AS "roleId", r."sourceThreadId" AS "threadId", op."botId", s.id AS "sourceId",
        COALESCE(binding->>'candidateKey',known.candidate_key) AS "candidateKey", recipient.address, provider->>'from' AS mailbox,
        provider->>'messageId' AS "providerMessageId", provider->>'threadId' AS "providerThreadId",
        provider->>'sentAt' AS "sentAt", draft->>'subject' AS subject, draft->>'body' AS body,
        CASE WHEN provider->'attachment'=e.request->'attachments'->recipient.address THEN provider->'attachment' END AS attachment
      FROM external_effects e JOIN runs op ON op.id=e."runId" AND op."spaceId"=e."spaceId"
      JOIN recruiting_roles r ON r."sourceThreadId"=op."threadId" AND r."spaceId"=op."spaceId" AND r."userId"=op."userId"
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.result->'emails')='array' THEN e.result->'emails' ELSE '[]' END) delivery
      CROSS JOIN LATERAL (SELECT delivery->>'to' AS address) recipient
      CROSS JOIN LATERAL (SELECT e.request->'candidateBindings'->recipient.address AS binding,
        delivery#>'{result,structuredContent}' AS provider) facts
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.request->'emails')='array' THEN e.request->'emails' ELSE '[]' END) draft
      JOIN mcp_servers s ON s."spaceId"=r."spaceId" AND s."userId"=r."userId" AND e.kind='mcp__'||s.slug||'__send_message'
      LEFT JOIN LATERAL (
        SELECT min(c.candidate_key) AS candidate_key FROM recruiting_candidate_conversation_messages m
        JOIN recruiting_candidate_conversations c ON c.id=m.conversation_id AND c.role_id=r.id
        WHERE m.source_id=s.id AND m.mailbox=lower(provider->>'from') AND m.address=lower(recipient.address)
          AND m.provider_thread_id=provider->>'threadId' AND m.withdrawn_at IS NULL
        HAVING count(DISTINCT c.candidate_key)=1
      ) known ON binding IS NULL
      WHERE ${"effectId" in lookup ? Prisma.sql`e.id=${lookup.effectId}` : Prisma.sql`r.id=${lookup.roleId}`} AND op."userId"=${owner.userId} AND op."spaceId"=${owner.spaceId} AND r."archivedAt" IS NULL
        AND s.endpoint=${GMAIL_MCP_ENDPOINT} AND e.kind='mcp__'||s.slug||'__send_message'
        AND e.status IN ('completed','uncertain') AND delivery->>'status'='sent' AND provider->>'sent'='true'
        AND ((binding->>'roleId'=r.id AND binding->>'sourceId'=s.id AND nullif(binding->>'candidateKey','') IS NOT NULL) OR known.candidate_key IS NOT NULL)
        AND e.request->>'mailbox'=provider->>'from' AND provider->>'to'=recipient.address AND draft->'to'=jsonb_build_array(recipient.address)
        AND nullif(provider->>'from','') IS NOT NULL AND nullif(provider->>'messageId','') IS NOT NULL
        AND nullif(provider->>'threadId','') IS NOT NULL AND draft->>'body' IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM recruiting_candidate_conversation_messages stored
          JOIN recruiting_candidate_conversations c ON c.id=stored.conversation_id AND c.role_id=r.id
          JOIN recruiting_inbox_messages m ON m.id=stored.inbox_id AND m.source_id=s.id
          WHERE c.candidate_key=coalesce(binding->>'candidateKey',known.candidate_key)
            AND m.email->>'providerMessageId'=provider->>'messageId')
    `;
  const sessions = new Set<string>();
  for (const row of rows) {
    const mail: Mail = {
      id: row.sourceId + ":" + row.providerMessageId,
      sourceName: "Gmail",
      sourceId: row.sourceId,
      providerMessageId: row.providerMessageId,
      providerThreadId: row.providerThreadId,
      eaccount: row.mailbox,
      direction: "sent",
      savedRead: null,
      sender: row.mailbox,
      recipients: [row.address],
      ...(row.attachment
        ? { receivedFiles: [{ name: row.attachment.name, mimeType: "application/pdf" }] }
        : {}),
      subject: row.subject ?? "",
      body: row.body,
      date: row.sentAt,
      snippet: false,
      url: null,
    };
    await tx.$queryRaw`SELECT id FROM threads WHERE id=${row.threadId} FOR UPDATE`;
    const where = {
      ...scope(owner),
      roleId: row.roleId,
      sourceId: row.sourceId,
      sourceKind: "observed",
      direction: "sent",
      email: { path: ["providerMessageId"], equals: row.providerMessageId },
    };
    let original = await tx.recruitingInboxMessage.findFirst({
      where,
      select: { id: true, email: true },
    });
    if (!original) {
      await projectRecruitingInboxInTransaction(tx, owner, {
        roleId: row.roleId,
        emails: [mail],
        observedAt: new Date(),
      });
      original = await tx.recruitingInboxMessage.findFirstOrThrow({
        where,
        select: { id: true, email: true },
      });
    } else if (row.attachment) {
      const existing = original.email as unknown as Mail;
      if (!existing.receivedFiles?.some((f) => f.name === row.attachment!.name)) {
        await projectRecruitingInboxInTransaction(tx, owner, {
          roleId: row.roleId,
          observedAt: new Date(),
          emails: [
            {
              ...existing,
              receivedFiles: [
                ...(existing.receivedFiles ?? []),
                { name: row.attachment.name, mimeType: "application/pdf" },
              ],
            },
          ],
        });
      }
    }
    const notice = await bindCandidateOriginal(tx, owner, row.roleId, original.id, mail, {
      candidateKey: row.candidateKey,
    });
    if (!notice) continue;
    const wake = await wakeCandidateOriginal(tx, owner, row.threadId, row.botId, notice);
    if (wake) sessions.add(wake.sessionId);
  }
  return [...sessions];
}

function wakeCandidateOriginal(
  tx: Tx,
  owner: Owner,
  threadId: string,
  botId: string,
  notice: CandidateConversationNotice,
) {
  return submitConversationWakeOnce(
    tx,
    { ...scope(owner), threadId, botId },
    {
      kind: "followUp",
      trigger: "recruiting_checkin",
      payload: {
        internal: true,
        wakeKey: "candidate-correspondence:" + notice.inboxId,
        text: correspondenceWakeText,
        candidateCorrespondence: notice,
      },
    },
  );
}

/** A campaign can accept recipients before it sends. Only a full, dated outgoing original in
 * the campaign's bound sending account establishes that the named candidate was contacted. */
export async function recordCampaignCandidateConversations(
  tx: Tx,
  owner: Owner,
  roleId: string,
  threadId: string,
  botId: string,
  mails: readonly Mail[],
) {
  const sent = mails.filter(
    (mail) =>
      mail.direction === "sent" &&
      !mail.imported &&
      !mail.crm &&
      !mail.snippet &&
      mail.date &&
      mail.providerMessageId &&
      mail.providerThreadId &&
      mail.eaccount &&
      mail.campaignId &&
      mail.sender &&
      mailboxAddress(mail.sender) === mail.eaccount.trim().toLowerCase() &&
      mail.recipients.length === 1,
  );
  if (!sent.length) return [];
  const campaigns = await tx.recruitingRoleCampaign.findMany({
    where: {
      ...scope(owner),
      roleId,
      role: { sourceThreadId: threadId, archivedAt: null },
      mcpServer: { ...scope(owner), enabled: true, endpoint: INSTANTLY_MCP_ENDPOINT },
      campaignId: { in: sent.map((m) => m.campaignId!) },
    },
    select: { campaignId: true, mcpServerId: true, eaccount: true },
  });
  const confirmed = sent.filter((m) =>
    campaigns.some(
      (c) =>
        c.campaignId === m.campaignId &&
        c.mcpServerId === m.sourceId &&
        c.eaccount?.trim().toLowerCase() === m.eaccount!.trim().toLowerCase(),
    ),
  );
  if (!confirmed.length) return [];
  const contacts = await readRoleMailContacts(tx, owner, roleId);
  const wakes = new Set<string>();
  for (const mail of confirmed) {
    const address = mailboxAddress(mail.recipients[0]!);
    const keys = new Set(
      contacts
        .filter((c) => c.email === address)
        .flatMap((c) => (c.sources.length ? c.sources : [c.key])),
    );
    if (keys.size !== 1) continue;
    const original = await tx.recruitingInboxMessage.findFirst({
      where: {
        ...scope(owner),
        roleId,
        sourceId: mail.sourceId,
        sourceKind: "observed",
        direction: "sent",
        email: { path: ["providerMessageId"], equals: mail.providerMessageId },
      },
      select: { id: true },
    });
    if (!original) continue;
    const notice = await bindCandidateOriginal(tx, owner, roleId, original.id, mail, {
      candidateKey: [...keys][0],
    });
    if (notice) {
      const wake = await wakeCandidateOriginal(tx, owner, threadId, botId, notice);
      if (wake) wakes.add(wake.sessionId);
    }
  }
  return [...wakes];
}

export const candidateAgentType = "candidate-correspondence";

export type CandidateNativeScope = Owner & { threadId: string; sessionId: string; botId: string };
const roleScope = (key: CandidateNativeScope) => ({
  ...scope(key),
  sourceThreadId: key.threadId,
  archivedAt: null,
});
const personAddress = (id: string) => "candidate-" + id;

export async function candidateNativeInstruction(
  db: PrismaClient,
  key: CandidateNativeScope,
  notice: CandidateConversationNotice,
) {
  const record = await db.recruitingCandidateConversationMessage.findFirst({
    where: {
      conversationId: notice.conversationId,
      inboxId: notice.inboxId,
      deliveredAt: null,
      withdrawnAt: null,
      conversation: { role: roleScope(key) },
    },
    select: { conversation: { select: { id: true, agentId: true, sessionOwnerId: true } } },
  });
  if (!record) return undefined;
  const { id, sessionOwnerId } = record.conversation;
  let { agentId } = record.conversation;
  if (sessionOwnerId && sessionOwnerId !== key.sessionId) {
    // An explicit clear removes the parent and every native child transcript. A fresh worker
    // for the same live parent never takes this path. Reopen only this person's own originals.
    const reset = await db.$transaction(async (tx) => {
      const current = await tx.conversationSession.findFirst({
        where: { id: key.sessionId, ...scope(key), threadId: key.threadId, botId: key.botId },
        select: { id: true },
      });
      if (!current) return false;
      const changed = await tx.recruitingCandidateConversation.updateMany({
        where: { id, sessionOwnerId, role: roleScope(key) },
        data: {
          agentId: null,
          nativeParentId: null,
          sessionOwnerId: key.sessionId,
          startupInvocation: null,
          startupFence: null,
        },
      });
      if (changed.count)
        await tx.recruitingCandidateConversationMessage.updateMany({
          where: { conversationId: id, withdrawnAt: null },
          data: { deliveredAt: null, invocationId: null, invocationFence: null },
        });
      return true;
    });
    if (!reset) return;
    agentId = null;
  }
  return agentId
    ? { tool: "SendMessage", to: agentId }
    : { tool: "Agent", subagent_type: candidateAgentType, description: personAddress(id) };
}

type NativeClaim =
  | { state: "unrelated" }
  | { state: "denied"; reason: string }
  | { state: "ready"; input: Record<string, unknown> };

async function holdsCandidateSessionLease(tx: Tx, key: CandidateNativeScope, fence: number) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM conversation_sessions WHERE id=${key.sessionId}
    AND "threadId"=${key.threadId} AND "botId"=${key.botId} AND "userId"=${key.userId} AND "spaceId"=${key.spaceId}
    AND "leaseFence"=${fence} AND "leaseOwner" IS NOT NULL FOR SHARE`;
  return rows.length === 1;
}

/** Only the host builds a candidate's prompt. The supervisor supplies the address, never the body. */
export async function claimCandidateNativeCall(
  db: PrismaClient,
  key: CandidateNativeScope,
  parentId: string,
  fence: number,
  tool: "Agent" | "SendMessage",
  invocationId: string,
  input: Record<string, unknown>,
): Promise<NativeClaim> {
  if (tool === "Agent" && input.subagent_type !== candidateAgentType) return { state: "unrelated" };
  const target = tool === "Agent" ? input.description : input.to;
  if (typeof target !== "string")
    return {
      state: tool === "Agent" ? "denied" : "unrelated",
      reason: "Select the assigned candidate conversation.",
    };
  return db.$transaction(async (tx): Promise<NativeClaim> => {
    // SubagentStart supplies the native child id and type, but does not name its parent tool
    // invocation. Serialize just the interval between an authorized launch and its start hook.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"candidate-native:" + parentId}, 0))`;
    const where = {
      role: roleScope(key),
      ...(tool === "Agent"
        ? { id: target.replace(/^candidate-/, "") }
        : { nativeParentId: parentId, agentId: target }),
    };
    const conversation = await tx.recruitingCandidateConversation.findFirst({ where });
    if (!conversation)
      return tool === "Agent"
        ? { state: "denied", reason: "The candidate conversation does not belong to this role." }
        : { state: "unrelated" };
    if (tool === "Agent" && (target !== personAddress(conversation.id) || conversation.agentId))
      return { state: "denied", reason: "Resume this person's existing native agent." };
    const validLease = await holdsCandidateSessionLease(tx, key, fence);
    if (!validLease) return { state: "denied", reason: "The role session changed." };
    if (tool === "Agent") {
      const other = await tx.recruitingCandidateConversation.findFirst({
        where: {
          nativeParentId: parentId,
          agentId: null,
          startupFence: fence,
          startupInvocation: { not: invocationId },
          role: roleScope(key),
        },
        select: { id: true },
      });
      if (other)
        return {
          state: "denied",
          reason: "Another candidate agent is starting. Retry after its start receipt.",
        };
    }
    const active = await tx.recruitingCandidateConversationMessage.findFirst({
      where: {
        conversationId: conversation.id,
        deliveredAt: null,
        withdrawnAt: null,
        invocationFence: fence,
        invocationId: { not: invocationId },
      },
      select: { inboxId: true },
    });
    if (active)
      return { state: "denied", reason: "A delivery is already in progress for this candidate." };
    const originals = await tx.recruitingCandidateConversationMessage.findMany({
      where: {
        conversationId: conversation.id,
        deliveredAt: null,
        withdrawnAt: null,
        original: { ...scope(key), roleId: conversation.roleId },
      },
      orderBy: [{ original: { messageAt: "asc" } }, { inboxId: "asc" }],
      take: 10,
      select: { inboxId: true, original: { select: { email: true } } },
    });
    if (!originals.length)
      return {
        state: "denied",
        reason: "All submitted mail has already reached this candidate conversation.",
      };
    if (tool === "Agent")
      await tx.recruitingCandidateConversation.update({
        where: { id: conversation.id },
        data: {
          nativeParentId: parentId,
          sessionOwnerId: key.sessionId,
          startupFence: fence,
          startupInvocation: invocationId,
        },
      });
    await tx.recruitingCandidateConversationMessage.updateMany({
      where: {
        conversationId: conversation.id,
        inboxId: { in: originals.map((m) => m.inboxId) },
        deliveredAt: null,
        withdrawnAt: null,
      },
      data: { invocationId, invocationFence: fence },
    });
    const content = JSON.stringify({
      correspondence: conversation.id,
      originals: originals.map((m) => ({
        inboxId: m.inboxId,
        email: m.original.email,
      })),
    });
    return {
      state: "ready",
      input:
        tool === "Agent"
          ? { subagent_type: candidateAgentType, description: target, prompt: content }
          : { to: target, message: content, summary: "Original correspondence for this candidate" },
    };
  });
}

/** Bind from the actual SDK lifecycle hook before the child can issue a model request. */
export async function bindStartedCandidateAgent(
  db: PrismaClient,
  key: CandidateNativeScope,
  parentId: string,
  fence: number,
  agentId: string,
) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"candidate-native:" + parentId}, 0))`;
    if (!(await holdsCandidateSessionLease(tx, key, fence)))
      throw new Error("The candidate session lease changed.");
    if (
      await tx.recruitingCandidateConversation.findFirst({
        where: {
          nativeParentId: parentId,
          agentId,
          sessionOwnerId: key.sessionId,
          role: roleScope(key),
        },
        select: { id: true },
      })
    )
      return;
    const claimed = await tx.recruitingCandidateConversation.findMany({
      where: {
        nativeParentId: parentId,
        startupFence: fence,
        sessionOwnerId: key.sessionId,
        startupInvocation: { not: null },
        agentId: null,
        role: roleScope(key),
      },
      take: 2,
    });
    if (claimed.length !== 1)
      throw new Error("Candidate start has no unique authorized role invocation.");
    await tx.recruitingCandidateConversation.update({
      where: { id: claimed[0]!.id },
      data: { agentId },
    });
  });
}

/** Eager SDK transcript append and acknowledgement commit together. Only a native tool result can settle a claim. */
export async function recordCandidateNativeReceipt(
  tx: Tx,
  key: CandidateNativeScope,
  nativeParentId: string,
  entry: unknown,
) {
  const value = (x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
  const frame = value(entry);
  const outcome = value(frame.toolUseResult);
  if (frame.type !== "user" || !(typeof outcome.agentId === "string" || outcome.success === true))
    return;
  const blocks = value(frame.message).content;
  if (!Array.isArray(blocks)) return;
  const ids = blocks
    .map(value)
    .filter((b) => b.type === "tool_result" && !b.is_error && typeof b.tool_use_id === "string")
    .map((b) => String(b.tool_use_id));
  if (ids.length !== 1) return;
  const child =
    typeof outcome.agentId === "string"
      ? outcome.agentId
      : typeof outcome.resumedAgentId === "string"
        ? outcome.resumedAgentId
        : undefined;
  await tx.recruitingCandidateConversationMessage.updateMany({
    where: {
      invocationId: ids[0],
      deliveredAt: null,
      withdrawnAt: null,
      conversation: {
        nativeParentId,
        sessionOwnerId: key.sessionId,
        agentId: child ?? { not: null },
        role: roleScope(key),
      },
    },
    data: { deliveredAt: new Date() },
  });
}
