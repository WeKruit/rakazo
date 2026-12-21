import { createHmac, timingSafeEqual } from "node:crypto";
import type { InstantlySentNotice, JobPublisher } from "@rakazo/adapter-kit";
import {
  outreachSyncJob,
  recruitingCheckinStartJob,
  recruitingSentEmailJob,
} from "@rakazo/adapter-kit";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT, userConnectionAt } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { offerAccountMailboxCheckins } from "./candidate-mail-scan.js";
import { CHECKIN_ACTIVE_WITHIN_MS, sweepRecruitingCheckins } from "./recruiting-checkin.js";
import { oneAtATime } from "./one-at-a-time.js";
import { gmailSendersInThreads } from "./recruiting-checkin-mail.js";

/**
 * Reply push: the mail service says a candidate answered, and that conversation's reply check-in
 * runs now instead of at its next sweep. Notify, then fetch, as Gmail's push guide and Instantly's
 * webhooks are meant to be used: the notice only names which campaign or mailbox changed, and the check-in
 * reads the mail through the recruiter's own connection exactly as the sweep does, so a forged
 * notice can at most cause one extra quiet read.
 */
export const INSTANTLY_PUSH_PATH = "/api/v1/mail-push/instantly";
const INSTANTLY_WEBHOOKS = "https://api.instantly.ai/api/v2/webhooks";
const REPLY_EVENT = "reply_received";
/**
 * The webhook subscribes each own campaign to all of its events (Instantly's documented
 * "all_events"): replies start the reply check-in, and the events that change a person's row on the
 * Sent emails page (sent, bounced, unsubscribed) refresh that row at once instead of at the next
 * 15-minute read. Other events (opens, clicks) are ignored.
 * https://developer.instantly.ai/guides/webhook-events
 */
const HOOK_EVENT = "all_events";
const SENT_EVENT = "email_sent";
const OUTREACH_EVENTS = new Set([SENT_EVENT, "email_bounced", "lead_unsubscribed"]);

/** The bearer Instantly sends with each delivery, derived from the deployment's own key. */
export function instantlyPushToken(apiKey: string): string {
  return createHmac("sha256", apiKey).update("rakazo reply push v1").digest("hex");
}

export function isInstantlyPush(authorization: string | undefined, apiKey: string): boolean {
  const expected = Buffer.from(`Bearer ${instantlyPushToken(apiKey)}`);
  const supplied = Buffer.from(authorization ?? "");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** The conversations whose check-in reads this campaign's replies (a role's, or a one-off's). */
export async function checkinThreadsForCampaign(
  prisma: PrismaClient,
  campaignId: string,
): Promise<string[]> {
  const bound = await prisma.recruitingRoleCampaign.findMany({
    where: { campaignId },
    take: 20,
    select: { roleId: true },
  });
  // A one-off campaign from before every email belonged to a role is still only a receipt.
  const direct = await prisma.externalEffect.findMany({
    where: {
      kind: "instantly_role_campaign",
      status: "completed",
      result: { path: ["campaignId"], equals: campaignId },
      request: { path: ["direct"], equals: true },
    },
    take: 20,
    select: { run: { select: { threadId: true } } },
  });
  const roleIds = new Set(bound.flatMap((row) => (row.roleId ? [row.roleId] : [])));
  const threads = new Set(direct.map((effect) => effect.run.threadId));
  if (roleIds.size) {
    const roles = await prisma.recruitingRole.findMany({
      where: { id: { in: [...roleIds] }, archivedAt: null },
      select: { sourceThreadId: true },
    });
    for (const role of roles) threads.add(role.sourceThreadId);
  }
  return [...threads];
}

/** One Instantly delivery: a reply to one of this deployment's campaigns starts its check-in. */
export async function receiveInstantlyPush(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  payload: unknown,
): Promise<number> {
  const event = payload as {
    event_type?: unknown;
    campaign_id?: unknown;
    email_id?: unknown;
  } | null;
  if (typeof event?.event_type === "string" && OUTREACH_EVENTS.has(event.event_type)) {
    if (typeof event.campaign_id !== "string") return 0;
    // A sent email is stored in its role's mail when it goes out, so the Emails list shows it
    // then instead of when someone next opens the list. The notice carries the email itself
    // (subject, text, html, sender, lead), so that copy is stored and no mail read is needed; a
    // notice without it reads that one email by id, and one without an id lists the campaign.
    if (event.event_type === SENT_EVENT) {
      const emailId = typeof event.email_id === "string" ? event.email_id : "";
      const email = sentNoticeEmail(payload);
      for (const threadId of await checkinThreadsForCampaign(deps.prisma, event.campaign_id))
        await deps.jobs.enqueue(
          emailId
            ? recruitingSentEmailJob({
                threadId,
                campaignId: event.campaign_id,
                emailId,
                ...(email ? { email } : {}),
              })
            : recruitingCheckinStartJob({ threadId }),
        );
    }
    return refreshOutreachPeople(deps, event.campaign_id);
  }
  if (event?.event_type !== REPLY_EVENT) return 0;
  const mailbox = (event as { email_account?: unknown }).email_account;
  if (typeof event.campaign_id !== "string") {
    if (typeof mailbox !== "string") return 0;
    const owners = await mailboxOwners(deps.prisma, mailbox);
    return owners.length ? offerAccountMailboxCheckins(deps.prisma, deps.jobs, owners) : 0;
  }
  // The workspace is shared between deployments: a campaign this one did not set up is not its own.
  const threads = await checkinThreadsForCampaign(deps.prisma, event.campaign_id);
  for (const threadId of threads) await deps.jobs.enqueue(recruitingCheckinStartJob({ threadId }));
  // The reply also changes that person's row on the Sent emails page.
  await refreshOutreachPeople(deps, event.campaign_id);
  // Owners established by this deployment's campaign, and the accounts whose mailbox received the
  // reply: the mail service tags a reply with its own guess of the campaign when the person is a
  // lead in several (help.instantly.ai/en/articles/8797578), so the receiving mailbox's account
  // reads it too, and its own sends decide the role.
  const owners = [
    ...(threads.length ? await deps.prisma.thread.findMany({
      where: { id: { in: threads } }, select: { userId: true, spaceId: true }, distinct: ["userId", "spaceId"],
    }) : []),
    ...(typeof mailbox === "string" ? await mailboxOwners(deps.prisma, mailbox) : []),
  ];
  const accounts = owners.length ? await offerAccountMailboxCheckins(deps.prisma, deps.jobs, owners, threads) : 0;
  getLogger().info("mail_push.instantly", { campaigns: 1, conversations: threads.length, accounts });
  return threads.length + accounts;
}

/**
 * The sent email an `email_sent` delivery carries, in the fields Instantly documents for every
 * webhook (workspace, timestamp, email_account, lead_email, email_subject, email_text,
 * email_html): https://developer.instantly.ai/guides/webhook-events. A delivery missing any of
 * them carries no usable copy.
 */
function sentNoticeEmail(payload: unknown): InstantlySentNotice | undefined {
  const event = payload as Record<string, unknown>;
  const text = (key: string) => (typeof event[key] === "string" ? (event[key] as string) : "");
  const body = { text: text("email_text"), html: text("email_html") };
  if (
    !text("workspace") ||
    !text("timestamp") ||
    !text("email_account") ||
    !text("lead_email") ||
    typeof event.email_subject !== "string" ||
    !(body.text || body.html)
  )
    return undefined;
  return {
    workspace: text("workspace"),
    eaccount: text("email_account"),
    to: text("lead_email"),
    subject: text("email_subject"),
    ...(body.text ? { text: body.text } : {}),
    ...(body.html ? { html: body.html } : {}),
    sentAt: text("timestamp"),
  };
}

/** The accounts this deployment assigned the sending mailbox to. */
async function mailboxOwners(prisma: PrismaClient, mailbox: string) {
  const owners = await prisma.recruitingSendingMailbox.findMany({
    where: { email: { equals: mailbox, mode: "insensitive" } },
    select: { spaceId: true, userId: true },
  });
  const assigned = await prisma.sendingMailboxAssignment.findUnique({
    where: { email: mailbox.trim().toLowerCase() },
    select: { userId: true },
  });
  if (assigned?.userId)
    owners.push(
      ...(await prisma.mcpServer.findMany({
        where: {
          userId: assigned.userId,
          slug: "instantly",
          secretId: null,
          endpoint: INSTANTLY_MCP_ENDPOINT,
          enabled: true,
        },
        select: { spaceId: true, userId: true },
      })),
    );
  return owners;
}

/** Re-reads the Sent emails rows of the roles bound to this campaign; other deployments' are skipped. */
async function refreshOutreachPeople(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  campaignId: string,
): Promise<number> {
  const roleCampaigns = await deps.prisma.recruitingRoleCampaign.findMany({
    where: { campaignId },
    select: { id: true, userId: true, spaceId: true },
  });
  for (const row of roleCampaigns)
    await deps.jobs.enqueue(
      outreachSyncJob({ userId: row.userId, spaceId: row.spaceId, roleCampaignId: row.id }),
    );
  return roleCampaigns.length;
}

/** Campaigns this deployment set up that a reply check-in still reads (as the sweep counts them). */
export async function recentInstantlyCampaigns(prisma: PrismaClient, now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - CHECKIN_ACTIVE_WITHIN_MS);
  const bound = await prisma.recruitingRoleCampaign.findMany({
    where: { updatedAt: { gte: since } },
    select: { campaignId: true },
  });
  const direct = await prisma.externalEffect.findMany({
    where: {
      kind: "instantly_role_campaign",
      status: "completed",
      updatedAt: { gte: since },
      request: { path: ["direct"], equals: true },
    },
    select: { result: true },
  });
  return [
    ...new Set([
      ...bound.map((row) => row.campaignId),
      ...direct.flatMap((effect) => {
        const id = (effect.result as { campaignId?: unknown } | null)?.campaignId;
        return typeof id === "string" ? [id] : [];
      }),
    ]),
  ];
}

/**
 * Keeps one webhook per campaign of this deployment (all its events; an older reply-only one is
 * replaced), pointed at this deployment, and removes
 * its webhooks for campaigns no longer read. The workspace can be shared with another deployment,
 * so a webhook is always scoped to a campaign: replies to other deployments' campaigns never reach
 * this one. Webhooks pointed elsewhere are left as they are.
 */
export async function syncInstantlyReplyWebhooks(input: {
  fetch: (url: URL, init: RequestInit) => Promise<Response>;
  apiKey: string;
  apiUrl: string;
  campaignIds: readonly string[];
  retainUnlisted?: boolean;
  signal?: AbortSignal;
}): Promise<{ added: number; removed: number; resumed: number } | { refused: number }> {
  const target = new URL(INSTANTLY_PUSH_PATH, input.apiUrl).href;
  const headers = { authorization: `Bearer ${input.apiKey}`, "content-type": "application/json" };
  const ours: { id: string; campaign: unknown; event_type: unknown; status: unknown }[] = [];
  let after: string | undefined;
  do {
    const url = new URL(INSTANTLY_WEBHOOKS);
    url.searchParams.set("limit", "100");
    if (after) url.searchParams.set("starting_after", after);
    const listed = await input.fetch(url, { method: "GET", headers, signal: input.signal });
    if (!listed.ok) return { refused: listed.status };
    const page = (await listed.json()) as {
      items?: {
        id?: unknown;
        target_hook_url?: unknown;
        event_type?: unknown;
        campaign?: unknown;
        status?: unknown;
      }[];
      next_starting_after?: unknown;
    };
    for (const hook of page.items ?? [])
      if (hook.target_hook_url === target && typeof hook.id === "string")
        ours.push({
          id: hook.id,
          campaign: hook.campaign,
          event_type: hook.event_type,
          status: hook.status,
        });
    after = typeof page.next_starting_after === "string" ? page.next_starting_after : undefined;
  } while (after);
  const wanted = new Set(input.campaignIds);
  const kept = new Set<string>();
  let removed = 0;
  let resumed = 0;
  for (const hook of ours) {
    if (input.retainUnlisted && (typeof hook.campaign !== "string" || !wanted.has(hook.campaign)))
      continue;
    const keep =
      typeof hook.campaign === "string" &&
      wanted.has(hook.campaign) &&
      hook.event_type === HOOK_EVENT &&
      !kept.has(hook.campaign);
    if (keep) {
      kept.add(hook.campaign as string);
      // Instantly disables a webhook after repeated failed deliveries (status -1) and delivers
      // nothing more until it is resumed; replies would then wait for the safety-net read.
      if (hook.status === -1) {
        const back = await input.fetch(new URL(`${INSTANTLY_WEBHOOKS}/${hook.id}/resume`), {
          method: "POST",
          headers: { authorization: headers.authorization },
          signal: input.signal,
        });
        if (back.ok) resumed++;
      }
      continue;
    }
    const gone = await input.fetch(new URL(`${INSTANTLY_WEBHOOKS}/${hook.id}`), {
      method: "DELETE",
      headers: { authorization: headers.authorization },
      signal: input.signal,
    });
    if (gone.ok) removed++;
  }
  let added = 0;
  for (const campaign of wanted) {
    if (kept.has(campaign)) continue;
    const created = await input.fetch(new URL(INSTANTLY_WEBHOOKS), {
      method: "POST",
      headers,
      signal: input.signal,
      body: JSON.stringify({
        name: "WeKruit campaign events",
        target_hook_url: target,
        event_type: HOOK_EVENT,
        campaign,
        headers: { authorization: `Bearer ${instantlyPushToken(input.apiKey)}` },
      }),
    });
    if (!created.ok) return { refused: created.status };
    added++;
  }
  return { added, removed, resumed };
}

/** The API sweep and an independent sending worker must see each other's subscriptions. */
export function reconcileInstantlyReplyWebhooks(
  prisma: PrismaClient,
  input: Omit<Parameters<typeof syncInstantlyReplyWebhooks>[0], "campaignIds" | "retainUnlisted">,
  campaignId?: string,
) {
  const target = new URL(INSTANTLY_PUSH_PATH, input.apiUrl).href;
  return oneAtATime(prisma, ["instantly-reply-webhooks", target], async () =>
    syncInstantlyReplyWebhooks({
      ...input,
      campaignIds: campaignId ? [campaignId] : await recentInstantlyCampaigns(prisma, new Date()),
      retainUnlisted: Boolean(campaignId),
    }),
  );
}

export const GMAIL_PUSH_PATH = "/api/v1/mail-push/gmail";
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

type GmailServer = {
  id: string;
  spaceId: string;
  userId: string;
  /** The mailbox's history point the next notice's changes are read from (Gmail history.list). */
  historyId?: string;
};
type GmailToken = (
  server: GmailServer & { endpoint: string | null; secretId: string | null; revision: number },
) => Promise<string | undefined>;

/**
 * Asks Gmail to notify the deployment's topic about each connected recruiter mailbox, and keeps
 * which connection each address belongs to. Gmail stops after 7 days unless the watch is renewed.
 */
export async function watchGmailMailboxes(input: {
  prisma: PrismaClient;
  token: GmailToken;
  fetch: (url: URL, init: RequestInit) => Promise<Response>;
  topic: string;
  signal?: AbortSignal;
}): Promise<Map<string, GmailServer[]>> {
  // A recruiter's own mailbox is a mail source only while it is a user connection.
  if (!userConnectionAt(GMAIL_MCP_ENDPOINT)) return new Map();
  const servers = await input.prisma.mcpServer.findMany({
    where: { endpoint: GMAIL_MCP_ENDPOINT, enabled: true },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      endpoint: true,
      secretId: true,
      revision: true,
    },
  });
  const mailboxes = new Map<string, GmailServer[]>();
  for (const server of servers) {
    try {
      const token = await input.token(server);
      if (!token) continue;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const profile = await input.fetch(new URL(`${GMAIL_API}/profile`), {
        method: "GET",
        headers,
        signal: input.signal,
      });
      const address = profile.ok
        ? ((await profile.json()) as { emailAddress?: unknown }).emailAddress
        : undefined;
      if (typeof address !== "string") continue;
      const watched = await input.fetch(new URL(`${GMAIL_API}/watch`), {
        method: "POST",
        headers,
        signal: input.signal,
        body: JSON.stringify({ topicName: input.topic, labelIds: ["INBOX"] }),
      });
      if (!watched.ok) {
        getLogger().warn("mail_push.gmail.watch_refused", { status: watched.status });
        continue;
      }
      const historyId = ((await watched.json().catch(() => ({}))) as { historyId?: unknown })
        .historyId;
      const key = address.toLowerCase();
      mailboxes.set(key, [
        ...(mailboxes.get(key) ?? []),
        {
          id: server.id,
          spaceId: server.spaceId,
          userId: server.userId,
          ...(typeof historyId === "string" ? { historyId } : {}),
        },
      ]);
    } catch (error) {
      getLogger().warn("mail_push.gmail.watch_failed", { reason: String(error) });
    }
  }
  return mailboxes;
}

/**
 * The Gmail threads that received mail since `startHistoryId`, read with Gmail's history.list
 * (the incremental sync its push guide prescribes); undefined when they cannot be read, as when
 * Gmail no longer keeps that point (404).
 * https://developers.google.com/workspace/gmail/api/guides/sync
 */
async function changedGmailThreads(
  fetch: (url: URL, init: RequestInit) => Promise<Response>,
  token: string,
  startHistoryId: string,
): Promise<Set<string> | undefined> {
  const threads = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < GMAIL_HISTORY_PAGES; page++) {
    const url = new URL(`${GMAIL_API}/history`);
    url.searchParams.set("startHistoryId", startHistoryId);
    url.searchParams.set("historyTypes", "messageAdded");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as {
      history?: { messagesAdded?: { message?: { threadId?: unknown } }[] }[];
      nextPageToken?: unknown;
    };
    for (const entry of body.history ?? [])
      for (const added of entry.messagesAdded ?? [])
        if (typeof added.message?.threadId === "string") threads.add(added.message.threadId);
    if (typeof body.nextPageToken !== "string") return threads;
    pageToken = body.nextPageToken;
  }
  return undefined;
}
const GMAIL_HISTORY_PAGES = 10;

/**
 * One Gmail notice. The threads that received mail since the mailbox's last history point are
 * read, and only the conversations that emailed people in those threads get their check-ins. When
 * the changes cannot be read, every conversation of the recruiters who own that mailbox does.
 */
export async function receiveGmailPush(
  deps: {
    prisma: PrismaClient;
    jobs: Pick<JobPublisher, "enqueue">;
    fetch?: (url: URL, init: RequestInit) => Promise<Response>;
    token?: GmailToken;
  },
  mailboxes: ReadonlyMap<string, readonly GmailServer[]>,
  payload: unknown,
): Promise<number> {
  const data = (payload as { message?: { data?: unknown } } | null)?.message?.data;
  if (typeof data !== "string") return 0;
  let notice: { emailAddress?: unknown; historyId?: unknown };
  try {
    notice = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as typeof notice;
  } catch {
    return 0;
  }
  const address = notice.emailAddress;
  if (typeof address !== "string") return 0;
  const owners = mailboxes.get(address.toLowerCase()) ?? [];
  if (!owners.length) return 0;
  const changed = new Map<string, Set<string>>();
  const servers =
    deps.fetch && deps.token
      ? await deps.prisma.mcpServer.findMany({
          where: { id: { in: owners.map((owner) => owner.id) }, enabled: true },
          select: {
            id: true,
            spaceId: true,
            userId: true,
            endpoint: true,
            secretId: true,
            revision: true,
          },
        })
      : [];
  for (const owner of owners) {
    const since = owner.historyId;
    if (typeof notice.historyId === "number" || typeof notice.historyId === "string")
      owner.historyId = String(notice.historyId);
    const server = servers.find((row) => row.id === owner.id);
    if (!since || !server || !deps.fetch || !deps.token) continue;
    try {
      const token = await deps.token(server);
      const threads = token ? await changedGmailThreads(deps.fetch, token, since) : undefined;
      if (threads) changed.set(owner.id, threads);
    } catch (error) {
      getLogger().warn("mail_push.gmail.history_unread", { reason: String(error) });
    }
  }
  // A new subject has no earlier Gmail thread to match. The account's mailbox check verifies its actual sender.
  const accountOffers = await offerAccountMailboxCheckins(deps.prisma, deps.jobs, owners);
  if (changed.size === owners.length) {
    const conversations = await gmailSendersInThreads(
      deps.prisma,
      changed,
      new Date(Date.now() - CHECKIN_ACTIVE_WITHIN_MS),
      500,
    );
    for (const threadId of conversations)
      await deps.jobs.enqueue(recruitingCheckinStartJob({ threadId }));
    getLogger().info("mail_push.gmail", { conversations: conversations.length, incremental: true });
    return conversations.length + accountOffers;
  }
  const offered = await sweepRecruitingCheckins({
    prisma: deps.prisma,
    jobs: deps.jobs,
    now: new Date(),
    batchSize: 50,
    owners: owners.map(({ spaceId, userId }) => ({ spaceId, userId })),
  });
  getLogger().info("mail_push.gmail", { conversations: offered, incremental: false });
  return offered + accountOffers;
}
