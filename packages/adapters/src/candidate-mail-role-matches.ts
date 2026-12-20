import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { type Prisma, type PrismaClient } from "@rakazo/db"
import { otherCampaignsThatEmailed } from "@rakazo/domain/mail"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import addressparser from "nodemailer/lib/addressparser";
import { openRecruitingRoles } from "./recruiting/roles/open-recruiting-roles.js";

type Email = RecruitingCorrespondence["emails"][number];
type MailIdentity = Pick<
  Email,
  | "sourceId"
  | "providerMessageId"
  | "providerThreadId"
  | "originalProviderMessageId"
  | "eaccount"
  | "campaignId"
  | "sender"
  | "direction"
> & { date?: string | null };

type Role = { id: string; title: string; sourceThreadId: string };
const roleFields = { id: true, title: true, sourceThreadId: true } as const;
const address = (value: string) => addressparser(value)[0]?.address?.trim().toLowerCase();

/** A recruiter's confirmed correction owns the referenced original and later letters in that
 * original thread from this same correspondent. Other mail stays with its earlier assignment. */
async function correctedThreadRoles(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Actor,
  mails: MailIdentity[],
  sender: string,
) {
  const first = mails[0]!;
  const requested = mails.map((mail, i) => ({
    i,
    message: mail.providerMessageId,
    thread: mail.providerThreadId ?? null,
    original: mail.originalProviderMessageId ?? null,
    date: mail.date ?? null,
  }));
  return db.$queryRaw<{ i: number; roleId: string }[]>`
    SELECT DISTINCT ON (q.i) q.i, card->>'answer' AS "roleId"
    FROM jsonb_to_recordset(${JSON.stringify(requested)}::jsonb)
      AS q(i integer,message text,thread text,original text,date timestamptz)
    JOIN recruiting_inbox_messages original ON original.user_id=${actor.userId} AND original.space_id=${actor.spaceId}
    JOIN threads home ON home.id=original.thread_id
      AND home."spaceId"=original.space_id AND home."userId"=original.user_id
    JOIN events press ON press."threadId"=home.id AND press."spaceId"=home."spaceId"
      AND press.type='thread.choice' AND press.payload->>'answeredByUserId'=home."userId"
    JOIN messages m ON m.id=press.payload->>'messageId' AND m."threadId"=home.id
      AND m."runId"=press."runId" AND m.role='bot'
    CROSS JOIN LATERAL (SELECT m.blocks->((press.payload->>'askIndex')::int) AS card) accepted
    JOIN recruiting_inbox_messages correction ON correction.id=card->>'candidateMailInboxId'
      AND correction.thread_id=home.id AND correction.source_id=original.source_id
    WHERE original.role_id IS NULL
      AND home."groupId"=${recruitingGlobalGroupId(actor)} AND original.source_id=${first.sourceId}
      AND lower(trim(original.email->>'eaccount'))=${first.eaccount!.trim().toLowerCase()}
      AND lower(trim(COALESCE(substring(original.email->>'sender' from '<([^<>]+)>[[:space:]]*$'),original.email->>'sender')))=${sender}
      AND card @> jsonb_build_object('kind','ask','status','answered','supersedesCandidateMailInboxId',original.id)
      AND (original.email->>'providerMessageId'=q.message
        OR (press."createdAt" < (q.date AT TIME ZONE 'UTC') AND
          (original.email->>'providerThreadId'=q.thread
           OR original.email->>'providerMessageId'=q.original)))
    ORDER BY q.i, press.seq DESC
  `;
}

type Db = Prisma.TransactionClient;
type Prior = {
  id: string;
  roleId: string;
  email: Pick<
    Email,
    "direction" | "eaccount" | "sender" | "recipients" | "providerMessageId" | "providerThreadId"
  >;
};

/** Resolve one correspondent in one connected mailbox. All originals share the same
 * contact directory; canonical deliveries and recruiter corrections remain message-specific. */
async function matchMailbox(db: Db, actor: Actor, mails: MailIdentity[], sender: string) {
  const first = mails[0]!;
  const owner = { userId: actor.userId, spaceId: actor.spaceId };
  const threads = [
    ...new Set(mails.flatMap((m) => (m.providerThreadId ? [m.providerThreadId] : []))),
  ];
  const references = [
    ...new Set(
      mails.flatMap((m) => [m.providerMessageId, m.originalProviderMessageId].filter((id): id is string => !!id)),
    ),
  ];
  const rows = await db.$queryRaw<(Prior & { senderSearch: boolean; at: Date | null; campaign: string | null })[]>`
    SELECT id, role_id AS "roleId", search_text ILIKE ('%' || ${sender} || '%') AS "senderSearch",
      COALESCE(message_at, observed_at) AS at, email->>'campaignId' AS campaign,
      jsonb_build_object(
      'direction', email->'direction', 'eaccount', email->'eaccount',
      'sender', email->'sender', 'recipients', email->'recipients',
      'providerMessageId', email->'providerMessageId', 'providerThreadId', email->'providerThreadId') AS email
    FROM recruiting_inbox_messages WHERE user_id=${owner.userId} AND space_id=${owner.spaceId}
      AND source_id=${first.sourceId} AND role_id IS NOT NULL AND source_kind='observed'
      AND lower(email->>'eaccount')=${first.eaccount!.toLowerCase()}
      AND (email->>'providerThreadId'=ANY(${threads}::text[])
        OR email->>'providerMessageId'=ANY(${references}::text[])
        OR (direction='sent' AND search_text ILIKE ('%' || ${sender} || '%')))
  `;
  const involved = rows.filter(
    ({ email }) =>
      address(email.sender ?? "") === sender ||
      (email.direction === "sent" &&
        email.recipients.some((to) =>
          addressparser(to).some((a) => a.address?.toLowerCase() === sender),
        )),
  );
  const wakes = involved
    .filter((r) => r.email.direction !== "sent")
    .map((r) => "inbound-mail:" + r.id);
  const canonical = wakes.length
    ? await db.$queryRaw<{ wake: string; role: string }[]>`
    SELECT DISTINCT i.payload->>'wakeKey' AS wake,t."activeRecruitingRoleId" AS role
    FROM session_inputs i JOIN conversation_sessions s ON s.id=i."sessionId"
    JOIN threads t ON t.id=s."threadId" WHERE s."spaceId"=${actor.spaceId} AND s."userId"=${actor.userId}
      AND i.payload->>'wakeKey'=ANY(${wakes}::text[]) AND t."activeRecruitingRoleId" IS NOT NULL
  `
    : [];
  const assigned = new Set(canonical.map((r) => JSON.stringify([r.wake, r.role])));
  const byThread = new Map<string, Prior[]>(),
    byId = new Map<string, Prior[]>();
  const sentRoles = new Set<string>();
  const sends: { roleId: string; at: number; campaign: string }[] = [];
  const index = (map: Map<string, Prior[]>, id: string, row: Prior) => {
    const prior = map.get(id);
    if (prior) prior.push(row);
    else map.set(id, [row]);
  };
  for (const row of involved) {
    if (row.email.direction === "sent") {
      // Evidence selected only through another letter's thread is local to that letter.
      if (row.senderSearch) {
        sentRoles.add(row.roleId);
        if (row.at && row.campaign)
          sends.push({ roleId: row.roleId, at: row.at.getTime(), campaign: row.campaign });
      }
    } else if (!assigned.has(JSON.stringify(["inbound-mail:" + row.id, row.roleId]))) continue;
    if (row.email.providerThreadId) index(byThread, row.email.providerThreadId, row);
    index(byId, row.email.providerMessageId, row);
  }
  const exact = mails.map((m) => {
    const linked = [
      ...(byThread.get(m.providerThreadId ?? "") ?? []),
      ...(byId.get(m.originalProviderMessageId ?? "") ?? []),
      ...(byId.get(m.providerMessageId ?? "") ?? []),
    ];
    const same = linked.filter((r) => r.email.providerMessageId === m.providerMessageId);
    if (same.length) return new Set(same.map((r) => r.roleId));
    // A campaign mail service tags a reply with a campaign and thread by its own guess when the
    // person is a lead in several campaigns on this mailbox, ours or another account's (Instantly
    // attributes it to the "most relevant" or most recently contacted campaign:
    // help.instantly.ai/en/articles/8797578). Stage 12-18 tagged replies to a role's letter with
    // the campaign that wrote before it. Our own campaign sends are the record: when the latest one
    // before the reply is another campaign than the tag, that role gets it.
    if (m.campaignId) {
      const latest = sends
        .filter((x) => !m.date || x.at <= Date.parse(m.date))
        .reduce<(typeof sends)[number] | undefined>((a, b) => (!a || b.at > a.at ? b : a), undefined);
      if (latest && latest.campaign !== m.campaignId) return new Set([latest.roleId]);
    }
    return new Set(linked.map((r) => r.roleId));
  });
  if (exact.some((ids) => ids.size)) {
    for (const correction of await correctedThreadRoles(db, actor, mails, sender))
      if (exact[correction.i]?.size) exact[correction.i] = new Set([correction.roleId]);
  }
  const unresolved = mails.filter((_, i) => !exact[i]!.size);
  const directory = unresolved.length
    ? await db.recruitingRole.findMany({
        where: {
          ...openRecruitingRoles(actor),
          candidates: {
            some: {
              OR: [
                { contactEmail: { equals: sender, mode: "insensitive" } },
                { occurrences: { some: { email: { equals: sender, mode: "insensitive" } } } },
              ],
            },
          },
        },
        select: roleFields,
      })
    : [];
  const sharedCampaigns = unresolved.length
    ? await otherCampaignsThatEmailed(db, actor, [], [sender], 100)
    : [];
  const campaignIds = [
    ...new Set([
      ...sharedCampaigns,
      ...unresolved.flatMap((m) => (m.campaignId ? [m.campaignId] : [])),
    ]),
  ];
  const bindings = campaignIds.length
    ? await db.recruitingRoleCampaign.findMany({
        where: {
          ...owner,
          mcpServerId: first.sourceId,
          campaignId: { in: campaignIds },
          eaccount: { equals: first.eaccount!, mode: "insensitive" },
        },
        select: { roleId: true, campaignId: true },
      })
    : [];
  const possible = new Set([
    ...sentRoles,
    ...exact.flatMap((s) => [...s]),
    ...bindings.flatMap((b) => (b.roleId ? [b.roleId] : [])),
  ]);
  const weak = new Set([
    ...sentRoles,
    ...directory.map((r) => r.id),
    ...bindings.flatMap((b) => b.roleId && sharedCampaigns.includes(b.campaignId) ? [b.roleId] : []),
  ]);
  const needOpenRoles = unresolved.length > 0 && (weak.size > 0 || bindings.length > 0);
  const roles = needOpenRoles || possible.size
    ? await db.recruitingRole.findMany({
        where: { ...openRecruitingRoles(actor), ...(needOpenRoles ? {} : { id: { in: [...possible] } }) },
        select: roleFields,
      })
    : [];
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const history = new Set([...weak].filter((id) => roleById.has(id)));
  const found = mails.map((m, i) => {
    const linked = exact[i]!;
    if (linked.size) return [...linked].flatMap((id) => roleById.get(id) ?? []);
    if (m.campaignId) {
      // Without a known original thread, a campaign still outranks address recency.
      // A deleted or archived campaign owner must not fall through to a different role.
      const campaign = bindings.filter((b) => b.campaignId === m.campaignId);
      if (campaign.length)
        return campaign.flatMap((b) => (b.roleId ? roleById.get(b.roleId) ?? [] : []));
      // Legacy one-off campaigns have no binding. Require this account's send receipt.
      if (!sharedCampaigns.includes(m.campaignId)) return [];
    }
    return history.size ? roles : [];
  });
  // Candidate mail goes only to a role's mail path, never to Kruit (user rule 2026-12-13 16:39).
  // When records tie the correspondent to several roles, the role that corresponded with them
  // most recently takes it; the newest role when none has.
  const tied = [...new Set(found.filter((r) => r.length > 1).flatMap((r) => r.map((role) => role.id)))];
  if (!tied.length) return found;
  const order = await db.$queryRaw<{ roleId: string }[]>`
    SELECT r.id AS "roleId" FROM recruiting_roles r
    LEFT JOIN LATERAL (SELECT max(COALESCE(m.message_at, m.observed_at)) AS at FROM recruiting_inbox_messages m
      WHERE m.role_id=r.id AND m.user_id=${owner.userId} AND m.space_id=${owner.spaceId}
        AND m.search_text ILIKE ('%' || ${sender} || '%')) mail ON true
    LEFT JOIN LATERAL (SELECT max(v."createdAt") AS at FROM recruiting_role_revisions v WHERE v."roleId"=r.id) rev ON true
    WHERE r.id = ANY(${tied}::text[])
    ORDER BY mail.at DESC NULLS LAST, rev.at DESC NULLS LAST, r.id`;
  const rank = new Map(order.map((row, i) => [row.roleId, i]));
  return found.map((r) =>
    r.length > 1 ? [r.reduce((best, role) => ((rank.get(role.id) ?? 1e9) < (rank.get(best.id) ?? 1e9) ? role : best))] : r,
  );
}

export async function matchingCandidateMailRoles(
  db: Db,
  actor: Actor,
  mail: MailIdentity,
): Promise<Role[]> {
  const sender = address(mail.sender ?? "");
  if (!sender || !mail.providerMessageId || !mail.eaccount) return [];
  return (await matchMailbox(db, actor, [mail], sender))[0]!;
}

export async function readableCandidateMail<T extends MailIdentity>(
  db: Db,
  actor: Actor,
  roleId: string,
  mails: T[],
): Promise<Set<T>> {
  const readable = new Set<T>();
  const groups = new Map<string, { sender: string; mails: T[] }>();
  for (const mail of mails) {
    const sender = address(mail.sender ?? "");
    if (mail.direction !== "received") {
      readable.add(mail);
      continue;
    }
    if (!sender || !mail.sourceId) continue;
    const key = JSON.stringify([sender, mail.sourceId, mail.eaccount?.toLowerCase()]);
    const group = groups.get(key);
    if (group) group.mails.push(mail);
    else groups.set(key, { sender, mails: [mail] });
  }
  for (const { sender, mails: group } of groups.values()) {
    const valid = group.filter((m) => m.providerMessageId && m.eaccount);
    if (!valid.length) continue;
    const matches = await matchMailbox(db, actor, valid, sender);
    for (const [i, found] of matches.entries())
      if (found.length === 1 && found[0]!.id === roleId) readable.add(valid[i]!);
  }
  return readable;
}

export async function roleMayReadCandidateMail(
  db: PrismaClient,
  actor: Actor,
  roleId: string,
  mail: MailIdentity,
) {
  return (await readableCandidateMail(db, actor, roleId, [mail])).has(mail);
}
