import { MailReplySchema } from "@rakazo/contracts";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import type { Prisma } from "./client.js";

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

export function approvedMailRecipients(shown: unknown, request?: unknown): string[] {
  const evidence = shown as {
    mailReplyApproval?: unknown;
    gmailSend?: boolean;
    gmailReplyHeaders?: { replyThreadId?: string };
    instantlyActivationShown?: { recipients?: { email: string }[] };
  } | null;
  const reply = MailReplySchema.safeParse(evidence?.mailReplyApproval).data;
  let recipients = reply
    ? [...reply.to, ...reply.cc, ...reply.bcc]
    : (evidence?.instantlyActivationShown?.recipients ?? []).map((person) => person.email);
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

/** A role owns its correspondence. The account only learns whether another role has
 * finished reviewing a message from this exact recipient; neither its text nor role is exposed. */
export async function candidateMailSinceApproval(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: Scope,
  recipients: string[],
  createdAt: Date,
): Promise<"renew" | "wait" | undefined> {
  if (!recipients.length) return undefined;
  const [matches] = await tx.$queryRaw<{ changed: boolean | null; waiting: boolean | null }[]>`
    WITH received AS (
      SELECT email.role_id,
             (i."createdAt" AT TIME ZONE current_setting('TimeZone')) >=
               (${createdAt}::timestamp AT TIME ZONE 'UTC') AS newer,
             r.status IS DISTINCT FROM 'completed' AS pending,
             EXISTS (SELECT 1 FROM jsonb_array_elements(
               COALESCE(i.payload->'candidateMailChoice'->'roles', '[]'::jsonb)) role
               WHERE role->>'id'=${scope.roleId}) AS offered
      FROM conversation_sessions s JOIN session_inputs i ON i."sessionId"=s.id
      JOIN recruiting_inbox_messages email ON i.payload->>'wakeKey'='inbound-mail:' || email.id
      LEFT JOIN runs r ON r.id=i."operationId" AND r."threadId"=s."threadId"
        AND r."spaceId"=s."spaceId" AND r."userId"=s."userId"
      WHERE s."userId"=${scope.userId} AND s."spaceId"=${scope.spaceId}
        AND email.user_id=s."userId" AND email.space_id=s."spaceId" AND email.direction='received'
        AND i.kind='followUp' AND i.trigger='recruiting_checkin'
        AND lower(trim(COALESCE(substring(email.email->>'sender' from '<([^<>]+)>[[:space:]]*$'),
              email.email->>'sender'))) = ANY(${recipients}::text[])
        AND (email.role_id IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM recruiting_inbox_messages assigned
          WHERE assigned.user_id=email.user_id AND assigned.space_id=email.space_id
            AND assigned.source_id=email.source_id AND assigned.role_id IS NOT NULL
            AND assigned.origin_key=email.origin_key))
    )
    SELECT bool_or(newer AND (role_id IS NOT DISTINCT FROM ${scope.roleId} OR offered)) changed,
           bool_or(pending AND role_id IS NOT NULL AND role_id IS DISTINCT FROM ${scope.roleId}) waiting
    FROM received
  `;
  if (matches?.changed) return "renew";
  if (matches?.waiting) return "wait";
  return undefined;
}
