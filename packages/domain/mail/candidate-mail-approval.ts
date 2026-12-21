import { MailReplySchema, MessageBlock } from "@rakazo/contracts";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import { appendEventInTransaction, publishNextQueuedApproval } from "../conversations/events.js";
import { submitConversationInput } from "../conversations/session-inputs.js";
import { IsolationError, type Prisma } from "@rakazo/db";

type Scope = { spaceId: string; userId: string; roleId: string | null };

export const candidateMailDispatchLock = (scope: Pick<Scope, "userId" | "spaceId">) => [
  "candidate-mail",
  scope.spaceId,
  scope.userId,
];

export class CandidateMailReviewPending extends Error {
  constructor() {
    super("A recipient has a new message awaiting review. This approval remains open.");
  }
}

function approvedReply(shown: unknown) {
  return MailReplySchema.safeParse(
    (shown as { mailReplyApproval?: unknown } | null)?.mailReplyApproval,
  ).data;
}

export function approvedMailRecipients(shown: unknown, request?: unknown): string[] {
  const evidence = shown as {
    standaloneCalendarGuests?: string[];
    calendarUpdateGuests?: string[];
    gmailSend?: boolean;
    gmailReplyHeaders?: { replyThreadId?: string };
    instantlyActivationShown?: { recipients?: { email: string }[] };
  } | null;
  const reply = approvedReply(shown);
  let recipients = reply
    ? [...reply.to, ...reply.cc, ...reply.bcc]
    : evidence?.standaloneCalendarGuests ?? evidence?.calendarUpdateGuests ??
      (evidence?.instantlyActivationShown?.recipients ?? []).map((person) => person.email);
  if (evidence?.gmailSend || evidence?.gmailReplyHeaders) {
    const args =
      boundDirectApprovalDetails(request, "__rakazoCatalogTool")?.args ??
      catalogApprovalDetails(request, "__rakazoCatalogTool")?.args ??
      (request as Record<string, unknown> | null);
    if (
      args &&
      (evidence.gmailSend ||
        (typeof args.replyThreadId === "string" &&
          args.replyThreadId === evidence.gmailReplyHeaders?.replyThreadId))
    ) {
      const messages: unknown[] = Array.isArray(args.emails) ? args.emails : [args];
      recipients = messages.flatMap((email) => {
        const to = (email as { to?: unknown } | null)?.to;
        return Array.isArray(to)
          ? to.filter((value): value is string => typeof value === "string")
          : [];
      });
    }
  }
  return [
    ...new Set(
      recipients.map((header) =>
        (header.match(/<([^<>]+)>\s*$/)?.[1] ?? header).trim().toLowerCase(),
      ),
    ),
  ];
}

/** Close only approvals whose entire recipient list is stopped. A partially eligible batch retains
 * its reviewed audience and the per-recipient dispatch check. Caller holds the contact dispatch lock. */
export async function cancelStoppedMailApprovals(
  tx: Prisma.TransactionClient, scope: Scope, email: string, stopReceiptId: string, removedKeys?: readonly string[],
) {
  const candidates = await tx.externalEffect.findMany({
    where: { spaceId: scope.spaceId, status: "intended",
      run: { userId: scope.userId, spaceId: scope.spaceId,
        ...(scope.roleId ? { thread: { activeRecruitingRoleId: scope.roleId } } : {}) },
      OR: [{ kind: { endsWith: "__send_message" } }, { kind: { endsWith: "__reply_to_email" } }, { kind: { endsWith: "__activate_campaign" } }] },
    select: { id: true, result: true, request: true, run: { select: { id: true, threadId: true, botId: true, trigger: true } } },
    orderBy: [{ run: { threadId: "asc" } }, { id: "asc" }],
  });
  const target = email.trim().toLowerCase();
  const matched = candidates.filter((effect) => {
    const queued = (effect.result as { queuedApproval?: { evidence?: unknown } } | null)?.queuedApproval;
    const recipients = approvedMailRecipients(queued?.evidence ?? effect.result, effect.request);
    if (!recipients.includes(target)) return false;
    // A role removal follows the person reviewed on a Gmail card. An address stop applies to the address itself.
    const reviewed = (effect.request as {
      candidateBindings?: Record<string, { roleId: string; candidateKey: string }>;
    } | null)?.candidateBindings?.[target];
    if (removedKeys && reviewed && (reviewed.roleId !== scope.roleId || !removedKeys.includes(reviewed.candidateKey)))
      throw new IsolationError("Another candidate is bound to this recipient.");
    return recipients.length === 1;
  });
  const closed: string[] = [];
  const advances = new Map<string, (typeof matched)[number]["run"]>();
  for (const { id, run } of matched) {
    await tx.$queryRaw`SELECT id FROM threads WHERE id=${run.threadId} FOR NO KEY UPDATE`;
    const changed = await tx.externalEffect.updateMany({ where: { id, status: "intended" }, data: { status: "cancelled" } });
    if (!changed.count) continue;
    closed.push(id);
    const messages = await tx.message.findMany({ where: { threadId: run.threadId, runId: run.id,
      role: "bot", blocks: { array_contains: [{ approvalEffectId: id }] } }, select: { id: true, blocks: true } });
    for (const message of messages) {
      const saved = MessageBlock.array().parse(message.blocks);
      const ask = saved.find(b => b.kind === "ask" && b.status === "pending" && b.approvalEffectId === id);
      if (ask?.kind !== "ask") continue;
      const blocks = saved.map(b => b === ask ? { ...ask, status: "expired" as const,
        ...(ask.mailReply ? { mailReply: { ...ask.mailReply, status: "discarded" as const } } : {}) } : b);
      await tx.message.update({ where: { id: message.id }, data: { blocks } });
      await appendEventInTransaction(tx, { spaceId: scope.spaceId, threadId: run.threadId, botId: run.botId,
        type: "thread.message.updated", runId: run.id, allowCancelledRun: true,
        payload: { messageId: message.id, role: "bot", blocks } });
      await submitConversationInput(tx, { spaceId: scope.spaceId, userId: scope.userId, threadId: run.threadId, botId: run.botId }, {
        kind: "cardAnswer", trigger: run.trigger, payload: { effectId: id, approved: false, cancellationShownOnCard: true, stopReceiptId,
          runId: run.id, ...(ask.toolCallId ? { toolCallId: ask.toolCallId } : {}),
          text: "Outreach was stopped for this recipient. This approval expired without sending." },
      });
      advances.set(run.id, run);
    }
  }
  for (const run of advances.values())
    await publishNextQueuedApproval(tx, { ...run, runId: run.id, spaceId: scope.spaceId });
  return closed;
}

/** Role mail remains private. Only a recruiter's explicit correction of a previously
 * assigned message can supersede its old role and unblock a reply to that correction. */
export async function candidateMailSinceApproval(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: Scope,
  recipients: string[],
  createdAt: Date,
  shown?: unknown,
): Promise<"renew" | "wait" | undefined> {
  if (!recipients.length) return undefined;
  const anchor = approvedReply(shown)?.inReplyTo;
  const [matches] = await tx.$queryRaw<{ changed: boolean | null; waiting: boolean | null }[]>`
    WITH received AS (
      SELECT email.role_id, email.id AS inbox_id, email.source_id,
             email.email->>'providerMessageId' AS provider_id, s."threadId" AS thread_id,
             (i."createdAt" AT TIME ZONE current_setting('TimeZone')) >=
               (${createdAt}::timestamp AT TIME ZONE 'UTC') AS newer,
             r.status IS DISTINCT FROM 'completed' AND NOT EXISTS (
               SELECT 1 FROM external_effects disposition
               JOIN runs reviewer ON reviewer.id=disposition."runId"
                 AND reviewer."threadId"=s."threadId" AND reviewer."userId"=s."userId"
                 AND reviewer."spaceId"=s."spaceId"
               WHERE disposition."spaceId"=s."spaceId" AND disposition.status='completed'
                 AND disposition.kind='recruiting_mail_disposition'
                 AND disposition."idempotencyKey"='["recruiting_mail_disposition",' || to_json(email.id)::text || ']'
                 AND disposition.result->>'sourceId'=email.source_id
                 AND disposition.result->>'providerMessageId'=email.email->>'providerMessageId'
                 AND disposition.result->>'outcome' IN ('archived','no_new_material')
             ) AS pending,
             EXISTS (SELECT 1 FROM jsonb_array_elements(
               COALESCE(i.payload->'candidateMailChoice'->'roles', '[]'::jsonb)) role
               WHERE role->>'id'=${scope.roleId}) AS offered,
             email.role_id IS NULL AND NOT EXISTS (
               SELECT 1 FROM recruiting_inbox_messages assigned
               WHERE assigned.user_id=email.user_id AND assigned.space_id=email.space_id
                 AND assigned.source_id=email.source_id AND assigned.role_id IS NOT NULL
                 AND assigned.origin_key=email.origin_key) AS unassigned
      FROM conversation_sessions s JOIN session_inputs i ON i."sessionId"=s.id
      JOIN recruiting_inbox_messages email ON i.payload->>'wakeKey'='inbound-mail:' || email.id
      LEFT JOIN runs r ON r.id=i."operationId" AND r."threadId"=s."threadId"
        AND r."spaceId"=s."spaceId" AND r."userId"=s."userId"
      WHERE s."userId"=${scope.userId} AND s."spaceId"=${scope.spaceId}
        AND email.user_id=s."userId" AND email.space_id=s."spaceId" AND email.direction='received'
        AND i.kind='followUp' AND i.trigger='recruiting_checkin'
        AND lower(trim(COALESCE(substring(email.email->>'sender' from '<([^<>]+)>[[:space:]]*$'),
              email.email->>'sender'))) = ANY(${recipients}::text[])
    ), corrections AS (
      SELECT current.source_id, current.provider_id AS correction_id, previous.provider_id AS original_id,
             current.newer, former.role_id AS original_role, card->>'answer' AS chosen_role
      FROM received current
      JOIN events press ON press."threadId"=current.thread_id AND press."spaceId"=${scope.spaceId}
        AND press.type='thread.choice' AND press.payload->>'answeredByUserId'=${scope.userId}
      JOIN messages m ON m.id=press.payload->>'messageId' AND m."runId"=press."runId"
        AND m."threadId"=current.thread_id AND m.role='bot'
      CROSS JOIN LATERAL (SELECT m.blocks->((press.payload->>'askIndex')::int) AS card) shown_choice
      JOIN received previous ON previous.inbox_id=card->>'supersedesCandidateMailInboxId'
        AND previous.role_id IS NULL AND previous.thread_id=current.thread_id AND previous.source_id=current.source_id
      JOIN received former ON former.role_id IS NOT NULL AND former.source_id=previous.source_id
        AND former.provider_id=previous.provider_id
      WHERE current.role_id IS NULL
        AND card->>'kind'='ask' AND card->>'status'='answered'
        AND card->>'candidateMailInboxId'=current.inbox_id AND card->>'answer' IS NOT NULL
    )
    SELECT EXISTS (SELECT 1 FROM corrections
             WHERE original_role=${scope.roleId} AND chosen_role IS DISTINCT FROM original_role
               AND (newer OR (source_id=${anchor?.sourceId ?? null} AND original_id=${anchor?.emailId ?? null})))
           OR bool_or(newer AND ((role_id IS NOT NULL AND role_id=${scope.roleId})
             OR (unassigned AND (offered OR ${scope.roleId}::text IS NULL)))) AS changed,
           bool_or(pending AND role_id IS NOT NULL AND role_id IS DISTINCT FROM ${scope.roleId}
             AND NOT EXISTS (SELECT 1 FROM corrections c
               WHERE c.chosen_role=${scope.roleId} AND c.original_role=received.role_id
                 AND c.source_id=${anchor?.sourceId ?? null} AND c.correction_id=${anchor?.emailId ?? null}
                 AND c.source_id=received.source_id AND c.original_id=received.provider_id)) AS waiting
    FROM received
  `;
  if (matches?.changed) return "renew";
  if (matches?.waiting) return "wait";
  return undefined;
}
