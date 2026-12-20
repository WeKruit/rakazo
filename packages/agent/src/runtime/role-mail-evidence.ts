import {
  type MailReply,
  MailReplySchema,
  MessageBlock,
  RecruitingCorrespondenceSchema,
} from "@rakazo/contracts";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import type { Prisma, PrismaClient } from "@rakazo/db"
import type { ConversationSessionKey } from "@rakazo/domain/conversations";
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import addressparser from "nodemailer/lib/addressparser";
import { readableCandidateMail } from "@rakazo/adapters/modules/candidate-mail-role-matches";

const recentMessages = 16;

const recentRecruiterMessages = 12;


async function recruiterHistory(tx: Prisma.TransactionClient, threadId: string) {
  // Card presses that answer an ordinary question write a native user message. Mail,
  // tool output and simulated user messages from other bots are separate sources.
  const where = { threadId, role: "user", botId: null, externalTranscriptFor: null };
  const select = {
    seq: true,
    createdAt: true,
    blocks: true,
    replies: {
      where: { threadId, role: "bot", clientNonce: { startsWith: "approval-question:" } },
      select: { id: true },
      take: 1,
    },
  } as const;
  const [first, latest] = await Promise.all([
    tx.message.findFirst({ where, select, orderBy: { seq: "asc" } }),
    tx.message.findMany({
      where,
      select,
      orderBy: { seq: "desc" },
      take: recentRecruiterMessages + 1,
    }),
  ]);
  const recent = latest.slice(0, recentRecruiterMessages).reverse();
  const originals = first && first.seq !== recent[0]?.seq ? [first, ...recent] : recent;
  return {
    scope:
      "Recruiter's own words in this role, oldest first. A submitted card answer is recorded human input even if an earlier tool attempt was interrupted. Apply the scope the recruiter gave each term. These are historical sources for the role terms and decisions. An already answered question has no new request here; use the current input to decide which action is pending.",
    earlierMessagesOmitted:
      latest.length > recentRecruiterMessages && latest.at(-1)?.seq !== first?.seq,
    messages: originals.flatMap((m) => {
      const blocks = MessageBlock.array().parse(m.blocks);
      const words = blocks.filter((b) => b.kind === "text");
      const attachments = blocks.filter((b) => b.kind === "file" || b.kind === "image");
      const text = words.map((block) => block.text).join("\n");
      return text || attachments.length
        ? [
            {
              at: m.createdAt.toISOString(),
              kind: words.some((b) => b.cardAnswer) ? "submitted card answer" : "recruiter message",
              ...(m.replies.length ? { alreadyAnsweredInChat: true } : {}),
              text,
              textIsExcerpt: false,
              ...(attachments.length ? { attachments } : {}),
            },
          ]
        : [];
    }),
  };
}

async function ownedEvidenceRole(tx: Prisma.TransactionClient, key: ConversationSessionKey) {
  const owner = { userId: key.userId, spaceId: key.spaceId };
  const thread = await tx.thread.findFirst({
    where: {
      ...owner,
      id: key.threadId,
      OR: [
        { groupId: null, botId: key.botId },
        { group: { ...owner, archivedAt: null, members: { some: { botId: key.botId } } } },
      ],
    },
    select: {
      activeRecruitingRole: {
        select: {
          id: true,
          sourceThreadId: true,
          archivedAt: true,
          userId: true,
          spaceId: true,
        },
      },
    },
  });
  const role = thread?.activeRecruitingRole;
  if (
    !role ||
    role.archivedAt ||
    role.sourceThreadId !== key.threadId ||
    role.userId !== key.userId ||
    role.spaceId !== key.spaceId
  )
    return null;
  return role;
}

/** The authenticated recruiter sources for a newly arrived message in this role. */
export function readRoleRecruiterHistory(db: PrismaClient, key: ConversationSessionKey) {
  return db.$transaction(
    async (tx) => ((await ownedEvidenceRole(tx, key)) ? recruiterHistory(tx, key.threadId) : null),
    { isolationLevel: "RepeatableRead" },
  );
}

/** A role's own indexed originals, including correspondence whose notification is still queued. */
export async function readRoleMailEvidence(
  db: PrismaClient,
  key: ConversationSessionKey,
  { includeText = true }: { includeText?: boolean } = {},
) {
  return (await readRoleEvidence(db, key, includeText))?.roleInbox ?? null;
}

/** Fresh originals for a resumed mail approval, from the role which owns the reply. */
export function readRoleReplyApprovalEvidence(
  db: PrismaClient,
  key: ConversationSessionKey,
  original: unknown,
) {
  const anchor = MailReplySchema.shape.inReplyTo.safeParse(original);
  return readRoleEvidence(db, key, false, { anchor: anchor.success ? anchor.data : null });
}

async function readRoleEvidence(
  db: PrismaClient,
  key: ConversationSessionKey,
  includeText: boolean,
  approval?: { anchor: MailReply["inReplyTo"] | null },
) {
  const owner = { userId: key.userId, spaceId: key.spaceId };
  return db.$transaction(
    async (tx) => {
      const role = await ownedEvidenceRole(tx, key);
      const accountConversation = !role && !approval && await tx.thread.findFirst({
        where: { ...owner, id: key.threadId, groupId: recruitingGlobalGroupId(owner),
          group: { ...owner, archivedAt: null, members: { some: { botId: key.botId } } } },
        select: { id: true },
      });
      if (!role && !accountConversation) return null;
      const asOf = new Date().toISOString();
      const anchor = approval?.anchor;
      const sender = anchor?.sender
        ? addressparser(anchor.sender)[0]?.address?.trim().toLowerCase()
        : undefined;
      const rows =
        approval && (!anchor || !sender || (anchor.roleId && anchor.roleId !== role?.id))
          ? []
          : await tx.recruitingInboxMessage.findMany({
              where: {
                ...owner,
                ...(role ? { roleId: role.id } : { roleId: null, threadId: key.threadId }),
                sourceKind: "observed",
                ...(anchor
                  ? {
                      sourceId: anchor.sourceId,
                      OR: [
                        { email: { path: ["providerMessageId"], equals: anchor.emailId } },
                        ...(anchor.inboxKey ? [{ threadKey: anchor.inboxKey }] : []),
                      ],
                    }
                  : {}),
                direction: { in: ["received", "sent"] },
              },
              orderBy: [{ messageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
              take: recentMessages + 1,
              select: { email: true, dedupeKey: true },
            });
      const seen = new Set<string>();
      const originals = rows
        .slice(0, recentMessages)
        .filter((row) => {
          if (seen.has(row.dedupeKey)) return false;
          seen.add(row.dedupeKey);
          return true;
        })
        .map((row) => RecruitingCorrespondenceSchema.shape.emails.element.parse(row.email));
      const visible = role ? await readableCandidateMail(
        tx,
        { ...owner, email: "", isDeploymentOwner: false },
        role.id,
        originals,
      ) : new Set(originals);
      const messages = originals
        .filter((m) => visible.has(m))
        .filter(
          (m) =>
            !approval ||
            (m.direction === "received" ? [m.sender] : m.recipients).some(
              (v) => v && addressparser(v).some((a) => a.address?.trim().toLowerCase() === sender),
            ),
        )
        .map((m) => {
          const original = includeText ? m.body : null;
          const body =
            original && /<\/?[a-z][^>]*>/i.test(original) ? htmlToPlainText(original) : original;
          return {
            at: m.date,
            direction: m.direction,
            from: m.sender,
            to: m.recipients,
            subject: m.subject,
            ...(includeText && {
              sourceId: m.sourceId,
              providerMessageId: m.providerMessageId,
              providerThreadId: m.providerThreadId,
              originalProviderMessageId: m.originalProviderMessageId,
              attachments: m.attachments,
              receivedFiles: m.receivedFiles,
              cc: m.cc,
            }),
            ...(includeText && body
              ? {
                  text: body,
                  textIsExcerpt: m.snippet,
                }
              : {}),
          };
        });
      const receivedCounts = new Map<string, number>();
      for (const message of messages) {
        if (message.direction !== "received" || !message.from) continue;
        const address = addressparser(message.from)[0]?.address?.trim().toLowerCase();
        if (address) receivedCounts.set(address, (receivedCounts.get(address) ?? 0) + 1);
      }
      const addresses = new Set([...receivedCounts.keys(), ...(sender ? [sender] : [])]);
      const stopKeys = [...addresses].flatMap(email =>
        [JSON.stringify([key.spaceId, key.userId, email]), ...(role ? [JSON.stringify([key.spaceId, key.userId, email, role.id])] : [])]
          .map(value => "outreach-contact-stop:" + value));
      const contactStops = stopKeys.length ? await tx.externalEffect.findMany({
        where: { spaceId: key.spaceId, kind: "outreach_contact_stop", status: "completed", idempotencyKey: { in: stopKeys }, run: { userId: key.userId } },
        select: { id: true, request: true, result: true },
      }) : [];
      return {
        roleInbox: {
          asOf,
          scope: approval
            ? ("original correspondence for this reply approval" as const)
            : role ? ("stored role inbox" as const) : ("stored correspondence in this account conversation" as const),
          ...(approval
            ? {
                correspondent: sender ?? null,
                purpose:
                  "This notification covers this reply’s delivery outcome only. Other conversations have their own notifications.",
              }
            : {}),
          ...(contactStops.length ? { contactStopEvidence: "These completed receipts are current contact restrictions. Apply their recorded scope even when earlier correspondence describes a different state." } : {}),
          activeContactStops: contactStops.map(row => ({
            receiptId: row.id,
            email: (row.request as { email: string }).email,
            roleId: (row.request as { roleId?: string }).roleId ?? null,
            stoppedAt: (row.result as { stoppedAt: string }).stoppedAt,
          })),
          receivedMessagesInViewBySender: Object.fromEntries(receivedCounts),
          hasEarlierMessages: rows.length > recentMessages,
          messages,
        },
        ...(approval ? { recruiterHistory: await recruiterHistory(tx, key.threadId) } : {}),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
