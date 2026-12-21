import { createHash } from "node:crypto";
import type { Actor, JsonValue, MailReply, MailReplySendAnswer, ThreadMessage } from "@rakazo/contracts";
import {
  inboxThreadKey,
  inboxMessagePath,
  MailReplyErrorCodeSchema,
  MailReplySchema,
  MailReplySendAnswerSchema,
  MessageBlock as MessageBlockSchema,
} from "@rakazo/contracts";
import {
  boundDirectApprovalDetails,
  boundDirectApprovalRequest,
  catalogApprovalDetails,
  catalogApprovalRequest,
  GMAIL_MCP_ENDPOINT,
} from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { appendEventInTransaction } from "../conversations/events.js";
import { originalRecruiterMessageId } from "@rakazo/db";
import { recruitingGlobalGroupId } from "../roles/recruiting-bootstrap.js";
import { projectRecruitingInboxInTransaction } from "./recruiting-global-inbox.js";
import { gmailDelivery } from "./recruiting-gmail-send-records.js";
import { readGmailOriginals } from "./recruiting-gmail-original.js";
import { IsolationError } from "@rakazo/db";

/** A resumed Gmail send keeps its original sender or thread. An intended outreach
 * reply carries the full reviewed card for reply history and duplicate checks. */
export async function recordBatchRecipientEvidence(
  prisma: Pick<PrismaClient, "externalEffect">,
  effectId: string,
  reviewed:
    | { mailReply: JsonValue }
    | {
        mailbox?: string;
        replyThreadId?: string;
        headers?: Prisma.InputJsonObject;
        attachment?: Prisma.InputJsonObject;
      },
) {
  const reply = "mailReply" in reviewed;
  let result: Prisma.InputJsonValue;
  if (reply) {
    result = reviewed.mailReply as Prisma.InputJsonValue;
  } else {
    const { mailbox, replyThreadId, headers, attachment } = reviewed;
    const sender = headers && typeof replyThreadId === "string"
      ? { gmailReplyHeaders: { replyThreadId, headers } }
      : mailbox ? { gmailMailbox: mailbox } : undefined;
    if (!sender) return;
    result = { ...sender, ...(attachment ? { gmailAttachment: attachment } : {}) };
  }
  await prisma.externalEffect.updateMany({
    where: { id: effectId, status: "intended", ...(reply ? {} : { result: { equals: Prisma.DbNull } }) },
    data: { result },
  });
}

const sameEmail = (left: unknown, right: unknown): boolean =>
  typeof left === "string" &&
  typeof right === "string" &&
  left.trim().toLowerCase() === right.trim().toLowerCase();

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const marker = "__rakazoCatalogTool";

/** Only these two mutable fields can enter the saved, one-time native approval. */
export function editMailReplyRequest(
  request: unknown,
  draft: MailReply,
  raw: MailReplySendAnswer,
): Prisma.InputJsonValue {
  const answer = MailReplySendAnswerSchema.parse(raw);
  const direct = boundDirectApprovalDetails(request, marker);
  const catalog = catalogApprovalDetails(request, marker);
  const route = direct?.route ?? catalog?.route;
  const original = direct?.args ?? object(catalog?.args.arguments);
  if (!route || !original || route.resourceId !== draft.inReplyTo.sourceId)
    throw new IsolationError();
  const args = { ...original };
  if (route.connectorId === "mcp" && route.toolName === "reply_to_email") {
    if (
      args.reply_to_uuid !== draft.inReplyTo.emailId ||
      !sameEmail(args.eaccount, draft.from) ||
      !sameEmail(args.to, draft.to[0]) ||
      args.subject !== draft.subject
    )
      throw new IsolationError();
    args.eaccount = draft.from;
    args.body_text = answer.body;
    delete args.body_html;
    if (answer.cc.length) args.cc_address_email_list = answer.cc.join(", ");
    else delete args.cc_address_email_list;
  } else if (route.connectorId === "mcp" && route.toolName === "native_instantly_reply_to_email") {
    if (
      args.reply_to_uuid !== draft.inReplyTo.emailId ||
      (args.eaccount !== undefined && !sameEmail(args.eaccount, draft.from)) ||
      (args.subject !== undefined && args.subject !== draft.subject)
    )
      throw new IsolationError();
    if (!draft.from) throw new IsolationError();
    args.eaccount = draft.from;
    args.subject = draft.subject;
    args.body = { text: answer.body };
    if (answer.cc.length) args.cc_address_email_list = answer.cc.join(", ");
    else delete args.cc_address_email_list;
  } else if (
    route.connectorId === "composio" &&
    route.toolName.toUpperCase() === "GMAIL_REPLY_TO_THREAD"
  ) {
    if (args.thread_id !== draft.inReplyTo.threadId || !sameEmail(args.recipient_email, draft.to[0]))
      throw new IsolationError();
    args.message_body = answer.body;
    args.is_html = false;
    args.cc = answer.cc;
  } else throw new IsolationError();
  return (
    direct
      ? boundDirectApprovalRequest(route, args, marker)
      : catalogApprovalRequest(
          catalog!.toolName,
          { ...catalog!.args, arguments: args },
          marker,
          route,
        )
  ) as Prisma.InputJsonValue;
}

type Effect = {
  status: string;
  request: Prisma.JsonValue;
  result: Prisma.JsonValue | null;
  updatedAt: Date;
};

/** Classify the original provider response once. A concurrent caller can already see the saved receipt. */
export async function settleMailReply(
  prisma: Pick<PrismaClient, "externalEffect">,
  actor: Pick<Actor, "spaceId" | "userId">,
  effectId: string,
  draft: MailReply,
  classify?: (args: unknown, providerResult: unknown) =>
    { status: "unknown" } | { status: "sent_recorded" | "scheduled"; receipt: JsonValue },
) {
  const { spaceId, userId } = actor;
  const where = { id: effectId, spaceId, run: { spaceId, userId } };
  const read = () => prisma.externalEffect.findFirst({ where });
  let effect = await read();
  if (!effect) return;
  const saved = object(effect.result);
  const recorded = saved?.receipt && "providerResult" in saved &&
    (saved.status === "sent_recorded" || saved.status === "scheduled");
  if (classify && effect.status === "completed" && !recorded) {
    const providerResult = effect.result;
    const receipt = classify(boundDirectApprovalDetails(effect.request, marker)?.args, providerResult);
    await prisma.externalEffect.updateMany({
      where: { ...where, status: "completed", result: { equals: providerResult ?? Prisma.AnyNull } },
      data: receipt.status === "unknown"
        ? { status: "uncertain", result: { providerResult } }
        : { result: { ...receipt, providerResult } },
    });
    effect = await read();
  }
  if (effect) return { state: mailReplyState(draft, effect), uncertain: effect.status === "uncertain" };
}

export function mailReplyState(draft: MailReply, effect: Effect): MailReply {
  const result = object(effect.result);
  const provider = object(result?.providerResult) ?? result;
  const envelope =
    object(object(provider?.structuredContent)?.result) ??
    object(provider?.structuredContent) ??
    object(provider?.data) ??
    provider;
  const payload = object(envelope?.data) ?? envelope;
  if (
    effect.status === "failed" &&
    result?.dispatched === false &&
    object(result.cardConfirmation)?.closed === true
  ) {
    const { error: _error, ...unchangedDraft } = draft;
    return { ...unchangedDraft, status: "not_sent", sentAt: null };
  }
  const error =
    effect.status === "failed" ||
    provider?.isError === true ||
    provider?.successful === false ||
    envelope?.successful === false ||
    typeof provider?.error === "string" ||
    typeof envelope?.error === "string";
  const direct = boundDirectApprovalDetails(effect.request, marker);
  const catalog = catalogApprovalDetails(effect.request, marker);
  const args = direct?.args ?? object(catalog?.args.arguments);
  const body = object(args?.body);
  const edited =
    typeof args?.body_text === "string"
      ? args.body_text
      : typeof body?.text === "string"
        ? body.text
        : typeof args?.message_body === "string"
          ? args.message_body
          : draft.body;
  // A completed tool without a send receipt is not proof that an email was sent.
  const route = direct?.route ?? catalog?.route;
  const gmailReceipt =
    route?.connectorId === "composio" &&
    route.toolName.toUpperCase() === "GMAIL_REPLY_TO_THREAD" &&
    payload?.threadId === draft.inReplyTo.threadId &&
    (typeof payload?.id === "string" || typeof payload?.messageId === "string");
  const sameAddresses = (value: unknown, expected: string[]) =>
    typeof value === "string" &&
    value
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .sort()
      .join("\n") ===
      expected
        .map((item) => item.toLowerCase())
        .sort()
        .join("\n");
  const nativeBody = object(payload?.body);
  const nativeReceipt =
    route?.connectorId === "mcp" &&
    route.toolName === "native_instantly_reply_to_email" &&
    object(provider?.structuredContent)?.source === "local_native_instantly_rest" &&
    payload?.ue_type === 3 &&
    typeof payload.id === "string" &&
    payload.id !== draft.inReplyTo.emailId &&
    (draft.inReplyTo.threadId === null || payload.thread_id === draft.inReplyTo.threadId) &&
    sameEmail(payload.eaccount, draft.from) &&
    sameAddresses(payload.to_address_email_list, draft.to) &&
    sameAddresses(payload.cc_address_email_list ?? "", draft.cc) &&
    payload.subject === draft.subject;
  const sent =
    !error &&
    effect.status === "completed" &&
    (result?.status === "sent_recorded" || nativeReceipt || gmailReceipt);
  const receipt = object(result?.receipt);
  const sentId = nativeReceipt
    ? payload?.id
    : gmailReceipt
      ? (payload?.id ?? payload?.messageId)
      : route?.connectorId === "mcp" &&
          route.toolName === "reply_to_email" &&
          result?.status === "sent_recorded" &&
          receipt?.replyToEmailId === draft.inReplyTo.emailId &&
          receipt.threadId === draft.inReplyTo.threadId
        ? receipt.emailId
        : undefined;
  const reason = MailReplyErrorCodeSchema.safeParse(provider?.error ?? envelope?.error).data;
  return {
    ...draft,
    sentEmailId:
      sent &&
      route?.resourceId === draft.inReplyTo.sourceId &&
      typeof sentId === "string" &&
      sentId.trim() &&
      sentId !== draft.inReplyTo.emailId
        ? sentId
        : undefined,
    body:
      sent && nativeReceipt
        ? typeof nativeBody?.html === "string"
          ? htmlToPlainText(nativeBody.html)
          : typeof nativeBody?.text === "string"
            ? nativeBody.text
            : ""
        : edited,
    ...(effect.status === "uncertain"
      ? { error: "delivery_unconfirmed" }
      : error
        ? { error: reason ?? "send_failed" }
        : {}),
    status:
      effect.status === "denied"
        ? "discarded"
        : effect.status === "uncertain"
          ? "unknown"
          : error
            ? "failed"
            : sent
              ? "sent"
              : effect.status === "completed"
                ? "unknown"
                : ["approved", "executing"].includes(effect.status)
                  ? "sending"
                  : "needs_approval",
    sentAt: sent
      ? typeof payload?.timestamp_email === "string"
        ? payload.timestamp_email
        : effect.updatedAt.toISOString()
      : null,
  };
}

const addresses = (items: readonly string[]) =>
  items
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .sort();

/** One email: the same mailbox, original email, recipients, subject and text. */
export function mailReplyFingerprint(draft: MailReply): string {
  return createHash("sha256")
    .update(
      stableJsonValue({
        from: draft.from,
        sourceId: draft.inReplyTo.sourceId,
        emailId: draft.inReplyTo.emailId,
        to: addresses(draft.to),
        cc: addresses(draft.cc),
        bcc: addresses(draft.bcc),
        subject: draft.subject.trim(),
        body: draft.body.trim(),
      }),
    )
    .digest("hex");
}

const REPLY_TOOLS = new Set([
  "reply_to_email",
  "native_instantly_reply_to_email",
  "GMAIL_REPLY_TO_THREAD",
]);

/**
 * Whether a stored send is a reply to a candidate's email, by the provider tool it calls. A
 * booking confirmation also answers that email, but carries its plan's evidence and is its own
 * send.
 */
export function isCandidateReply(effect: {
  request: Prisma.JsonValue;
  result?: Prisma.JsonValue;
}): boolean {
  const route = (
    boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool") ??
    catalogApprovalDetails(effect.request, "__rakazoCatalogTool")
  )?.route;
  const result = object(effect.result);
  return !!route && REPLY_TOOLS.has(route.toolName) && !result?.schedulingApprovalEvidence;
}

const LIVE_RUN_STATUSES = ["queued", "leased", "running", "waiting_input", "waiting_takeover"];

/**
 * Another reply card in this conversation for the same reply (or, with `match: "email"`, for the
 * same original email) that is still waiting for the recruiter, being sent or already sent. Holds
 * a lock on that key until the caller's transaction ends, so two runs drafting at once see each
 * other.
 */
export async function findSameMailReply(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    effectId: string;
    draft: MailReply;
    /** The current recruiting request, to distinguish a later human request from an autonomous retry after Discard. */
    requestRunId?: string;
    /** Only a reply already being sent or sent counts (a send-time check). */
    sentOnly?: boolean;
    /**
     * "email": any reply to the same original email counts, whatever its text: an email a
     * candidate sent gets one reply. Left out, only the exact same reply counts.
     */
    match?: "email";
  },
): Promise<{ effectId: string; status: MailReply["status"] } | undefined> {
  const key = (draft: MailReply) =>
    input.match === "email"
      ? JSON.stringify([draft.inReplyTo.sourceId, draft.inReplyTo.emailId])
      : mailReplyFingerprint(draft);
  const fingerprint = key(input.draft);
  const lock = `mail-reply:${input.threadId}:${fingerprint}`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))::text AS "lock"`;
  // A card's draft lives on its message; a draft not shown yet lives on its effect.
  const drafts = new Map<string, MailReply>();
  const messages = await tx.message.findMany({
    where: {
      threadId: input.threadId,
      role: "bot",
      blocks: { array_contains: [{ kind: "ask" }] },
    },
    orderBy: { seq: "desc" },
    take: 100,
    select: { blocks: true },
  });
  for (const message of messages) {
    const blocks = MessageBlockSchema.array().safeParse(message.blocks);
    for (const block of blocks.data ?? [])
      if (block.kind === "ask" && block.mailReply && block.approvalEffectId)
        drafts.set(block.approvalEffectId, block.mailReply);
  }
  const applyDiscard = !!input.requestRunId && input.match === "email" && !input.sentOnly;
  const effects = await tx.externalEffect.findMany({
    where: {
      spaceId: input.spaceId,
      id: { not: input.effectId },
      run: { threadId: input.threadId },
      status: {
        in: [
          "intended",
          "approved",
          "executing",
          "completed",
          "uncertain",
          ...(applyDiscard ? ["denied"] : []),
        ],
      },
    },
    select: {
      id: true,
      status: true,
      request: true,
      result: true,
      updatedAt: true,
      run: { select: { status: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  let discarded: { id: string; updatedAt: Date } | undefined;
  for (const effect of effects) {
    const draft =
      drafts.get(effect.id) ??
      MailReplySchema.safeParse(object(effect.result)?.mailReplyApproval).data;
    if (!draft || (input.match === "email" && !isCandidateReply(effect))) continue;
    const state = mailReplyState(draft, effect);
    if (key(state) !== fingerprint) continue;
    if (
      applyDiscard &&
      effect.status === "denied" &&
      (!discarded || effect.updatedAt > discarded.updatedAt)
    )
      discarded = effect;
    if (["sending", "sent", "unknown"].includes(state.status))
      return { effectId: effect.id, status: state.status };
    if (
      !input.sentOnly &&
      state.status === "needs_approval" &&
      effect.status === "intended" &&
      LIVE_RUN_STATUSES.includes(effect.run.status)
    )
      return { effectId: effect.id, status: state.status };
  }
  if (discarded) {
    const laterRequest = await tx.run.findFirst({
      where: {
        id: input.requestRunId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        sourceMessage: {
          is: {
            role: "user",
            botId: null,
            externalTranscriptFor: null,
            threadId: input.threadId,
            createdAt: { gt: discarded.updatedAt },
          },
        },
      },
      select: { userId: true, sourceMessage: { select: { clientNonce: true } } },
    });
    const discardedCard = { effectId: discarded.id, status: "discarded" as const };
    if (!laterRequest?.sourceMessage) return discardedCard;
    // A delayed handoff is newer in the role transcript, but the recruiter may have
    // made the original request before pressing Discard.
    const originalId = originalRecruiterMessageId(laterRequest.sourceMessage.clientNonce);
    if (originalId !== undefined) {
      const actor = { spaceId: input.spaceId, userId: laterRequest.userId };
      const renewed = await tx.message.findFirst({
        where: {
          id: originalId,
          role: "user",
          botId: null,
          externalTranscriptFor: null,
          thread: { ...actor, groupId: recruitingGlobalGroupId(actor) },
          createdAt: { gt: discarded.updatedAt },
        },
        select: { id: true },
      });
      if (!renewed) return discardedCard;
    }
  }
  return undefined;
}

/** The fingerprint of what a campaign send card shows: who gets which first email, and when. */
export function campaignSendCardHash(card: unknown): string {
  return createHash("sha256").update(stableJsonValue(card)).digest("hex");
}

/** Read the recruiter's card decision and the same provider state shown on that card. */
export async function recruitingSendReceipts(
  db: PrismaClient,
  scope: { userId: string; spaceId: string; threadId?: string },
  filter: { recipient?: string; roleId?: string; before?: string; effectId?: string },
) {
  const { userId, spaceId } = scope;
  const rows = await db.$queryRaw<
    Array<{
      cardMessageId: string;
      roleId: string | null;
      role: string | null;
      threadId: string;
      gmailSourceId: string | null;
      sentOriginals: Record<string, { result: Prisma.JsonValue; inboxKey: string | null }>;
      effectId: string;
      toolCallId: string;
      cardStatus: string;
      draft: unknown;
      cardDetail: string | null;
      questionsWhilePending: {
        messageId: string;
        question: string;
        askedAt: string;
        answeredAt: string;
      }[];
      campaign: boolean;
      gmailBatch: boolean;
      testSend: boolean;
      requestHash: string | null;
      status: string;
      request: Prisma.JsonValue;
      result: Prisma.JsonValue | null;
      updatedAt: Date;
      decision: boolean | null;
      decisionAt: Date | null;
      standingApproval: { ruleId: string | null; chosenAt: string | null } | null;
      requestMessageId: string | null;
      requestMessage: Array<{ kind: string; text?: string }> | null;
      laterMessageId: string | null;
      recruiterWords: Array<{ kind: string; text?: string }> | null;
    }>
  >`
    SELECT m.id AS "cardMessageId", r.id AS "roleId", r.title AS role, t.id AS "threadId", e.id AS "effectId",
           gmail.id AS "gmailSourceId",
           COALESCE((SELECT jsonb_object_agg(lower(receipt->>'to'), jsonb_build_object('result',outcome->'result','inboxKey',sent.thread_key))
             FROM jsonb_array_elements(CASE WHEN direct.gmail AND jsonb_typeof(e.result->'emails')='array'
               THEN e.result->'emails' ELSE '[]'::jsonb END) AS outcome
             CROSS JOIN LATERAL (SELECT outcome#>'{result,structuredContent}' AS receipt) provider
             JOIN recruiting_inbox_messages sent ON sent.user_id=t."userId" AND sent.space_id=t."spaceId"
               AND sent.source_kind='observed' AND sent.direction='sent' AND sent.source_id=gmail.id
               AND ((r.id IS NOT NULL AND sent.role_id=r.id) OR (r.id IS NULL AND sent.thread_id=t.id))
               AND sent.email->>'providerMessageId'=receipt->>'messageId'
               AND sent.email->>'providerThreadId'=receipt->>'threadId'
               AND lower(sent.email->>'eaccount')=lower(receipt->>'from')
               AND sent.email->>'subject'=receipt->>'subject'
               AND sent.email->'recipients'=jsonb_build_array(receipt->>'to')
             WHERE outcome->>'status'='sent' AND lower(outcome->>'to')=lower(receipt->>'to')
               AND nullif(btrim(receipt->>'threadId'),'') IS NOT NULL), '{}'::jsonb) AS "sentOriginals",
           b->>'toolCallId' AS "toolCallId", b->>'status' AS "cardStatus", b->'mailReply' AS draft,
           b->>'detail' AS "cardDetail",
           COALESCE((SELECT jsonb_agg(jsonb_build_object('messageId', q.id,
                'question', (SELECT string_agg(part->>'text', E'\n' ORDER BY ord)
                  FROM jsonb_array_elements(q.blocks) WITH ORDINALITY parts(part, ord)
                  WHERE part->>'kind'='text'),
                'askedAt', q."createdAt" AT TIME ZONE 'UTC', 'answeredAt', reply."createdAt" AT TIME ZONE 'UTC') ORDER BY q.seq)
             FROM conversation_sessions lane JOIN session_inputs i ON i."sessionId"=lane.id
             JOIN messages q ON q.id=i."messageId" AND q."threadId"=lane."threadId" AND q.role='user'
             JOIN messages reply ON reply."threadId"=q."threadId" AND reply."runId"=i."operationId"
               AND reply."clientNonce"=concat('approval-question:',e.id,':',i.id)
               AND reply."replyToMessageId"=q.id AND reply."piEntryId"=i."piEntryId"
             WHERE lane."spaceId"=${spaceId} AND lane."userId"=${userId} AND lane."threadId"=t.id
               AND lane."botId"=m."botId" AND i."operationId"=m."runId" AND i.kind='message'
               AND i."deliveredAt" IS NOT NULL), '[]'::jsonb) AS "questionsWhilePending",
           e.kind ~ '(^|_)activate_campaign$' AS campaign, direct.gmail AS "gmailBatch",
           direct.test AS "testSend", press.payload->>'requestHash' AS "requestHash",
           e.status, e.request, e.result, e."updatedAt",
           CASE press.payload->>'answer' WHEN 'allow' THEN true WHEN 'always' THEN true
             WHEN 'deny' THEN false ELSE CASE WHEN standing.recorded THEN true END
             END AS decision, COALESCE(press."createdAt", CASE WHEN standing.recorded THEN m."createdAt" END) AS "decisionAt",
           CASE WHEN press.payload IS NULL AND standing.recorded THEN COALESCE(e.result->'standingApproval',
             jsonb_build_object('ruleId', rule.id, 'chosenAt', rule."createdAt")) END AS "standingApproval",
           source.id AS "requestMessageId", source.blocks AS "requestMessage",
           words.id AS "laterMessageId", words.blocks AS "recruiterWords"
    FROM threads t
    LEFT JOIN recruiting_roles r ON r."sourceThreadId"=t.id AND t."activeRecruitingRoleId"=r.id
      AND r."userId"=t."userId" AND r."spaceId"=t."spaceId" AND r."archivedAt" IS NULL
    JOIN messages m ON m."threadId"=t.id AND m.role='bot'
    CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
    JOIN external_effects e ON e.id=b->>'approvalEffectId'
    CROSS JOIN LATERAL (SELECT e.kind ~ '^mcp__.+__send_message$'
      AND jsonb_typeof(e.request->'emails')='array' AND jsonb_typeof(e.request->'notSent')='array' AS gmail,
      e.kind ~ '^instantly__.+__send_test_email$' AS test) direct
    LEFT JOIN mcp_servers gmail ON direct.gmail AND gmail."userId"=t."userId" AND gmail."spaceId"=t."spaceId"
      AND gmail.endpoint=${GMAIL_MCP_ENDPOINT} AND e.kind='mcp__'||gmail.slug||'__send_message'
    JOIN runs run ON run.id=e."runId" AND run."threadId"=t.id AND run."userId"=t."userId"
      AND run."spaceId"=t."spaceId" AND run."botId"=m."botId"
    JOIN runs original ON original.id=m."runId" AND original."threadId"=t.id
      AND original."userId"=t."userId" AND original."spaceId"=t."spaceId" AND original."botId"=m."botId"
    LEFT JOIN messages source ON source.id=original."sourceMessageId" AND source."threadId"=t.id
      AND source.role='user' AND source."botId" IS NULL
    LEFT JOIN LATERAL (
      SELECT a.payload, a."createdAt" FROM events a
      WHERE a."threadId"=t.id AND a."spaceId"=${spaceId}
        AND (a."runId"=m."runId" OR (direct.test AND a."runId"=e."runId"))
        AND a.type='effect.approval.answered' AND a.payload->>'effectId'=e.id
        AND a.payload->>'messageId'=m.id AND a.payload->>'answeredByUserId'=${userId}
      ORDER BY a.seq DESC LIMIT 1
    ) press ON true
    -- A send made under the recruiter's don't-ask-again choice leaves an answered record card and
    -- no press; the provider's result later replaces the effect's, so the card is the lasting record.
    CROSS JOIN LATERAL (SELECT NOT direct.test AND ((b->>'standingSend' IS NOT NULL AND b->>'status'='answered'
      AND b->>'answer'='always') OR e.result ? 'standingApproval') AS recorded) standing
    LEFT JOIN action_approval_rules rule ON standing.recorded AND rule."spaceId"=${spaceId}
      AND rule."createdByUserId"=${userId} AND rule.effect='always_allow' AND rule."matchKind"='role_send'
      AND rule."matchValue"=t.id||':'||(b->>'standingSend')
    LEFT JOIN messages words ON words.id=e.result->'cardConfirmation'->>'messageId'
      AND words."threadId"=t.id AND words.role='user' AND words."botId" IS NULL
    WHERE t."userId"=${userId} AND t."spaceId"=${spaceId} AND e."spaceId"=${spaceId}
      AND (r.id IS NOT NULL OR (t."groupId"=${recruitingGlobalGroupId(scope)}
        AND t."activeRecruitingRoleId" IS NULL AND gmail.id IS NOT NULL))
      AND (${filter.effectId ?? null}::text IS NULL OR e.id=${filter.effectId ?? null})
      AND b->>'kind'='ask' AND (b ? 'mailReply' OR e.kind ~ '(^|_)activate_campaign$' OR direct.gmail OR direct.test)
      AND (NOT direct.test OR (r.id IS NOT NULL AND COALESCE(e.request->>'role_id',r.id)=r.id))
      AND (${scope.threadId ?? null}::text IS NULL OR t.id=${scope.threadId ?? null})
      AND (${filter.roleId ?? null}::text IS NULL OR r.id=${filter.roleId ?? null}
        OR 'role-'||r.id=${filter.roleId ?? null})
      AND (${filter.recipient ?? null}::text IS NULL OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN direct.test THEN jsonb_path_query_array(e.request, '$.to[*]')
            || COALESCE(jsonb_path_query_array(e.result, '$.structuredContent.result.to[*]'), '[]'::jsonb)
            WHEN b ? 'mailReply' THEN b->'mailReply'->'to'
            WHEN direct.gmail THEN jsonb_path_query_array(e.request, '$.emails[*].to[*]') ELSE
            COALESCE(e.result#>'{instantlyActivationShown,recipients}', '[]'::jsonb)
            || COALESCE(e.request->'recipients', '[]'::jsonb)
            || COALESCE(e.result#>'{structuredContent,result,recipients}', e.result->'recipients', '[]'::jsonb)
          END) AS recipient(value)
        WHERE lower(btrim(COALESCE(recipient.value->>'email',recipient.value#>>'{}')))=lower(${filter.recipient ?? null})))
      AND (${filter.before ?? null}::text IS NULL OR (e."createdAt",e.id) < (
        SELECT p."createdAt",p.id FROM external_effects p
        JOIN runs owner ON owner.id=p."runId" WHERE p.id=${filter.before ?? null}
          AND p."spaceId"=${spaceId} AND owner."userId"=${userId}
          AND (${scope.threadId ?? null}::text IS NULL OR owner."threadId"=${scope.threadId ?? null})))
    ORDER BY e."createdAt" DESC,e.id DESC LIMIT 21`;
  const receipts = rows
    .slice(0, 20)
    .map((row) => {
      const card = {
        role: row.role,
        roleId: row.roleId,
        threadId: row.threadId,
        effectId: row.effectId,
        toolCallId: row.toolCallId,
        cardStatus: row.cardStatus,
        cardMessageId: row.cardMessageId,
        approved: row.decision,
        // Only the recruiter answers a send card, or chose on an earlier one not to be asked
        // again for this role and kind of email (standingApproval says when).
        decidedBy: row.decision === null ? null : ("recruiter" as const),
        answeredAt: row.decisionAt,
        ...(row.standingApproval ? { standingApproval: row.standingApproval } : {}),
        ...(row.questionsWhilePending.length
          ? { questionsWhilePending: row.questionsWhilePending }
          : {}),
      };
      if (row.testSend) {
        // /emails/test returns no candidate delivery record. Match the native acknowledgment
        // to every approved step and address before reporting that the provider accepted it.
        const request = object(row.request);
        const test = object(request?.test);
        const to = Array.isArray(request?.to) ? request.to : [];
        const emails = (Array.isArray(test?.emails) ? test.emails : []).map((value) => {
          const email = object(value);
          return {
            step: email?.step, subject: email?.subject,
            body: typeof email?.html === "string" ? htmlToPlainText(email.html).trim() : null,
          };
        });
        const result = object(row.result);
        const native = object(result?.structuredContent);
        const receipt = object(native?.result);
        const sent = receipt?.sent;
        const approved = row.decision === true &&
          row.requestHash === campaignSendCardHash(row.request) &&
          native?.source === "local_native_instantly_rest" && !native.error &&
          !result?.isError && result?.dispatched !== false &&
          receipt && !receipt.error && sameEmail(receipt.from, test?.from) &&
          to.length > 0 && to.every((address) => typeof address === "string" && address.trim()) &&
          Array.isArray(receipt.to) && stableJsonValue(receipt.to) === stableJsonValue(to) &&
          emails.length > 0 && emails.every((email) =>
            Number.isInteger(email.step) && typeof email.subject === "string" && email.body !== null) &&
          Array.isArray(sent);
        const acknowledged = approved && row.status === "completed" && !result?.error &&
          stableJsonValue(sent) === stableJsonValue(emails);
        // Dispatch stops at the first failure. Only the next step can be uncertain.
        const partition = approved && typeof result?.error === "string" && result.error.trim() &&
          Array.isArray(receipt.unknown) && Array.isArray(receipt.notSent) &&
          ((row.status === "failed" && result.uncertain === undefined &&
            receipt.unknown.length === 0 && receipt.notSent.length > 0) ||
           (row.status === "uncertain" && result.uncertain === true && receipt.unknown.length === 1)) &&
          new Set(emails.map((email) => email.step)).size === emails.length &&
          stableJsonValue([...sent, ...receipt.unknown, ...receipt.notSent]) === stableJsonValue(emails);
        const testStatus = row.decision === false || row.status === "denied" ? "denied"
          : acknowledged ? "provider_acknowledged"
          : row.status === "intended" ? "awaiting_confirmation"
          : row.decision === true && (row.status === "approved" || row.status === "executing") ? "confirmed_pending"
          : row.status === "failed" || row.status === "cancelled" ? row.status
          : "unknown";
        return {
          ...card, kind: "test" as const, effectStatus: row.status, testStatus,
          cardDraft: { from: test?.from, to, emails },
          provider: acknowledged || partition ? {
            from: receipt.from, to: receipt.to, sent,
            ...(partition ? { unknown: receipt.unknown, notSent: receipt.notSent } : {}),
          } : null,
        };
      }
      if (row.campaign) {
        const receipt = row.status === "completed" ? campaignSendReceipt(row.result) : undefined;
        const body =
          object(object(object(row.result)?.structuredContent)?.result) ?? object(row.result);
        return {
          ...card,
          kind: "campaign" as const,
          campaignId: receipt?.campaignId ?? null,
          cardDraft: row.cardDetail,
          effectStatus: row.status,
          provider:
            receipt && body
              ? {
                  campaignId: receipt.campaignId,
                  recipients: receipt.recipients,
                  delivery: body.delivery,
                  remainingDelivery: body.remainingDelivery,
                  emailed: body.emailed,
                  emailedAt: body.emailedAt,
                  notEmailedYet: body.notEmailedYet,
                  notCreatedByProvider: body.notCreatedByProvider,
                  unconfirmed: body.unconfirmed,
                  sendingMailbox: body.sendingMailbox,
                  firstEmailAt: body.firstEmailAt,
                }
              : null,
        };
      }
      if (row.gmailBatch && !row.draft) {
        const request = object(row.request);
        const drafts = Array.isArray(request?.emails) ? request.emails : [];
        const outcomes = object(row.result)?.emails;
        const byRecipient = new Map<string, Record<string, unknown>>();
        for (const value of Array.isArray(outcomes) ? outcomes : []) {
          const outcome = object(value);
          if (typeof outcome?.to === "string") byRecipient.set(outcome.to.toLowerCase(), outcome);
        }
        const emails = drafts.flatMap((value) => {
          const draft = object(value);
          const to = Array.isArray(draft?.to) ? draft.to[0] : null;
          if (typeof to !== "string" || (filter.recipient && to.toLowerCase() !== filter.recipient.trim().toLowerCase())) return [];
          const outcome = byRecipient.get(to.toLowerCase());
          const original = row.sentOriginals[to.toLowerCase()];
          const delivery = outcome?.status === "sent" ? gmailDelivery(original?.result) : null;
          const provider = row.decision === true && delivery && delivery.to.toLowerCase() === to.toLowerCase() &&
            delivery.subject === draft?.subject && typeof request?.mailbox === "string" &&
            delivery.from.toLowerCase() === request.mailbox.toLowerCase() &&
            row.gmailSourceId && (row.status === "completed" || row.status === "uncertain")
            ? {
                ...delivery,
                sourceId: row.gmailSourceId,
                inboxUrl: original?.inboxKey
                  ? inboxMessagePath(row.roleId ?? row.threadId, original.inboxKey, delivery.messageId)
                  : null,
              }
            : null;
          const status = provider ? "sent"
            : row.decision === false || row.status === "denied" || row.status === "cancelled" ||
              outcome?.status === "not_sent" || outcome?.status === "failed" ? "not_sent"
            : row.status === "intended" || row.status === "approved" ? "pending"
            : "unknown";
          return [{ to, subject: draft?.subject, body: draft?.body, replyToThreadId: draft?.replyThreadId ?? null, status, provider }];
        });
        return { ...card, kind: "gmail" as const, from: request?.mailbox ?? null, effectStatus: row.status, emails };
      }
      const draft = MailReplySchema.safeParse(row.draft).data;
      if (!draft) return null;
      const result = mailReplyState(draft, row);
      const approvedRequest = mailReplyState(draft, { ...row, result: null, status: "approved" });
      return {
        ...card,
        kind: "reply" as const,
        closedByRecruiterMessageId:
          object(object(row.result)?.cardConfirmation)?.closed === true &&
          object(row.result)?.dispatched === false
            ? row.laterMessageId
            : null,
        recruiterInstructionForThisDraft: row.requestMessageId && {
          messageId: row.requestMessageId,
          text: row.requestMessage
            ?.flatMap((b) => (b.kind === "text" && b.text ? [b.text] : []))
            .join("\n"),
        },
        laterRecruiterMessageOnThisCard: row.laterMessageId && {
          messageId: row.laterMessageId,
          text: row.recruiterWords
            ?.flatMap((b) => (b.kind === "text" && b.text ? [b.text] : []))
            .join("\n"),
        },
        cardDraft: {
          from: draft.from,
          to: draft.to,
          cc: draft.cc,
          subject: draft.subject,
          body: approvedRequest.body,
        },
        replyStatus: result.status,
        dispatched:
          result.status === "sent"
            ? true
            : row.status === "denied" || object(row.result)?.dispatched === false
              ? false
              : null,
        replyTo: { threadId: draft.inReplyTo.threadId, originalEmailId: draft.inReplyTo.emailId },
        provider:
          result.status === "sent"
            ? {
                status: result.status,
                sentAt: result.sentAt,
                body: result.body,
                threadId: draft.inReplyTo.threadId,
                originalEmailId: draft.inReplyTo.emailId,
              }
            : null,
      };
    })
    .filter((receipt) => receipt !== null);
  return { receipts, nextCursor: rows.length > 20 ? rows[19]!.effectId : null };
}

export type MailReplyEffect = Effect & {
  id: string;
  runId: string;
  run: { status: string };
};

/** The SDK may move the approved effect to a continuation run. Its original human
 * decision binds it to exactly one card in the same account, thread and agent. */
async function answeredMailCardOrigins(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  effectIds: string[],
) {
  return db.$queryRaw<{ effectId: string; messageId: string; runId: string }[]>`
    SELECT DISTINCT e.id AS "effectId", m.id AS "messageId", m."runId"
    FROM external_effects e
    JOIN runs current ON current.id=e."runId" AND current."spaceId"=e."spaceId"
    JOIN events press ON press."threadId"=current."threadId" AND press."spaceId"=e."spaceId"
      AND press."botId"=current."botId" AND press.type='effect.approval.answered'
      AND press.payload->>'effectId'=e.id AND press.payload->>'answeredByUserId'=${actor.userId}
    JOIN messages m ON m.id=press.payload->>'messageId' AND m."threadId"=current."threadId"
      AND m."runId"=press."runId" AND m."botId"=current."botId" AND m.role='bot'
    WHERE e.id=ANY(${effectIds}::text[]) AND e."spaceId"=${actor.spaceId} AND current."userId"=${actor.userId}
      AND m.blocks @> jsonb_build_array(jsonb_build_object('kind','ask','approvalEffectId',e.id))
  `;
}

/** One bounded read enriches the original cards; no duplicate message or send history is written. */
export async function projectMailReplyCards<
  T extends Pick<ThreadMessage, "id" | "runId" | "blocks">,
>(
  prisma: Pick<PrismaClient, "externalEffect" | "$queryRaw">,
  actor: Actor,
  messages: readonly T[],
  prefetchedEffects?: readonly MailReplyEffect[],
): Promise<T[]> {
  const ids = messages.flatMap((message) =>
    message.blocks.flatMap((block) =>
      block.kind === "ask" && block.mailReply && block.approvalEffectId
        ? [block.approvalEffectId]
        : [],
    ),
  );
  if (!ids.length) return [...messages];
  const effects =
    prefetchedEffects ??
    (await prisma.externalEffect.findMany({
      where: {
        id: { in: ids },
        spaceId: actor.spaceId,
        run: { userId: actor.userId, spaceId: actor.spaceId },
      },
      select: {
        id: true,
        runId: true,
        status: true,
        request: true,
        result: true,
        updatedAt: true,
        run: { select: { status: true } },
      },
    }));
  const byId = new Map(effects.map((effect) => [effect.id, effect]));
  const moved = messages.flatMap((message) =>
    message.blocks.flatMap((block) => {
      if (
        block.kind !== "ask" ||
        !block.mailReply ||
        block.status !== "answered" ||
        !block.approvalEffectId
      )
        return [];
      const effect = byId.get(block.approvalEffectId);
      return effect && effect.runId !== message.runId ? [effect.id] : [];
    }),
  );
  const origins = moved.length ? await answeredMailCardOrigins(prisma, actor, moved) : [];
  const gmail = await readGmailOriginals(
    prisma,
    actor,
    messages.flatMap((message) =>
      message.blocks.flatMap((block) => {
        if (block.kind !== "ask" || !block.mailReply || !block.approvalEffectId) return [];
        const effect = byId.get(block.approvalEffectId);
        return effect
          ? [
              {
                effectId: effect.id,
                request: effect.request,
                draft: block.mailReply,
              },
            ]
          : [];
      }),
    ),
  );
  return messages.map((message) => ({
    ...message,
    blocks: message.blocks.map((block) => {
      if (block.kind !== "ask" || !block.mailReply || !block.approvalEffectId) return block;
      const effect = byId.get(block.approvalEffectId);
      const original =
        effect &&
        origins.some(
          (origin) =>
            origin.effectId === effect.id &&
            origin.messageId === message.id &&
            origin.runId === message.runId,
        );
      return effect && (effect.runId === message.runId || original)
        ? {
            ...block,
            mailReply: {
              ...mailReplyState(block.mailReply, effect),
              ...(gmail.has(effect.id)
                ? { inReplyTo: { ...block.mailReply.inReplyTo, ...gmail.get(effect.id) } }
                : {}),
              canAnswer:
                block.status === "pending" &&
                effect.status === "intended" &&
                LIVE_RUN_STATUSES.includes(effect.run.status),
            },
          }
        : block;
    }),
  }));
}

/** Publish a state change on the existing message after its native effect settles. */
export async function publishMailReplyCard(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  effectId: string,
) {
  return prisma.$transaction(async (tx) => {
    const effect = await tx.externalEffect.findFirst({
      where: {
        id: effectId,
        spaceId: actor.spaceId,
        run: { userId: actor.userId, spaceId: actor.spaceId },
      },
      include: { run: true },
    });
    if (!effect) return null;
    // Card publication changes the message and the thread's event sequence. Lock the thread
    // before reading the card or taking the Inbox projector's shared role locks.
    const [thread] = await tx.$queryRaw<{ roleId: string | null }[]>`
      SELECT "activeRecruitingRoleId" AS "roleId" FROM threads
      WHERE id=${effect.run.threadId} AND "spaceId"=${actor.spaceId} AND "userId"=${actor.userId}
      FOR NO KEY UPDATE`;
    if (!thread) return null;
    const [origin] = await answeredMailCardOrigins(tx, actor, [effectId]);
    const message = await tx.message.findFirst({
      where: {
        ...(origin ? { id: origin.messageId, runId: origin.runId } : { runId: effect.runId }),
        threadId: effect.run.threadId,
        role: "bot",
        blocks: { array_contains: [{ approvalEffectId: effectId }] },
      },
      orderBy: { seq: "desc" },
    });
    const parsed = MessageBlockSchema.array().safeParse(message?.blocks);
    if (!message?.runId || !parsed.success) return null;
    const blocks = parsed.data.map((block) =>
      block.kind === "ask" && block.mailReply && block.approvalEffectId === effectId
        ? { ...block, mailReply: { ...mailReplyState(block.mailReply, effect), canAnswer: false } }
        : block,
    );
    // The card can be opened before the next provider poll. Publish its exact receipt and
    // the corresponding Inbox message together, under the role that actually made the send.
    const reply = blocks.find(
      (block) => block.kind === "ask" && block.approvalEffectId === effectId,
    );
    const sent = reply?.kind === "ask" ? reply.mailReply : undefined;
    if (
      sent?.sentEmailId &&
      sent.status === "sent" &&
      sent.sentAt &&
      sent.from &&
      sent.inReplyTo.roleId &&
      sent.inReplyTo.threadId
    ) {
      const { sourceId, threadId, roleId } = sent.inReplyTo;
      const key = inboxThreadKey({
        sourceId,
        threadId,
        organizationId: null,
        mailbox: sent.from,
      });
      if (sent.inReplyTo.inboxKey === key && thread.roleId === roleId) {
        await projectRecruitingInboxInTransaction(tx, actor, {
          roleId,
          observedAt: effect.updatedAt,
          emails: [
            {
              id: `${sourceId}:${sent.sentEmailId}`,
              sourceId,
              sourceName: "Email",
              providerMessageId: sent.sentEmailId,
              providerThreadId: threadId,
              eaccount: sent.from,
              direction: "sent",
              sender: sent.from,
              recipients: sent.to,
              cc: sent.cc,
              bcc: sent.bcc,
              subject: sent.subject,
              body: sent.body,
              date: sent.sentAt,
              snippet: false,
              savedRead: null,
              url: null,
            },
          ],
        });
      }
    }
    await tx.message.update({ where: { id: message.id }, data: { blocks } });
    return appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: effect.run.threadId,
      botId: effect.run.botId,
      runId: message.runId,
      type: "thread.message.updated",
      payload: { messageId: message.id, role: "bot", blocks },
    });
  });
}

/**
 * The receipt a completed campaign send leaves on its effect: the campaign and the people the send
 * tool returned, as fields. A refused or failed send has none, and neither does a result that is
 * only text.
 */
export function campaignSendReceipt(
  result: unknown,
): { campaignId: string; recipients: string[] } | undefined {
  const outer = object(result);
  const receipt = object(object(outer?.structuredContent)?.result) ?? outer;
  if (!outer || !receipt || "error" in outer || "error" in receipt) return undefined;
  if (typeof receipt.campaignId !== "string") return undefined;
  const recipients = Array.isArray(receipt.recipients) ? receipt.recipients : [];
  return {
    campaignId: receipt.campaignId,
    recipients: recipients.filter((entry): entry is string => typeof entry === "string"),
  };
}

const RECEIPT_SQL = Prisma.sql`COALESCE(result #> '{structuredContent,result}', result)`;
/** The same receipt's campaign id in SQL, for an `external_effects` row; NULL when it has none. */
export const CAMPAIGN_SEND_RECEIPT_ID_SQL = Prisma.sql`(CASE WHEN result -> 'error' IS NULL AND ${RECEIPT_SQL} -> 'error' IS NULL THEN ${RECEIPT_SQL} ->> 'campaignId' END)`;

/**
 * This user's other campaigns that emailed any of these people on a confirmed send, newest
 * first: the mail service files a person's reply under their newest campaign, so a role's reply
 * can sit in one of these. At most `limit + 1` ids, so a caller can tell there were more.
 */
export async function otherCampaignsThatEmailed(
  prisma: Pick<PrismaClient, "$queryRaw">,
  owner: { spaceId: string; userId: string },
  campaignIds: readonly string[],
  emails: readonly string[],
  limit: number,
): Promise<string[]> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()))];
  if (!wanted.length) return [];
  const rows = await prisma.$queryRaw<{ campaign_id: string }[]>`
    SELECT ${CAMPAIGN_SEND_RECEIPT_ID_SQL} AS campaign_id FROM external_effects e
    WHERE e."spaceId" = ${owner.spaceId} AND e.status = 'completed'
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = e."runId"
        AND r."userId" = ${owner.userId} AND r."spaceId" = ${owner.spaceId})
      AND e.kind LIKE '%activate_campaign'
      AND ${CAMPAIGN_SEND_RECEIPT_ID_SQL} IS NOT NULL
      AND NOT (${CAMPAIGN_SEND_RECEIPT_ID_SQL} = ANY(${[...campaignIds]}::text[]))
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(${RECEIPT_SQL} -> 'recipients') = 'array'
            THEN ${RECEIPT_SQL} -> 'recipients' ELSE '[]'::jsonb END
        ) AS recipient(email)
        WHERE lower(btrim(recipient.email)) = ANY(${wanted}::text[]))
    GROUP BY 1 ORDER BY max(e."updatedAt") DESC LIMIT ${limit + 1}`;
  return rows.map((row) => row.campaign_id);
}

/** Which of these people a confirmed send of this user from one of these campaigns emailed. */
export async function confirmedSendRecipients(
  prisma: Pick<PrismaClient, "$queryRaw">,
  owner: { spaceId: string; userId: string },
  campaignIds: readonly string[],
  emails: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()))];
  if (!wanted.length || !campaignIds.length) return new Set();
  const rows = await prisma.$queryRaw<{ email: string }[]>`
    SELECT DISTINCT lower(btrim(recipient.email)) AS email FROM external_effects e
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(${RECEIPT_SQL} -> 'recipients') = 'array'
        THEN ${RECEIPT_SQL} -> 'recipients' ELSE '[]'::jsonb END
    ) AS recipient(email)
    WHERE e."spaceId" = ${owner.spaceId} AND e.status = 'completed'
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = e."runId"
        AND r."userId" = ${owner.userId} AND r."spaceId" = ${owner.spaceId})
      AND e.kind LIKE '%activate_campaign'
      AND ${CAMPAIGN_SEND_RECEIPT_ID_SQL} = ANY(${[...campaignIds]}::text[])
      AND lower(btrim(recipient.email)) = ANY(${wanted}::text[])`;
  return new Set(rows.map((row) => row.email));
}

/**
 * The mailbox of another campaign of this user whose received emails are a role's: a run of this
 * user created the campaign, and a confirmed send from one of the role's own campaigns (created
 * in the role's conversation) emailed every sender. Null when either is not so.
 */
export async function roleRepliesCampaignMailbox(
  prisma: Pick<PrismaClient, "$queryRaw" | "externalEffect" | "recruitingRoleCampaign">,
  owner: { spaceId: string; userId: string },
  input: {
    serverId: string;
    roleId: string;
    threadId: string;
    campaignId: string;
    senders: readonly string[];
  },
): Promise<string | null> {
  const owned = { spaceId: owner.spaceId, userId: owner.userId, mcpServerId: input.serverId };
  const campaign = await prisma.recruitingRoleCampaign.findFirst({
    where: { ...owned, campaignId: input.campaignId },
    select: { eaccount: true, roleId: true },
  });
  if (campaign?.roleId && campaign.roleId !== input.roleId) return null;
  // A role-less one-off campaign from before role campaigns had their own table keeps its receipt.
  const direct = campaign
    ? null
    : await prisma.externalEffect.findUnique({
        where: {
          idempotencyKey: `instantly-direct-campaign:${input.serverId}:${input.campaignId}`,
          spaceId: owner.spaceId,
          run: { userId: owner.userId, spaceId: owner.spaceId },
          kind: "instantly_role_campaign",
          status: "completed",
        },
        select: { result: true },
      });
  const eaccount =
    campaign?.eaccount ?? (direct?.result as { eaccount?: unknown } | null | undefined)?.eaccount;
  if (typeof eaccount !== "string" || !input.senders.length) return null;
  const roleCampaigns = await prisma.recruitingRoleCampaign.findMany({
    where: {
      ...owned,
      roleId: input.roleId,
      run: { threadId: input.threadId },
      NOT: { campaignId: input.campaignId },
    },
    select: { campaignId: true },
  });
  const ids = roleCampaigns.map((row) => row.campaignId);
  const sent = await confirmedSendRecipients(prisma, owner, ids, input.senders);
  return input.senders.every((sender) => sent.has(sender.trim().toLowerCase()))
    ? eaccount.trim().toLowerCase()
    : null;
}

/**
 * The people of a planned send whom this account already sent a confirmed first email to from
 * another campaign (a second role for the same job, an earlier send), with when. Same person, two
 * campaigns, two first emails is the duplicate a card must not hide.
 */
export async function earlierConfirmedSends(
  prisma: Pick<PrismaClient, "$queryRaw">,
  spaceId: string,
  campaignId: string,
  emails: string[],
  scope?: { userId: string; roleId: string | null },
): Promise<Map<string, string>> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()))];
  const found = new Map<string, string>();
  if (!wanted.length) return found;
  const rows = await prisma.$queryRaw<{ result: unknown; updatedAt: Date }[]>`
    SELECT result, "updatedAt" FROM external_effects e
    WHERE "spaceId" = ${spaceId} AND status = 'completed'
      AND kind LIKE '%activate_campaign'
      ${scope ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM runs r LEFT JOIN recruiting_role_revisions rev ON rev.id=r."initialRecruitingRoleRevisionId"
        WHERE r.id=e."runId" AND r."userId"=${scope.userId} AND r."spaceId"=${spaceId}
          ${scope.roleId ? Prisma.sql`AND (rev."roleId"=${scope.roleId} OR
            (rev.id IS NULL AND (EXISTS (SELECT 1 FROM recruiting_roles role WHERE role."sourceThreadId"=r."threadId" AND role.id=${scope.roleId})
              OR NOT EXISTS (SELECT 1 FROM recruiting_roles role WHERE role."sourceThreadId"=r."threadId"))))` : Prisma.empty}
      )` : Prisma.empty}
      AND ${CAMPAIGN_SEND_RECEIPT_ID_SQL} <> ${campaignId}
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(${RECEIPT_SQL} -> 'recipients') = 'array'
            THEN ${RECEIPT_SQL} -> 'recipients' ELSE '[]'::jsonb END
        ) AS recipient(email)
        WHERE lower(btrim(recipient.email)) = ANY(${wanted}::text[]))
    ORDER BY "updatedAt" DESC LIMIT 200`;
  for (const row of rows)
    for (const entry of campaignSendReceipt(row.result)?.recipients ?? []) {
      const email = entry.trim().toLowerCase();
      if (wanted.includes(email) && !found.has(email))
        found.set(email, row.updatedAt.toISOString());
    }
  return found;
}
