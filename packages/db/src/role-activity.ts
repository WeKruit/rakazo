import type { Actor } from "@rakazo/contracts";
import type { ConversationWork } from "./background-work.js";
import { conversationWorkFor } from "./background-work.js";
import type { PrismaClient } from "./client.js";
import { originalRecruiterMessageId } from "./messages.js";
import { gmailDelivery } from "./recruiting-gmail-send-records.js";
import { campaignSendReceipt } from "./mail-replies.js";
import { type RecruitingRequestProgress, confirmedSearchRunning, roleRequestFacts } from "./recruiting-request-progress.js";

// What each role is doing and what changed in it, as counts read from its records (P9: no stage
// is derived, nothing reads words). The run facts and the role link read this one source, so
// the main chat, the role link and the role's own chat say the same thing (E16, E17).

type ActivityDb = Pick<
  PrismaClient,
  "$queryRaw" | "user" | "run" | "thread" | "externalEffect" | "message"
>;

/** The people search running for a conversation, from the one work read, if any. */
export function roleSearch(
  work: ConversationWork | undefined,
): { startedAt: string | null; estimateMs: number | null } | null {
  const search = work?.background.find((task) => task.kind === "agent_run");
  return search
    ? { startedAt: search.startedAt ?? null, estimateMs: search.estimateMs ?? null }
    : null;
}

export interface RoleActivity {
  roleId: string;
  title: string;
  threadId: string;
  progress: RecruitingRequestProgress;
  hasSavedCandidates?: true;
  previousSearchStop?: { at: string; savedPeople: number };
  /** A people search is running for the role: when it started and its estimate, if any. */
  search: { startedAt: string | null; estimateMs: number | null } | null;
  /** A turn in the role's conversation is paused on the recruiter's answer or approval. */
  waitingOnRecruiter: boolean;
  /** Changes since `since`, when it was given. */
  since?: {
    at: string;
    /** Emails that left: one per mailbox send or reply, never a campaign approval. */
    emailsSent: number;
    /** People approved for a campaign send; the mail service sends them later (UTC day limits). */
    emailsApprovedToSend: number;
    repliesReceived: number;
    /**
     * What the recruiter typed in this role's own chat since then, verbatim, each with the role's
     * latest reply to it: one assistant to the recruiter, so the main chat knows what was just
     * said there (12-06 play: "send it to Dylan at that address" in the main chat, right after
     * the draft and address were given in the role chat, got a form asking for both again).
     */
    roleChat?: { at: string; recruiter: string; reply?: string; forwarded?: true }[];
  };
}

const ROLE_CHAT_TURNS = 3;
const ROLE_CHAT_MESSAGES = 30;
const ROLE_CHAT_RECRUITER_CHARS = 800;
const ROLE_CHAT_REPLY_CHARS = 1_500;

function messageWords(blocks: unknown, limit: number): string {
  const text = (Array.isArray(blocks) ? blocks : [])
    .flatMap((block) =>
      block && typeof block === "object" && block.kind === "text" && typeof block.text === "string"
        ? [block.text.trim()]
        : block && typeof block === "object" && block.kind === "ask" && typeof block.text === "string"
          ? [`[card] ${block.text.trim()}`]
          : [],
    )
    .filter(Boolean)
    .join("\n\n");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** The recruiter's own messages in the role chat since `since`, each with the reply that followed. */
async function roleChatSince(
  prisma: ActivityDb,
  threadId: string,
  since: Date,
): Promise<NonNullable<NonNullable<RoleActivity["since"]>["roleChat"]>> {
  // The newest messages bound the read on a long absence; only the last few turns are kept.
  const rows = (
    await prisma.message.findMany({
      where: { threadId, createdAt: { gt: since }, role: { in: ["user", "bot"] } },
      orderBy: { seq: "desc" },
      take: ROLE_CHAT_MESSAGES,
      select: { role: true, botId: true, blocks: true, clientNonce: true, createdAt: true },
    })
  ).reverse();
  const turns: { at: string; recruiter: string; reply?: string; forwarded?: true }[] = [];
  for (const row of rows) {
    if (row.role === "user") {
      if (row.botId) continue;
      // A message Kruit forwarded here is already in the main chat, but the role's answer to it
      // is not (injection recheck 12-11: the role told the recruiter the posting held a note
      // aimed at AI assistants; asked "anything look off?", Kruit said it had not read the page).
      const forwarded = Boolean(originalRecruiterMessageId(row.clientNonce));
      const recruiter = messageWords(row.blocks, ROLE_CHAT_RECRUITER_CHARS);
      if (recruiter)
        turns.push({ at: row.createdAt.toISOString(), recruiter, ...(forwarded ? { forwarded: true as const } : {}) });
      continue;
    }
    const turn = turns.at(-1);
    const reply = messageWords(row.blocks, ROLE_CHAT_REPLY_CHARS);
    if (turn && reply) turn.reply = reply;
  }
  // A forwarded message the role has not answered yet adds nothing the main chat lacks.
  return turns.filter((turn) => !turn.forwarded || turn.reply).slice(-ROLE_CHAT_TURNS);
}

/** People a completed outside send went to: one per Gmail send, the receipt's list for a campaign. */
function sentTo(kind: string, request: unknown, result: unknown, messages: Set<string>): number {
  if (kind.startsWith("mcp__") && kind.endsWith("__send_message")) {
    const receipt = gmailDelivery(result);
    if (!receipt) return 0;
    const id = JSON.stringify([receipt.from.toLowerCase(), receipt.messageId]);
    if (messages.has(id)) return 0;
    messages.add(id);
    return 1;
  }
  if ((result as { sent?: unknown } | null)?.sent === false) return 0;
  // An approved campaign send is queued at the mail service, not sent (stage 12-20: counted as
  // "2 emails sent" the role told the recruiter they had gone out a minute before they did).
  if (kind.endsWith("activate_campaign")) return 0;
  const to = (request as { to?: unknown } | null)?.to;
  return Array.isArray(to) ? to.length : 1;
}

/** The outside sends whose completion is an email leaving (the card-confirmed kinds). */
const SENT_KIND_ENDINGS = [
  "send_message",
  "reply",
  "forward",
  "reply_to_email",
  "activate_campaign",
];

async function sinceFacts(
  prisma: ActivityDb,
  actor: Pick<Actor, "spaceId" | "userId">,
  role: { roleId: string; threadId: string },
  since: Date,
  withRoleChat: boolean,
): Promise<NonNullable<RoleActivity["since"]>> {
  const [sends, [replies]] = await Promise.all([
    prisma.externalEffect.findMany({
      where: {
        spaceId: actor.spaceId,
        status: "completed",
        updatedAt: { gt: since },
        run: { threadId: role.threadId, userId: actor.userId },
        OR: SENT_KIND_ENDINGS.map((ending) => ({ kind: { endsWith: ending } })),
      },
      select: { kind: true, request: true, result: true },
    }),
    // A current wake names its original Inbox row. Older summaries only carry provider IDs.
    // Use scoped originals where available; an unresolved summary proves at most one per ID.
    prisma.$queryRaw<{ count: number }[]>`
      WITH mentions AS (
        SELECT DISTINCT i.payload->>'wakeKey' AS wake, item #>> '{}' AS provider_id
        FROM conversation_sessions s JOIN session_inputs i ON i."sessionId"=s.id
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i.payload->'checkinReplyIds')='array'
          THEN i.payload->'checkinReplyIds' ELSE '[]'::jsonb END) item
        WHERE s."userId"=${actor.userId} AND s."spaceId"=${actor.spaceId} AND s."threadId"=${role.threadId}
          AND i.trigger='recruiting_checkin' AND i."createdAt">${since} AND jsonb_typeof(item)='string'
      ), scoped AS (
        SELECT id,source_id,dedupe_key,email->>'providerMessageId' AS provider_id,
               coalesce(message_at,observed_at) AS received_at
        FROM recruiting_inbox_messages
        WHERE user_id=${actor.userId} AND space_id=${actor.spaceId} AND role_id=${role.roleId}
          AND direction='received' AND source_kind IN ('observed','crm') AND email->>'imported' IS DISTINCT FROM 'true'
          AND email->>'providerMessageId' IN (SELECT provider_id FROM mentions)
      ), resolved AS (
        SELECT DISTINCT m.provider_id, mail.dedupe_key
        FROM mentions m
        LEFT JOIN scoped anchor ON m.wake='inbound-mail:' || anchor.id
        JOIN scoped mail ON mail.provider_id=m.provider_id AND
          (CASE WHEN m.wake LIKE 'inbound-mail:%' THEN
             CASE WHEN m.provider_id=anchor.provider_id THEN mail.id=anchor.id ELSE mail.source_id=anchor.source_id END
           ELSE mail.received_at>${since} END)
      )
      SELECT (count(DISTINCT dedupe_key) + (SELECT count(DISTINCT m.provider_id) FROM mentions m
        WHERE coalesce(m.wake,'') NOT LIKE 'inbound-mail:%'
          AND NOT EXISTS (SELECT 1 FROM resolved r WHERE r.provider_id=m.provider_id)))::int AS count
      FROM resolved`,
  ]);
  const sentMessages = new Set<string>();
  // In the role's own chat these messages are the conversation itself.
  const roleChat = withRoleChat ? await roleChatSince(prisma, role.threadId, since) : [];
  return {
    at: since.toISOString(),
    emailsSent: sends.reduce((sum, send) => sum + sentTo(send.kind, send.request, send.result, sentMessages), 0),
    emailsApprovedToSend: sends.reduce(
      (sum, send) =>
        sum +
        (send.kind.endsWith("activate_campaign") && (send.result as { sent?: unknown } | null)?.sent !== false
          ? (campaignSendReceipt(send.result)?.recipients.length ?? 0)
          : 0),
      0,
    ),
    repliesReceived: replies!.count,
    ...(roleChat.length ? { roleChat } : {}),
  };
}

/**
 * The open roles' activity for this user: the role of one conversation when `threadId` is a
 * role's conversation, else every open role (at most `limit`, newest first).
 */
/** The account's other open roles, each in its own conversation (role run facts). */
export async function readOtherOpenRoles(
  prisma: Pick<PrismaClient, "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  threadId: string,
  limit = 30,
): Promise<{ id: string; title: string }[]> {
  const own = await prisma.thread.findFirst({
    where: { id: threadId, spaceId: actor.spaceId, userId: actor.userId },
    select: { activeRecruitingRoleId: true },
  });
  if (!own?.activeRecruitingRoleId) return [];
  const threads = await prisma.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      activeRecruitingRole: { archivedAt: null, userId: actor.userId, spaceId: actor.spaceId },
      activeRecruitingRoleId: { not: own.activeRecruitingRoleId },
    },
    orderBy: { createdAt: "desc" },
    distinct: ["activeRecruitingRoleId"],
    take: limit,
    select: { activeRecruitingRole: { select: { id: true, title: true } } },
  });
  return threads.flatMap((thread) => (thread.activeRecruitingRole ? [thread.activeRecruitingRole] : []));
}

export async function readRoleActivity(
  prisma: ActivityDb,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { threadId?: string; since?: Date; limit?: number },
): Promise<RoleActivity[]> {
  const own = input.threadId
    ? await prisma.thread.findFirst({
        where: { id: input.threadId, spaceId: actor.spaceId, userId: actor.userId },
        select: { activeRecruitingRoleId: true },
      })
    : null;
  const threads = await prisma.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      activeRecruitingRole: { archivedAt: null, userId: actor.userId, spaceId: actor.spaceId },
      ...(own?.activeRecruitingRoleId
        ? { activeRecruitingRoleId: own.activeRecruitingRoleId }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    distinct: ["activeRecruitingRoleId"],
    take: own?.activeRecruitingRoleId ? 1 : (input.limit ?? 20),
    select: {
      id: true,
      activeRecruitingRole: { select: { id: true, title: true } },
      messages: {
        where: { role: "system", blocks: { path: ["0", "savedPeopleAtStop"], gte: 0 } },
        select: { createdAt: true, blocks: true },
        orderBy: { seq: "desc" },
        take: 1,
      },
    },
  });
  const [work, counts] = await Promise.all([
    conversationWorkFor(
      prisma,
      threads.map((thread) => thread.id),
    ),
    roleRequestFacts(
      prisma,
      actor,
      threads.flatMap((thread) => thread.activeRecruitingRole?.id ?? []),
    ),
  ]);
  return Promise.all(
    threads.flatMap((thread) => {
      const role = thread.activeRecruitingRole;
      if (!role) return [];
      return [
        (async (): Promise<RoleActivity> => {
          const facts = counts.get(role.id)!;
          const conversation = work.get(thread.id);
          const previousStop = thread.messages?.[0];
          const line = Array.isArray(previousStop?.blocks) && previousStop.blocks[0];
          const savedPeople = line && typeof line === "object" && "savedPeopleAtStop" in line
            ? line.savedPeopleAtStop : null;
          return {
            roleId: role.id,
            title: role.title,
            threadId: thread.id,
            progress: facts.progress,
            ...(facts.hasSavedCandidates ? { hasSavedCandidates: true } : {}),
            ...(previousStop && typeof savedPeople === "number"
              ? { previousSearchStop: { at: previousStop.createdAt.toISOString(), savedPeople } } : {}),
            search:
              facts.progress.unconfirmedSearch ||
              facts.progress.searchDelivery ||
              facts.progress.searchReadIssue ||
              !confirmedSearchRunning(facts)
                ? null
                : (roleSearch(conversation) ?? { startedAt: null, estimateMs: null }),
            waitingOnRecruiter: conversation?.waitingInput ?? false,
            ...(input.since
              ? {
                  since: await sinceFacts(
                    prisma,
                    actor,
                    { roleId: role.id, threadId: thread.id },
                    input.since,
                    thread.id !== input.threadId,
                  ),
                }
              : {}),
          };
        })(),
      ];
    }),
  );
}
