import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import {
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  GMAIL_MCP_ENDPOINT,
  INSTANTLY_MCP_ENDPOINT,
} from "@rakazo/core";
import { approvedMailRecipients } from "./candidate-mail-approval.js";
import { nativeCampaignDeliverySql, nativeSentMailTimesSql } from "./recruiting-product-mail.js";
import { Prisma, type PrismaClient } from "@rakazo/db";

type Work = NonNullable<RecruitingCorrespondence["outboundWork"]>[number];
type Card = {
  id: string;
  request: unknown;
  result: unknown;
  effectStatus: string;
  cardStatus: string | null;
  answer: string | null;
  kind: string;
  at: Date;
  createdAt?: Date;
  messageId?: string;
};
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const emailKey = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");
const sameEmail = (left: unknown, email: string) => emailKey(left) === email && email.includes("@");
const includesEmail = (list: unknown, email: string) =>
  Array.isArray(list) && list.some((item) => sameEmail(item, email));
const recordValue = (record: Record<string, unknown>, email: string) => {
  const key = Object.keys(record).find((item) => sameEmail(item, email));
  return key === undefined ? undefined : record[key];
};

/** Project a real approval and its per-person provider receipts. A batch can have mixed outcomes. */
export function approvedOutreachWork(card: Card): Work[] {
  const result = obj(card.result);
  const request = obj(
    boundDirectApprovalDetails(card.request, "__rakazoCatalogTool")?.args ??
      catalogApprovalDetails(card.request, "__rakazoCatalogTool")?.args ??
      card.request,
  );
  const gmail = card.kind.endsWith("__send_message");
  const activation = card.kind.endsWith("__activate_campaign");
  const native = obj(obj(result.structuredContent).result);
  const evidence = gmail ? { ...result, gmailSend: true } : result;
  const recipients = approvedMailRecipients(evidence, request);
  if (activation && !recipients.length && Array.isArray(native.recipients))
    recipients.push(
      ...native.recipients.filter((item): item is string => typeof item === "string"),
    );
  const items = Array.isArray(result.emails) ? result.emails.map(obj) : [];
  const drafts = Array.isArray(request.emails) ? request.emails.map(obj) : [request];
  return [...new Set(recipients)].map((recipient) => {
    const draft = drafts.find((item) => includesEmail(item.to, recipient));
    const person = items.find((item) => sameEmail(item.to, recipient));
    const receipt = obj(obj(person ? person.result : result).structuredContent);
    let state: Work["state"] = "unconfirmed";
    if (
      card.cardStatus === "expired" ||
      card.answer === "deny" ||
      ["denied", "revoked", "cancelled"].includes(card.effectStatus)
    )
      state = "closed";
    else if (card.cardStatus === "pending") state = "approval";
    else if (
      person?.status === "not_sent" ||
      person?.status === "failed" ||
      card.effectStatus === "failed"
    )
      state = "not_sent";
    else if (
      receipt.sent === true &&
      sameEmail(receipt.to, recipient) &&
      typeof receipt.messageId === "string"
    )
      state = "sent";
    else if (
      activation &&
      includesEmail(native.emailed, recipient) &&
      typeof recordValue(obj(native.emailedAt), recipient) === "string"
    )
      state = "sent";
    else if (
      activation &&
      native.activated === true &&
      includesEmail(native.notEmailedYet, recipient)
    )
      state = "queued";
    else if (card.effectStatus === "approved" || card.effectStatus === "executing")
      state = "approved";
    return {
      id: card.id + ":" + recipient,
      messageId: card.messageId,
      recipient,
      subject: typeof draft?.subject === "string" ? draft.subject : null,
      state,
      at: card.at.toISOString(),
    };
  });
}

export async function readRoleMailWork(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
  threadId: string,
): Promise<Work[]> {
  const cards = await prisma.$queryRaw<Card[]>(Prisma.sql`
    SELECT e.id,card.id AS "messageId",e.kind,e.request,e.result,e.status AS "effectStatus",ask->>'status' AS "cardStatus",
      ask->>'answer' AS answer,e."updatedAt" AS at,e."createdAt" AS "createdAt"
    FROM recruiting_roles r JOIN runs op ON op."threadId"=r."sourceThreadId" AND op."userId"=r."userId" AND op."spaceId"=r."spaceId"
    JOIN external_effects e ON e."runId"=op.id AND e."spaceId"=op."spaceId"
    JOIN messages card ON card."runId"=op.id AND card."threadId"=op."threadId" AND card.role='bot'
    CROSS JOIN LATERAL jsonb_array_elements(card.blocks) ask
    WHERE r.id=${roleId} AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."sourceThreadId"=${threadId}
      AND ask->>'kind'='ask' AND ask->>'approvalEffectId'=e.id
      AND (e.result ? 'mailReplyApproval' OR EXISTS (
        SELECT 1 FROM mcp_servers source WHERE source."userId"=r."userId" AND source."spaceId"=r."spaceId"
          AND (source.endpoint=${GMAIL_MCP_ENDPOINT} AND e.kind='mcp__'||source.slug||'__send_message'
            OR source.endpoint=${INSTANTLY_MCP_ENDPOINT} AND e.kind='instantly__instantly__activate_campaign')))
    ORDER BY e."updatedAt" DESC,e.id DESC LIMIT 100
  `);
  const selections = await prisma.$queryRaw<
    { id: string; recipient: string; candidateKey: string; at: Date }[]
  >(Prisma.sql`
    SELECT m.id,ctx->>'name' AS recipient,ctx->>'reference' AS "candidateKey",m."createdAt" AS at
    FROM recruiting_roles r JOIN messages m ON m."threadId"=r."sourceThreadId" AND m.role='user'
    CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
    CROSS JOIN LATERAL (SELECT b#>'{recruitingContext,contact}' AS ctx) context
    WHERE r.id=${roleId} AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."sourceThreadId"=${threadId}
      AND ctx->>'intent'='email_draft' AND ctx->>'name' IS NOT NULL AND ctx->>'reference' IS NOT NULL
    ORDER BY m.seq DESC LIMIT 100
  `);
  const observedSends = cards.some((card) => card.kind.endsWith("__activate_campaign"))
    ? await prisma.$queryRaw<
        { campaignId: string; recipient: string; sentMs: number }[]
      >(Prisma.sql`
        SELECT c."campaignId",lower(sent.key) AS recipient,(extract(epoch FROM max(sent.value::timestamptz))*1000)::double precision AS "sentMs"
        FROM recruiting_role_campaigns c JOIN recruiting_roles r ON r.id=c."roleId" AND r."userId"=c."userId" AND r."spaceId"=c."spaceId"
        JOIN runs op ON op."threadId"=r."sourceThreadId" AND op."userId"=r."userId" AND op."spaceId"=r."spaceId"
        JOIN external_effects e ON e."runId"=op.id AND e."spaceId"=op."spaceId" AND ${nativeCampaignDeliverySql}
        CROSS JOIN LATERAL ${nativeSentMailTimesSql} sent
        WHERE r.id=${roleId} AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."sourceThreadId"=${threadId}
        GROUP BY c."campaignId",lower(sent.key)
      `)
    : [];
  const keyFor = (campaign: string, address: string) =>
    JSON.stringify([campaign, address.toLowerCase()]);
  const reviewed = new Set<string>();
  const sentAt = new Map(
    observedSends.map((receipt) => [keyFor(receipt.campaignId, receipt.recipient), receipt.sentMs]),
  );
  const rows = cards.flatMap((card) =>
    approvedOutreachWork(card).map((row) => {
      const result = obj(card.result);
      const campaignId =
        obj(result.instantlyActivationTarget).campaignId ??
        obj(obj(result.structuredContent).result).campaignId;
      if (typeof campaignId === "string") {
        const key = keyFor(campaignId, row.recipient);
        reviewed.add(key);
        if (
          row.state === "queued" &&
          card.createdAt &&
          (sentAt.get(key) ?? -Infinity) >= card.createdAt.getTime()
        )
          return { ...row, state: "contacted" as const };
      }
      return row;
    }),
  );
  // A campaign can hold a selected recipient and their own draft before an approval exists.
  const drafts = await prisma.$queryRaw<
    { id: string; campaignId: string; recipient: string; subject: string | null; at: Date }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (c."campaignId",lower(p.value->>'email')) c.id,c."campaignId",
      lower(p.value->>'email') AS recipient,c.state->'drafts'->lower(p.value->>'email')->>'subject' AS subject,c."updatedAt" AS at
    FROM recruiting_role_campaigns c JOIN recruiting_roles r ON r.id=c."roleId" AND r."userId"=c."userId" AND r."spaceId"=c."spaceId"
    CROSS JOIN LATERAL jsonb_each(COALESCE(c.state->'leads','{}'::jsonb)||COALESCE(c.state->'staged','{}'::jsonb)) p
    WHERE r.id=${roleId} AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."sourceThreadId"=${threadId}
      AND c.link IN ('own','sequence') AND nullif(trim(p.value->>'email'),'') IS NOT NULL
      AND (c.state->'staged' ? p.key OR c.state->'drafts' ? lower(p.value->>'email'))
    ORDER BY c."campaignId",lower(p.value->>'email'),c."updatedAt" DESC
  `);
  for (const draft of drafts) {
    if (reviewed.has(keyFor(draft.campaignId, draft.recipient))) continue;
    rows.push({
      id: draft.id + ":" + draft.recipient,
      recipient: draft.recipient,
      subject: draft.subject,
      at: draft.at.toISOString(),
      state: draft.subject ? "draft" : "requested",
    });
  }
  for (const selection of selections) {
    // Use the address-to-candidate binding reviewed on the card. Display names can collide.
    if (
      cards.some(
        (card) =>
          (card.createdAt ?? card.at) >= selection.at &&
          Object.values(obj(obj(card.request).candidateBindings)).some(
            (binding) => obj(binding).candidateKey === selection.candidateKey,
          ),
      )
    )
      continue;
    rows.push({
      id: selection.id,
      recipient: selection.recipient,
      at: selection.at.toISOString(),
      subject: null,
      state: "requested",
    });
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}
