import { randomUUID } from "node:crypto";
import type { AdapterContext, ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import { recruitingCheckinStartJob } from "@rakazo/adapter-kit";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import { recruitingGlobalGroupId, type PrismaClient, type ThreadEvents } from "@rakazo/db";
import addressparser from "nodemailer/lib/addressparser";
import { admitCandidateArrival, matchingCandidateMailRoles } from "./candidate-mail-arrival.js";
import { readInstantlyEmail, readInstantlyEmailPage } from "./instantly-reply.js";
import { GMAIL_MAILBOX_PROFILE } from "./gmail-message.js";
import { htmlToPlainText } from "./keyless-http-web.js";
import { readTool } from "./recruiting-checkin-mail.js";
import { instantlyInboxRow } from "./recruiting-live-correspondence.js";

type Scope = Pick<Actor, "spaceId" | "userId">;
type State = { through: string; until?: string; after?: string };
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
const OVERLAP = 5 * 60 * 1000;

/** Account check-ins supplement the campaign and same-thread notifications for independent mail. */
export async function offerAccountMailboxCheckins(
  prisma: PrismaClient,
  jobs: Pick<JobPublisher, "enqueue">,
  owners?: readonly Scope[],
) {
  const threads = await prisma.thread.findMany({
    where: {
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
                  server: {
                    enabled: true,
                    endpoint: { in: [GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT] },
                  },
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

async function cursor(prisma: PrismaClient, { userId, spaceId }: Scope, key: string) {
  const rows = await prisma.$queryRaw<
    { state: State | null }[]
  >`SELECT mailbox_cursors -> ${key} AS state FROM recruiting_inbox_index_progress WHERE user_id=${userId} AND space_id=${spaceId}`;
  return rows[0]?.state ?? null;
}
async function advance(
  prisma: PrismaClient,
  { userId, spaceId }: Scope,
  key: string,
  old: State | null,
  next: State,
) {
  const count =
    await prisma.$executeRaw`INSERT INTO recruiting_inbox_index_progress(user_id,space_id,mailbox_cursors)
    VALUES(${userId},${spaceId},jsonb_build_object(${key}::text,${JSON.stringify(next)}::jsonb))
    ON CONFLICT(user_id,space_id) DO UPDATE SET mailbox_cursors=COALESCE(recruiting_inbox_index_progress.mailbox_cursors,'{}'::jsonb)||EXCLUDED.mailbox_cursors
    WHERE (recruiting_inbox_index_progress.mailbox_cursors -> ${key}) IS NOT DISTINCT FROM ${old ? JSON.stringify(old) : null}::jsonb`;
  return count === 1;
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
      enabled: true,
      endpoint: { in: [GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT] },
      assignments: { some: { botId: { in: botIds } } },
    },
    select: { id: true, name: true, endpoint: true },
  });
  const settled = await Promise.allSettled(
    sources.map(async (source) => {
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
        ? (
            await prisma.recruitingSendingMailbox.findMany({
              where: { ...owner, mcpServerId: source.id },
              select: { email: true },
            })
          ).map((r) => r.email)
        : ["gmail"];
      for (const mailbox of mailboxes) {
        const key = JSON.stringify([source.id, mailbox]);
        let old = await cursor(prisma, owner, key);
        const through = old?.through ?? new Date(now - DAY).toISOString();
        const until = old?.until ?? new Date(now).toISOString();
        let after = old?.after;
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
                const addresses = to
                  .flatMap((t) => addressparser(t))
                  .map((t) => t.address?.toLowerCase());
                const addr =
                  ownGmail.find((m) => addresses.includes(m.mailbox))?.mailbox ??
                  (ownGmail.length === 1 ? ownGmail[0]!.mailbox : undefined);
                if (typeof m.id !== "string" || typeof m.sender !== "string" || !addr) continue;
                const body =
                  typeof m.plaintextBody === "string"
                    ? m.plaintextBody
                    : typeof m.htmlBody === "string"
                      ? htmlToPlainText(m.htmlBody)
                      : null;
                const incomplete =
                  body === null &&
                  !Array.isArray(m.attachments) &&
                  typeof m.snippet === "string" &&
                  m.snippet.length > 0;
                const mail: RecruitingCorrespondence["emails"][number] = {
                  id: source.id + ":" + m.id,
                  sourceId: source.id,
                  sourceName: source.name,
                  providerMessageId: m.id,
                  providerThreadId: id,
                  eaccount: addr,
                  ...(typeof m.originalMessageId === "string"
                    ? { originalProviderMessageId: m.originalMessageId }
                    : {}),
                  ...(Array.isArray(m.attachments)
                    ? {
                        receivedFiles: m.attachments.flatMap((a) =>
                          typeof a?.filename === "string"
                            ? [
                                {
                                  name: a.filename,
                                  ...(typeof a.mimeType === "string"
                                    ? { mimeType: a.mimeType }
                                    : {}),
                                },
                              ]
                            : [],
                        ),
                      }
                    : {}),
                  savedRead: null,
                  direction: "received",
                  sender: m.sender,
                  recipients: to,
                  subject: typeof m.subject === "string" ? m.subject : "",
                  body: body ?? "",
                  snippet: incomplete,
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
          if (!(await advance(prisma, owner, key, old, state)) || !next) break;
          old = state;
          after = next;
        }
      }
    }),
  );
  const failed = settled.find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}
