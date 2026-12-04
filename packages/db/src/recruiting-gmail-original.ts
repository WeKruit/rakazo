import type { Actor, MailReply, RecruitingCorrespondence } from "@rakazo/contracts";
import { boundDirectApprovalDetails } from "@rakazo/core";
import { Prisma, type PrismaClient } from "./client.js";
import { projectRecruitingInboxInTransaction } from "./recruiting-global-inbox.js";
import { IsolationError } from "./scope.js";

type Owner = Pick<Actor, "userId" | "spaceId">;
type Email = RecruitingCorrespondence["emails"][number];
type Original = Pick<MailReply["inReplyTo"], "inboxKey" | "roleId" | "receivedContent">;

/** Record only the message actually read from the pinned Gmail connection in this role. */
export async function recordRoleGmailOriginal(
  db: PrismaClient,
  scope: Owner & { threadId: string; roleId: string },
  revision: string | number | undefined,
  email: Email,
) {
  if (
    typeof revision !== "string" ||
    !email.eaccount ||
    !email.providerThreadId ||
    email.direction !== "received"
  )
    throw new IsolationError();
  await db.$transaction(async (tx) => {
    const [allowed] = await tx.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM connections c
        JOIN threads t ON t.id=${scope.threadId} AND t."userId"=c."userId" AND t."spaceId"=c."spaceId"
        JOIN recruiting_roles r ON r."sourceThreadId"=t.id AND t."activeRecruitingRoleId"=r.id
      WHERE c.id=${email.sourceId} AND c."userId"=${scope.userId} AND c."spaceId"=${scope.spaceId}
        AND lower(c.provider)='gmail' AND c.status='connected' AND c."connectorId"='composio' AND c."providerRef"=${revision}
        AND r.id=${scope.roleId} AND r."archivedAt" IS NULL FOR NO KEY UPDATE OF c FOR SHARE OF t,r`;
    if (!allowed) throw new IsolationError();
    const known = await tx.$queryRaw<{ roleId: string | null; original: boolean; full: boolean }[]>`
      SELECT role_id AS "roleId",
        bool_or(direction='received' AND email->>'providerMessageId'=${email.providerMessageId}) AS original,
        bool_or(direction='received' AND email->>'providerMessageId'=${email.providerMessageId}
          AND email->>'snippet'='false' AND length(email->>'body')>0) AS full
      FROM recruiting_inbox_messages WHERE user_id=${scope.userId} AND space_id=${scope.spaceId}
        AND source_id=${email.sourceId} AND organization_id IS NULL AND source_kind='observed'
        AND email->>'providerThreadId'=${email.providerThreadId} AND lower(email->>'eaccount')=lower(${email.eaccount})
      GROUP BY role_id`;
    const here = known.find((row) => row.roleId === scope.roleId);
    if (
      !here?.original &&
      known.some(
        (row) => row.roleId !== null && row.roleId !== scope.roleId && (!here || row.original),
      )
    )
      throw new IsolationError();
    if (here?.full && (email.snippet || !email.body.trim())) return;
    await projectRecruitingInboxInTransaction(tx, scope, {
      roleId: scope.roleId,
      observedAt: new Date(),
      emails: [email],
    });
  });
}

/** Resolve older cards solely from their native effect, original role, and exact indexed incoming message. */
export async function readGmailOriginals(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Owner,
  cards: { effectId: string; request: unknown; draft: MailReply }[],
) {
  const anchors = cards.flatMap(({ effectId, request, draft }) => {
    const direct = boundDirectApprovalDetails(request, "__rakazoCatalogTool");
    if (
      draft.inReplyTo.inboxKey ||
      !draft.from ||
      !draft.inReplyTo.threadId ||
      direct?.route.connectorId !== "composio" ||
      direct.route.toolName.toUpperCase() !== "GMAIL_REPLY_TO_THREAD" ||
      direct.route.resourceId !== draft.inReplyTo.sourceId ||
      direct.args.thread_id !== draft.inReplyTo.threadId ||
      typeof direct.route.resourceRevision !== "string"
    )
      return [];
    return [
      {
        effectId,
        roleId: draft.inReplyTo.roleId ?? null,
        resourceId: direct.route.resourceId,
        revision: direct.route.resourceRevision,
        mailbox: draft.from,
        thread: draft.inReplyTo.threadId,
        message: draft.inReplyTo.emailId,
      },
    ];
  });
  const projected = new Map<string, Original>();
  const originalContent = new Map(
    cards.map(({ effectId, draft }) => [effectId, draft.inReplyTo.receivedContent]),
  );
  if (!anchors.length) return projected;
  const rows = await db.$queryRaw<
    {
      effectId: string;
      roleId: string;
      key: string;
      body: string | null;
      snippet: boolean;
    }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (x."effectId") x."effectId", r.id AS "roleId", i.thread_key AS key,
      i.email->>'body' AS body, COALESCE(i.email->>'snippet','true')='true' AS snippet
    FROM jsonb_to_recordset(${JSON.stringify(anchors)}::jsonb) x("effectId" text, "roleId" text,
      "resourceId" text, revision text, mailbox text, thread text, message text)
    JOIN external_effects e ON e.id=x."effectId" AND e."spaceId"=${actor.spaceId}
      AND (e.result->'mailReplyApproval' IS NULL OR
        (e.result #>> '{mailReplyApproval,inReplyTo,sourceId}'=x."resourceId" AND
         e.result #>> '{mailReplyApproval,inReplyTo,threadId}'=x.thread AND
         e.result #>> '{mailReplyApproval,inReplyTo,emailId}'=x.message AND
         lower(e.result #>> '{mailReplyApproval,from}')=lower(x.mailbox)))
    JOIN runs n ON n.id=e."runId" AND n."userId"=${actor.userId} AND n."spaceId"=${actor.spaceId}
    JOIN recruiting_roles r ON r."sourceThreadId"=n."threadId" AND r."spaceId"=n."spaceId" AND r."userId"=n."userId"
      AND (x."roleId" IS NULL OR x."roleId"=r.id)
    JOIN connections c ON c.id=x."resourceId" AND c."spaceId"=n."spaceId" AND c."userId"=n."userId"
      AND c."connectorId"='composio' AND lower(c.provider)='gmail' AND c."providerRef"=x.revision
    JOIN recruiting_inbox_messages i ON i.role_id=r.id AND i.space_id=n."spaceId" AND i.user_id=n."userId"
      AND i.source_id=c.id AND i.organization_id IS NULL AND i.direction='received' AND i.source_kind='observed'
      AND i.thread_key IS NOT NULL AND i.email->>'providerMessageId'=x.message AND i.email->>'providerThreadId'=x.thread
      AND lower(i.email->>'eaccount')=lower(x.mailbox)
    ORDER BY x."effectId",i.observed_at DESC,i.id`);
  for (const row of rows)
    projected.set(row.effectId, {
      roleId: row.roleId,
      inboxKey: row.key,
      ...(row.body?.trim() && originalContent.get(row.effectId)?.isSnippet !== false
        ? { receivedContent: { text: row.body, isSnippet: row.snippet } }
        : {}),
    });
  return projected;
}
