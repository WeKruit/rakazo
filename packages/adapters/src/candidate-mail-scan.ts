import { randomUUID } from "node:crypto";
import type { AdapterContext, ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import { recruitingCheckinStartJob } from "@rakazo/adapter-kit";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT, userConnectionAt } from "@rakazo/core";
import { type PrismaClient } from "@rakazo/db"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles"
import { type ThreadEvents } from "@rakazo/domain/conversations";
import { admitCandidateArrival, matchingCandidateMailRoles, reconcileSavedCandidateReplies } from "./candidate-mail-arrival.js";
import { GMAIL_MAILBOX_PROFILE } from "./gmail-message.js";
import { readInstantlyEmail, readInstantlyEmailPage } from "./instantly-reply.js";
import { readMailboxCursor, readMailboxCursors, advanceMailboxCursor } from "./mailbox-cursor.js";
import { receivingMailboxes } from "./receiving-mailboxes.js";
import { gmailEnvelopeFields, gmailRecipientAddresses, readTool } from "./recruiting-checkin-mail.js";
import { instantlyInboxRow } from "./recruiting-live-correspondence.js";

type Scope = Pick<Actor, "spaceId" | "userId">;
type Deps = {
  prisma: PrismaClient;
  connector: Pick<ConnectorProvider, "execute">;
  events: Pick<ThreadEvents, "wakeSessions">;
};
const obj = (v: unknown) =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const DAY = 24 * 60 * 60 * 1000;
export const CHECKIN_ACTIVE_WITHIN_MS = 14 * DAY;
const OVERLAP = 5 * 60 * 1000;

// Every recruiting account has a connector catalog. Poll only a connected Gmail mailbox (while a
// recruiter's own mailbox is a user connection), a registered sender or an assigned platform mailbox.
const receivingSource = {
  enabled: true,
  OR: [
    ...(userConnectionAt(GMAIL_MCP_ENDPOINT) ? [{ endpoint: GMAIL_MCP_ENDPOINT, secretId: { not: null } }] : []),
    { endpoint: INSTANTLY_MCP_ENDPOINT, recruitingSendingMailboxes: { some: {} } },
    {
      endpoint: INSTANTLY_MCP_ENDPOINT, slug: "instantly", secretId: null,
      user: { sendingMailboxAssignments: { some: {} } },
    },
  ],
};

/** Account check-ins supplement the campaign and same-thread notifications for independent mail. */
export async function offerAccountMailboxCheckins(
  prisma: PrismaClient,
  jobs: Pick<JobPublisher, "enqueue">,
  owners?: readonly Scope[],
  alreadyQueued: readonly string[] = [],
) {
  const threads = await prisma.thread.findMany({
    where: {
      ...(alreadyQueued.length ? { id: { notIn: [...alreadyQueued] } } : {}),
      ...(owners ? { OR: owners.map((o) => ({ spaceId: o.spaceId, userId: o.userId })) } : {}),
      groupId: { startsWith: "recruiting-global-" },
      group: {
        archivedAt: null,
        members: {
          some: {
            bot: {
              archivedAt: null,
              mcpServers: {
                some: {
                  server: receivingSource,
                },
              },
            },
          },
        },
      },
    },
    select: { id: true, spaceId: true, userId: true, groupId: true },
  });
  const eligible = threads.filter((t) => t.groupId === recruitingGlobalGroupId(t));
  for (const thread of eligible)
    await jobs.enqueue(recruitingCheckinStartJob({ threadId: thread.id }));
  return eligible.length;
}

/** Each durable page advances only after every candidate input in it commits. An empty first
 * connection starts with the previous 24 hours. After that, a stopped worker resumes its window. */
export async function scanCandidateMailboxes(
  deps: Deps,
  actor: Actor,
  threadId: string,
  botIds: string[],
  now: number,
) {
  const { prisma } = deps;
  const owner = { userId: actor.userId, spaceId: actor.spaceId };
  const context: AdapterContext = {
    ...owner,
    operationId: randomUUID(),
    traceId: "candidate-mail:" + threadId,
    accountWideConversation: true,
    mailboxCheckinThreadId: threadId,
    signal: AbortSignal.timeout(120_000),
  };
  const sources = await prisma.mcpServer.findMany({
    where: {
      ...owner,
      ...receivingSource,
      assignments: { some: { botId: { in: botIds } } },
    },
    select: { id: true, name: true, endpoint: true, slug: true, secretId: true },
  });
  if (!sources.length) return;
  const settled = await Promise.allSettled([
    reconcileSavedCandidateReplies(deps, actor, threadId, new Date(now - CHECKIN_ACTIVE_WITHIN_MS)),
    ...sources.map(async (source) => {
      const instantly = source.endpoint === INSTANTLY_MCP_ENDPOINT;
      const ownGmail = instantly
        ? []
        : await prisma.$queryRaw<
            { mailbox: string }[]
          >`SELECT DISTINCT lower(email->>'eaccount') AS mailbox FROM recruiting_inbox_messages
      WHERE user_id=${actor.userId} AND space_id=${actor.spaceId} AND source_id=${source.id} AND direction='sent' AND nullif(email->>'eaccount','') IS NOT NULL`;
      const read = async (tool: string, args: Record<string, unknown>) =>
        obj(
          await readTool(deps, { ...owner, id: threadId }, botIds, source.id, tool, args, context),
        );
      if (!instantly && !ownGmail.length) {
        const profile = await read(GMAIL_MAILBOX_PROFILE, {});
        if (typeof profile?.emailAddress !== "string")
          throw Error("The connected Gmail mailbox identity could not be read");
        ownGmail.push({ mailbox: profile.emailAddress.toLowerCase() });
      }
      const mailboxes = instantly
        ? await leastCaughtUpFirst(
            prisma,
            owner,
            source.id,
            await receivingMailboxes(prisma, owner, source),
          )
        : ["gmail"];
      const readMailbox = async (mailbox: string) => {
        const key = JSON.stringify([source.id, mailbox]);
        let old = await readMailboxCursor(prisma, owner, key);
        if (!old) {
          // Pin the first window before reading. A restart days into an unfinished first page
          // must still see the originals the interrupted worker had yet to admit.
          const first = {
            through: new Date(now - DAY).toISOString(),
            until: new Date(now).toISOString(),
          };
          if (!(await advanceMailboxCursor(prisma, owner, key, null, first))) return;
          old = first;
        }
        const through = old.through;
        const until = old.until ?? new Date(now).toISOString();
        let after = old.after;
        const from = new Date(new Date(through).getTime() - OVERLAP).toISOString();

        for (let pages = 0; pages < 10; pages++) {
          let next: string | undefined;
          if (instantly) {
            const result = await read("native_instantly_list_mailbox_emails", {
              eaccount: mailbox,
              min_timestamp_created: from,
              max_timestamp_created: until,
              limit: 50,
              ...(after ? { starting_after: after } : {}),
            });
            const page = readInstantlyEmailPage(result?.page);
            if (!page) throw Error("Unreadable provider mailbox page");
            for (const message of page.items) {
              if (
                message.ue_type !== 2 ||
                message.is_auto_reply ||
                message.eaccount?.toLowerCase() !== mailbox.toLowerCase()
              )
                continue;
              let mail = instantlyInboxRow(source, message, message.campaign_id ?? "", true);
              if (mail.snippet) {
                if (!(await matchingCandidateMailRoles(prisma, actor, mail)).length) continue;
                const full = readInstantlyEmail(
                  await read("native_instantly_get_email", { id: message.id }),
                );
                if (
                  !full ||
                  full.id !== message.id ||
                  full.ue_type !== 2 ||
                  full.campaign_id !== message.campaign_id ||
                  full.eaccount !== message.eaccount ||
                  full.thread_id !== message.thread_id ||
                  full.from_address_email !== message.from_address_email
                )
                  throw Error("Incomplete candidate email");
                mail = instantlyInboxRow(source, full, full.campaign_id ?? "", true);
                if (mail.snippet)
                  throw Error("The provider has not returned the full candidate email");
              }
              await admitCandidateArrival(deps, actor, threadId, source.id, {
                ...mail,
                campaignId: message.campaign_id ?? null,
              });
            }
            next = page.next_starting_after;
          } else {
            // Gmail search supplies thread identities. Fetch each original message body and validate
            // actual senders against recruiting history before exposing anything to an agent.
            const page = await read("search_threads", {
              query: `in:inbox after:${Math.floor(Date.parse(from) / 1000) - 1} before:${Math.ceil(Date.parse(until) / 1000) + 1}`,
              view: "THREAD_VIEW_IDS_ONLY",
              pageSize: 10,
              ...(after ? { pageToken: after } : {}),
            });
            if (!page || (page.threads !== undefined && !Array.isArray(page.threads)))
              throw Error("Unreadable Gmail search result");
            for (const item of page.threads ?? []) {
              const id = obj(item)?.id;
              if (typeof id !== "string") throw Error("Missing Gmail thread identity");
              const thread = await read("get_thread", {
                threadId: id,
                messageFormat: "FULL_CONTENT",
              });
              if (thread?.id !== id || !Array.isArray(thread.messages))
                throw Error("Incomplete Gmail thread");
              for (const raw of thread.messages) {
                const m = obj(raw),
                  date = typeof m?.date === "string" ? Date.parse(m.date) : NaN;
                if (
                  !m ||
                  (m.threadId && m.threadId !== id) ||
                  !Number.isFinite(date) ||
                  date < Date.parse(from) ||
                  date > Date.parse(until) ||
                  !Array.isArray(m.labelIds) ||
                  !m.labelIds.includes("INBOX") ||
                  m.labelIds.includes("SENT")
                )
                  continue;
                const to = Array.isArray(m.toRecipients)
                  ? m.toRecipients.filter((x): x is string => typeof x === "string")
                  : [];
                const addresses = gmailRecipientAddresses(m);
                const addr = ownGmail.find((m) => addresses.includes(m.mailbox))?.mailbox;
                if (typeof m.id !== "string" || typeof m.sender !== "string" || !addr) continue;
                const mail: RecruitingCorrespondence["emails"][number] = {
                  id: source.id + ":" + m.id,
                  sourceId: source.id,
                  sourceName: source.name,
                  providerMessageId: m.id,
                  providerThreadId: id,
                  eaccount: addr,
                  ...gmailEnvelopeFields(m),
                  savedRead: null,
                  direction: "received",
                  sender: m.sender,
                  recipients: to,
                  subject: typeof m.subject === "string" ? m.subject : "",
                  date: new Date(date).toISOString(),
                  url: null,
                };
                await admitCandidateArrival(deps, actor, threadId, source.id, mail);
              }
            }
            next = typeof page.nextPageToken === "string" ? page.nextPageToken : undefined;
          }
          if (next && next === after) throw Error("Provider repeated its mailbox cursor");
          const state = next ? { through, until, after: next } : { through: until };
          if (!(await advanceMailboxCursor(prisma, owner, key, old, state)) || !next) break;
          old = state;
          after = next;
        }
      };
      // One mailbox at a time, least caught-up first: every read waits for the same provider
      // allowance anyway, so this costs no time and keeps the order. One failing mailbox still
      // leaves the others to advance.
      const mailboxResults: PromiseSettledResult<void>[] = [];
      for (const mailbox of mailboxes)
        mailboxResults.push(...(await Promise.allSettled([readMailbox(mailbox)])));
      const failedMailbox = mailboxResults.find((result) => result.status === "rejected");
      if (failedMailbox?.status === "rejected") throw failedMailbox.reason;
    }),
  ]);
  const failed = settled.find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

/**
 * Mailboxes in the order their reads should queue for the provider's shared per-minute allowance:
 * the one read longest ago first, a never-read one before all. An account with more mailboxes than
 * one sweep can read before its deadline then catches up in rotation over the next sweeps, instead
 * of the same mailboxes always queueing last and never being read.
 */
async function leastCaughtUpFirst(
  prisma: PrismaClient,
  owner: { userId: string; spaceId: string },
  sourceId: string,
  mailboxes: string[],
) {
  const cursors = await readMailboxCursors(prisma, owner);
  const through = (mailbox: string) => {
    const cursor = cursors[JSON.stringify([sourceId, mailbox])];
    return cursor ? Date.parse(cursor.through) : Number.NEGATIVE_INFINITY;
  };
  return [...mailboxes].sort((a, b) => through(a) - through(b));
}
