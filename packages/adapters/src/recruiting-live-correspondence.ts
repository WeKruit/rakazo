import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorProvider,
  InstantlySentNotice,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { googleEventMeetLink, isGoogleMeetUrl, RecruitingCorrespondenceSchema, recruitingInterviewStatus } from "@rakazo/contracts";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, listRoleCampaigns, roleCampaignKey } from "@rakazo/db"
import { confirmedSendRecipients, otherCampaignsThatEmailed } from "@rakazo/domain/mail"
import { googleEventArguments, interviewBookingOwners, listRecruitingSchedulingPlans } from "@rakazo/domain/interviews";
import { getLogger } from "@rakazo/logging";
import addressparser from "nodemailer/lib/addressparser";
import { roleMayReadCandidateMail } from "./candidate-mail-arrival.js";
import { saveEmailAttachments } from "./email-attachments.js";
import type { InstantlyEmail } from "./instantly-reply.js";
import { instantlySentNoticeEmail, readInstantlyEmail } from "./instantly-reply.js";
import { hasPlatformMcpCredential } from "./mcp-connector.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
type Source = {
  id: string;
  name: string;
  revision: number;
  enabled: boolean;
  secretId: string | null;
  endpoint: string | null;
  transport: string;
  provider: { kind: string; tools: string[] } | null;
  assignments: { botId: string; allowAllTools: boolean; allowedTools: unknown }[];
};
const allows = (permission: Source["assignments"][number], tool: string) =>
  permission.allowAllTools ||
  (Array.isArray(permission.allowedTools) && permission.allowedTools.includes(tool));
// ponytail: an in-process cache bounds provider reads; permissions are checked before and after every use.
// The calendar is the account's, so every role of the account shares one read (and one failure)
// instead of reading the same calendar again for each role. A read older than CALENDAR_FRESH_MS is
// still served at once while a fresh one replaces it in the background, so a page never waits on
// the provider for a calendar it read in the last CALENDAR_KEEP_MS. A failure is kept only briefly.
export const CALENDAR_FRESH_MS = 30_000;
export const CALENDAR_KEEP_MS = 10 * 60_000;
type CalendarEntry = {
  fetchedAt: number;
  expires: number;
  value: Promise<unknown>;
  refreshing?: boolean;
};
const calendarCache = new Map<string, CalendarEntry>();
/** Other campaigns of the account read for a role's replies, at most; more marks the read partial. */
const OTHER_CAMPAIGNS = 10;

/** A full inbound provider envelope identifies the files on this original, including an empty list. */
export function receivedEmailFiles(
  email: NonNullable<ReturnType<typeof readInstantlyEmail>>,
  full: boolean,
) {
  if (email.ue_type !== 2 || (!full && email.attachment_json === undefined)) return {};
  return {
    receivedFiles: (email.attachment_json?.files ?? [])
      .filter((file) => !file.error)
      .map((file) => ({ name: file.filename, mimeType: file.type })),
  };
}

/** One Instantly email as an Inbox row; a list read keeps at most 50,000 characters of its body. */
export function instantlyInboxRow(
  source: { id: string; name: string },
  email: NonNullable<ReturnType<typeof readInstantlyEmail>>,
  campaignId: string,
  full: boolean,
): RecruitingCorrespondence["emails"][number] {
  const text =
    email.body.text ||
    (email.body.html ? htmlToPlainText(email.body.html) : (email.content_preview ?? ""));
  const row = RecruitingCorrespondenceSchema.shape.emails.element.parse({
    id: `${source.id}:${email.id}`,
    sourceId: source.id,
    sourceName: source.name,
    providerMessageId: email.id,
    providerThreadId: email.thread_id ?? null,
    campaignId,
    eaccount: email.eaccount,
    savedRead: null,
    direction:
      email.ue_type === 2 ? "received" : email.ue_type === 1 || email.ue_type === 3 ? "sent" : null,
    ...(email.is_auto_reply ? { automaticReply: true } : {}),
    ...receivedEmailFiles(email, full),
    sender: email.from_address_email ?? null,
    recipients: [email.to_address_email_list],
    subject: email.subject,
    body: text,
    snippet:
      !!email.body_fallback_reason ||
      (!(email.body.text || email.body.html) &&
        (!!email.content_preview || !email.attachment_json?.files.length)),
    date: email.timestamp_email,
    url: null,
  });
  return row;
}
/** The calendar writes that put an interview on the recruiter's Google Calendar. */
const CALENDAR_BOOKINGS = ["create_event", "update_event"];
/** Every calendar write a role's conversation can make to one of its interviews. */
const CALENDAR_WRITES = [...CALENDAR_BOOKINGS, "delete_event"];
/** The event a completed calendar write touched, by the id the calendar read gives it. */
function calendarWrite(effect: { request: unknown; result: unknown }) {
  const direct = boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool");
  const catalog = catalogApprovalDetails(effect.request, "__rakazoCatalogTool");
  const route = direct?.route ?? catalog?.route;
  const args = record(direct?.args ?? record(catalog?.args)?.arguments) ?? {};
  if (route?.connectorId !== "mcp" || !route.resourceId || !CALENDAR_WRITES.includes(route.toolName))
    return undefined;
  const event = mcpObject(effect.result);
  const id = (route.toolName === "delete_event" ? undefined : event?.id) ?? args.eventId;
  return typeof id === "string" && id
    ? {
        id: `${route.resourceId}:${id}`,
        deleted: route.toolName === "delete_event",
        // The provider's own event as the write returned it.
        event: route.toolName === "delete_event" ? undefined : event,
      }
    : undefined;
}

/** How long a role's Inbox waits for the mail service before answering from saved mail. */
export const INBOX_REFRESH_WAIT_MS = 3_000;
/** The background refresh's own deadline once the page has answered without it. */
const INBOX_REFRESH_DEADLINE_MS = 30_000;

/**
 * Stale-while-revalidate for a role's Inbox: the mail service read gets a short wait. When it
 * answers in time its mail is in this page; otherwise the page answers from saved mail, marked
 * partial, and the read finishes behind it with its own deadline, saving what it sees into the
 * saved Inbox (recruiting_inbox.project) that the next read and live updates show. A read that
 * fails within the wait fails the page as before.
 */
export async function refreshInboxBehindSavedMail(
  refresh: (live: RecruitingCorrespondence, signal: AbortSignal) => Promise<void>,
  output: RecruitingCorrespondence,
  waitMs = INBOX_REFRESH_WAIT_MS,
) {
  const live = structuredClone(output);
  const running = refresh(live, AbortSignal.timeout(INBOX_REFRESH_DEADLINE_MS)).then(() => true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
  });
  try {
    if (await Promise.race([running, waited])) Object.assign(output, live);
    else {
      running.catch(() => undefined);
      output.partial = true;
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshRecruitingCorrespondence(
  deps: {
    prisma: PrismaClient;
    connectors: Pick<ConnectorProvider, "execute">;
    jobs?: JobPublisher;
    artifacts?: ArtifactStore;
    signal?: AbortSignal;
    stillAuthorized?: () => Promise<boolean>;
  },
  actor: Actor,
  scope: {
    threadId: string;
    roleId: string;
    view: "inbox" | "interview" | "contacts";
    pageEnd?: number;
    message?: RecruitingCorrespondence["emails"][number];
    /**
     * A sent email the mail service announced: its notice's own copy when it carries one, else
     * read alone by its id instead of listing the campaign.
     */
    sent?: { campaignId: string; providerMessageId: string; notice?: InstantlySentNotice };
    contactEmails?: readonly string[];
    /** One participant whose role-scoped campaign history is being refreshed. */
    contactEmail?: string;
    /** The conversation's interview plans when this request already reads them. */
    plans?: ReturnType<typeof listRecruitingSchedulingPlans>;
  },
  sources: Source[],
  output: RecruitingCorrespondence,
) {
  // One email read by its id (the service's per-email read) instead of a campaign list.
  const one = scope.message ?? scope.sent;
  if (
    scope.view === "contacts" ||
    (scope.view === "inbox" &&
      !sources.some(
        (source) =>
          source.enabled &&
          source.provider?.kind === "instantly" &&
          source.assignments.some((permission) =>
            allows(permission, one ? "get_email" : "list_emails"),
          ),
      ))
  )
    return;
  // Saved files open at once; a file not saved yet is saved behind the read and shows next time.
  let groupId: Promise<string | null> | undefined;
  const inboxAttachments = async (
    source: Source,
    email: NonNullable<ReturnType<typeof readInstantlyEmail>>,
  ) => {
    const botId = source.assignments.find((permission) =>
      allows(permission, one ? "get_email" : "list_emails"),
    )?.botId;
    if (!deps.artifacts || !botId || !email.attachment_json?.files.length) return [];
    groupId ??= deps.prisma.thread
      .findFirst({
        where: { id: scope.threadId, userId: actor.userId, spaceId: actor.spaceId },
        select: { groupId: true },
      })
      .then((thread) => thread?.groupId ?? null);
    const owner = {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId,
      groupId: await groupId,
      sourceId: source.id,
    };
    const store = { prisma: deps.prisma, artifacts: deps.artifacts };
    if (scope.message)
      return saveEmailAttachments(store, owner, email, { download: true, signal: deps.signal });
    const saved = await saveEmailAttachments(store, owner, email, { download: false });
    if (saved.length < email.attachment_json.files.length)
      void saveEmailAttachments(store, owner, email, { download: true }).catch(() => undefined);
    return saved;
  };
  const mailRow = async (
    source: Source,
    email: NonNullable<ReturnType<typeof readInstantlyEmail>>,
    campaignId: string,
  ) => {
    const row = instantlyInboxRow(source, email, campaignId, !!scope.message);
    if (
      scope.contactEmail &&
      ![row.sender ?? "", ...row.recipients].some((field) =>
        addressparser(field).some(
          (entry) => entry.address?.trim().toLowerCase() === scope.contactEmail!.toLowerCase(),
        ),
      )
    )
      return null;
    if (!(await roleMayReadCandidateMail(deps.prisma, actor, scope.roleId, row))) return null;
    const attachments = await inboxAttachments(source, email);
    if (attachments.length) row.attachments = attachments;
    return row;
  };
  /** When this conversation last changed an event on the calendar (ms), so older reads are not reused. */
  let calendarChangedAt = 0;
  const execute = async (
    source: Source,
    tool: string,
    args: Record<string, unknown>,
    onStart?: (startedAt: string, botId: string, operationId: string) => void,
  ) => {
    const assignedTool = tool === "native_instantly_get_email" ? "get_email" : tool;
    const permission = source.assignments.find((permission) => allows(permission, assignedTool));
    if (!permission || !source.enabled) return undefined;
    const fence = async () => {
      if (deps.stillAuthorized && !(await deps.stillAuthorized())) throw new IsolationError();
      const assignment = await deps.prisma.botMcpServer.findFirst({
        where: {
          botId: permission.botId,
          serverId: source.id,
          userId: actor.userId,
          spaceId: actor.spaceId,
          server: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            enabled: true,
            revision: source.revision,
          },
        },
        select: { botId: true, allowAllTools: true, allowedTools: true },
      });
      if (!assignment || !allows(assignment, assignedTool)) throw new IsolationError();
      const thread = await deps.prisma.thread.findFirst({
        where: {
          id: scope.threadId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          activeRecruitingRoleId: scope.roleId,
        },
        select: { id: true },
      });
      if (!thread) throw new IsolationError();
    };
    await fence();
    const cacheKey = JSON.stringify([
      actor.userId,
      actor.spaceId,
      source.id,
      source.revision,
      tool,
      args,
    ]);
    const read = async (signal: AbortSignal) => {
      const context: AdapterContext = {
        operationId: randomUUID(),
        traceId: randomUUID(),
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId: permission.botId,
        signal,
      };
      let result: unknown;
      onStart?.(new Date().toISOString(), permission.botId, context.operationId);
      for await (const event of deps.connectors.execute(
        {
          tool,
          route: {
            connectorId: "mcp",
            resourceId: source.id,
            resourceRevision: source.revision,
            toolName: tool,
          },
          args,
          executionId: randomUUID(),
        },
        context,
      )) {
        if (event.type === "error") throw new Error("Provider read failed");
        if (event.type === "result") {
          const raw = record(event.data);
          if (raw?.isError || raw?.error) throw new Error("Provider read failed");
          const structured = record(raw?.structuredContent);
          result = structured?.result ?? mcpObject(event.data) ?? structured;
        }
      }
      if (result === undefined) throw new Error("Provider returned no records");
      return result;
    };
    const remember = (
      value: Promise<unknown>,
      signal: AbortSignal | undefined,
      fetchedAt = Date.now(),
    ) => {
      for (const [key, entry] of calendarCache)
        if (entry.expires <= Date.now()) calendarCache.delete(key);
      if (calendarCache.size >= 500) calendarCache.delete(calendarCache.keys().next().value!);
      const entry: CalendarEntry = { fetchedAt, expires: fetchedAt + CALENDAR_KEEP_MS, value };
      value.catch(() => {
        if (calendarCache.get(cacheKey) !== entry) return;
        // A request that was closed must not hand its cancelled read to other requests.
        if (signal?.aborted) calendarCache.delete(cacheKey);
        else entry.expires = Math.min(entry.expires, fetchedAt + CALENDAR_FRESH_MS);
      });
      calendarCache.set(cacheKey, entry);
      return entry;
    };
    const cached = scope.view === "interview" ? calendarCache.get(cacheKey) : undefined;
    // A read from before this conversation's last calendar change no longer shows the calendar.
    if (cached && cached.expires > Date.now() && cached.fetchedAt > calendarChangedAt) {
      if (!cached.refreshing && Date.now() - cached.fetchedAt >= CALENDAR_FRESH_MS) {
        cached.refreshing = true;
        // The refresh outlives this request, so it gets its own deadline, not the page's signal.
        const startedAt = Date.now();
        const next = read(AbortSignal.timeout(30_000));
        next.then(
          () => {
            if (calendarCache.get(cacheKey) === cached) remember(next, undefined, startedAt);
          },
          () => {
            cached.refreshing = false;
          },
        );
      }
      const value = await cached.value;
      await fence();
      return value;
    }
    const value = read(deps.signal ?? AbortSignal.timeout(30_000));
    if (scope.view === "interview") remember(value, deps.signal);
    const result = await value;
    await fence();
    return result;
  };
  /** Only a page's verified rows are durable input; publishing never holds the role read. */
  const store = (
    source: Source,
    campaignId: string,
    checked: { observedAt: string; botId: string; operationId: string } | undefined,
    observed: RecruitingCorrespondence["emails"],
  ) => {
    if (!deps.jobs || !checked) return;
    for (let offset = 0; offset < observed.length; offset += 100)
      void deps.jobs
        .enqueue({
          name: "recruiting_inbox.project",
          payload: {
            observation: {
              threadId: scope.threadId,
              roleId: scope.roleId,
              sourceId: source.id,
              sourceRevision: source.revision,
              botId: checked.botId,
              campaignId,
              observedAt: checked.observedAt,
              emails: observed.slice(offset, offset + 100),
            },
          },
          replaceKey: `recruiting_inbox.project:${checked.operationId}:${offset}`,
          keepExisting: true,
        })
        .catch((error) =>
          getLogger().warn("recruiting.inbox_observation_enqueue_failed", {
            error: error instanceof Error ? error.name : "Unknown error",
          }),
        );
  };
  const emails = new Map(output.emails.map((email) => [email.id, email]));
  const events = new Map(output.events.map((event) => [event.id, event]));
  const contactEmails = new Set(
    [
      ...(scope.contactEmails ?? []),
      ...output.contacts.flatMap((contact) =>
        contact.emails.map((email) => email.address.toLowerCase()),
      ),
    ].map((email) => email.toLowerCase()),
  );
  // A role's campaigns: its bound one, its history, and drafts cloned or created for it later
  // (a clone sends a follow-up wave on its own campaign; gate d06ea499, send-at-night: its mail
  // never reached the Inbox). Read by kind within the account, then matched by exact key.
  const roleKeys = (source: { id: string }) => {
    const key = roleCampaignKey(source.id, scope.roleId);
    return { key, exact: [key, `${key}:history`], associated: `${key}:campaign:` };
  };
  const campaignBindings = sources.length
    ? await listRoleCampaigns(deps.prisma, { spaceId: actor.spaceId, roleId: scope.roleId })
    : [];
  for (const binding of campaignBindings)
    for (const value of Object.values(record(binding.binding.leads) ?? {})) {
      const email = record(value)?.email;
      if (typeof email === "string") contactEmails.add(email.toLowerCase());
    }
  const plans =
    scope.view === "interview"
      ? await (scope.plans ??
          listRecruitingSchedulingPlans(deps.prisma, actor, { threadId: scope.threadId }))
      : { plans: [], partial: false };
  const bookingIds = new Set<string>();
  const planBookingIds = new Map<string, string>();
  // Which saved candidate an event is with: the plan's own candidate, else a guest's saved email.
  const candidateByEmail = new Map<string, string>();
  for (const contact of output.contacts)
    for (const email of contact.emails) {
      const address = email.address.toLowerCase();
      if (!candidateByEmail.has(address)) candidateByEmail.set(address, contact.candidateKey);
    }
  const planCandidate = (plan: (typeof plans.plans)[number]) =>
    plan.candidate.candidateKey ?? candidateByEmail.get(plan.candidate.email.toLowerCase());
  const bookingCandidates = new Map<string, string>();
  // The address each plan booked its candidate by, for a person not saved in the role.
  const bookingEmails = new Map<string, string>();
  for (const plan of plans.plans) {
    if (plan.bookingEventId) {
      const eventId = `${plan.calendar.sourceId}:${plan.bookingEventId}`;
      bookingIds.add(eventId);
      planBookingIds.set(`plan:${plan.id}`, eventId);
      const candidateKey = planCandidate(plan);
      if (candidateKey) bookingCandidates.set(eventId, candidateKey);
      bookingEmails.set(eventId, plan.candidate.email.toLowerCase());
    }
  }
  // An interview booked from this role's conversation is the role's whoever its guests are, so a
  // booking for an email the recruiter typed shows here though no saved contact has that email.
  // It is matched by the event the calendar returned, never by a guest's other events.
  // The latest completed write to each event; a deleted one is shown as cancelled from what the
  // calendar last returned for it, since the calendar read no longer lists it.
  const cancelled = new Map<string, Record<string, unknown> | undefined>();
  const receipts = new Map<string, Record<string, unknown>>();
  if (scope.view === "interview") {
    const latest = new Map<string, NonNullable<ReturnType<typeof calendarWrite>>>();
    const shown = new Map<string, Record<string, unknown>>();
    for (const write of await deps.prisma.externalEffect.findMany({
      where: {
        spaceId: actor.spaceId,
        status: "completed",
        run: { spaceId: actor.spaceId, userId: actor.userId, threadId: scope.threadId },
        OR: CALENDAR_WRITES.map((tool) => ({ kind: { endsWith: tool } })),
      },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { request: true, result: true, updatedAt: true },
    })) {
      const change = calendarWrite(write);
      if (!change) continue;
      calendarChangedAt = Math.max(calendarChangedAt, write.updatedAt.getTime());
      bookingIds.add(change.id);
      if (!latest.has(change.id)) latest.set(change.id, change);
      if (change.event && !shown.has(change.id)) shown.set(change.id, change.event);
    }
    for (const [id, change] of latest) {
      if (change.deleted) cancelled.set(id, shown.get(id));
      else if (change.event?.id && change.event.status === "confirmed") receipts.set(id, change.event);
    }
  }
  for (const plan of plans.plans) {
    contactEmails.add(plan.candidate.email.toLowerCase());
    const candidateKey = planCandidate(plan);
    const event = RecruitingCorrespondenceSchema.shape.events.element.parse({
      id: `plan:${plan.id}`,
      roleAssociation: "booking",
      ...(candidateKey ? { candidateKey } : {}),
      candidateEmail: plan.candidate.email.toLowerCase(),
      kind: "event",
      title: `${plan.candidate.name} · ${plan.roleTitle}`,
      start: plan.calendar.start,
      end: plan.calendar.end,
      timeZone: plan.candidate.timeZone,
      attendees: googleEventArguments(plan).attendees.map(({ email }) => email),
      status: plan.bookingStatus === "completed" ? "booked" : (plan.bookingStatus ?? "planned"),
      location: null,
      url: null,
    });
    // Plans remain visible as plans; only a proven provider booking replaces its plan row.
    events.set(event.id, event);
  }
  /** One provider calendar event as an interview row of this role. */
  const calendarRow = (
    id: string,
    row: Record<string, unknown>,
    attendees: string[],
    status = recruitingInterviewStatus(row.status),
  ) => {
    const attendeeResponses = Array.isArray(row.attendees)
      ? row.attendees.flatMap((value) => {
          const guest = record(value);
          const status = guest?.responseStatus;
          if (
            !guest ||
            guest.organizer === true ||
            typeof guest.email !== "string" ||
            (status !== "needsAction" &&
              status !== "tentative" &&
              status !== "accepted" &&
              status !== "declined")
          )
            return [];
          return [{ email: guest.email, status }];
        })
      : [];
    const candidateKey =
      bookingCandidates.get(id) ??
      attendees.map((email) => candidateByEmail.get(email.toLowerCase())).find(Boolean);
    return RecruitingCorrespondenceSchema.shape.events.element.safeParse({
      id,
      roleAssociation: bookingIds.has(id) ? "booking" : "contact",
      ...(candidateKey ? { candidateKey } : {}),
      ...(bookingEmails.has(id) ? { candidateEmail: bookingEmails.get(id) } : {}),
      kind: "event",
      title: row.summary ?? null,
      start: record(row.start)?.dateTime,
      end: record(row.end)?.dateTime ?? null,
      timeZone: record(row.start)?.timeZone ?? null,
      attendees,
      ...(attendeeResponses.length ? { attendeeResponses } : {}),
      status,
      location: typeof row.location === "string" ? row.location : null,
      url: status === "cancelled" ? null : row.htmlLink ?? null,
      ...(bookingIds.has(id) && status === "booked" && row.status === "confirmed" &&
        !row.attendeesOmitted && isGoogleMeetUrl(googleEventMeetLink(row)) &&
        !attendeeResponses.some(person => person.status === "declined")
        ? { conferenceUrl: googleEventMeetLink(row) } : {}),
    });
  };
  const guestEmails = (row: Record<string, unknown>) =>
    Array.isArray(row.attendees)
      ? row.attendees.flatMap((value) =>
          typeof record(value)?.email === "string" ? [record(value)!.email as string] : [],
        )
      : [];
  output.partial ||= plans.partial;
  for (const source of sources) {
    const tool =
      scope.view === "interview"
        ? source.provider?.kind === "calendar"
          ? "list_events"
          : null
        : source.provider?.kind === "instantly"
          ? one
            ? "get_email"
            : "list_emails"
          : null;
    // A source without a credential is not connected yet; reading it only fails unauthenticated.
    if (
      !tool ||
      !source.enabled ||
      (!source.secretId && !hasPlatformMcpCredential(source)) ||
      // An expired sign-in waits for the recruiter to reconnect it.
      output.connections.find((connection) => connection.name === source.name)?.status ===
        "needs_connection" ||
      !source.assignments.some((permission) => allows(permission, tool))
    )
      continue;
    // With nobody to match, the calendar cannot hold one of this role's interviews.
    if (scope.view === "interview" && !contactEmails.size && !bookingIds.size) {
      output.status = "ready";
      output.checkedAt = new Date().toISOString();
      continue;
    }
    try {
      if (scope.view === "inbox") {
        const readCampaigns = new Set<string>();
        for (const binding of campaignBindings) {
          const keys = roleKeys(source);
          if (!keys.exact.includes(binding.row.key) && !binding.row.key.startsWith(keys.associated))
            continue;
          const campaignId = binding.row.campaignId;
          if (
            typeof campaignId !== "string" ||
            readCampaigns.has(campaignId) ||
            (one && campaignId !== one.campaignId)
          )
            continue;
          readCampaigns.add(campaignId);
          let cursor: string | undefined;
          let fetched = 0;
          const seenCursors = new Set<string>();
          do {
            const read: { value?: { observedAt: string; botId: string; operationId: string } } = {};
            // A sent email's notice carries the email itself, so it is stored without a mail read.
            const notice = scope.sent?.notice;
            const body = notice
              ? undefined
              : record(
                  await execute(
                    source,
                    one ? "native_instantly_get_email" : tool,
                    one
                      ? { id: one.providerMessageId }
                      : {
                          campaign_id: campaignId,
                          ...(scope.contactEmail ? { lead: scope.contactEmail } : {}),
                          limit: 100,
                          ...(cursor ? { starting_after: cursor } : {}),
                        },
                    (observedAt, botId, operationId) => {
                      read.value = { observedAt, botId, operationId };
                    },
                  ),
                );
            const values = notice
              ? [instantlySentNoticeEmail(notice, scope.sent!.providerMessageId, campaignId)]
              : one
                ? [body]
                : body?.items;
            if (!Array.isArray(values)) throw new Error("Invalid mail page");
            fetched += values.length;
            const observed: RecruitingCorrespondence["emails"] = [];
            for (const value of values) {
              const email = notice ? (value as InstantlyEmail) : readInstantlyEmail(value);
              if (
                !email ||
                email.campaign_id !== campaignId ||
                (scope.sent && email.id !== scope.sent.providerMessageId) ||
                (scope.message &&
                  (email.id !== scope.message.providerMessageId ||
                    email.thread_id !== scope.message.providerThreadId ||
                    !email.eaccount ||
                    email.eaccount.trim().toLowerCase() !==
                      scope.message.eaccount?.trim().toLowerCase()))
              ) {
                output.partial = true;
                continue;
              }
              const row = await mailRow(source, email, campaignId);
              if (!row) continue;
              emails.set(row.id, row);
              observed.push(row);
            }
            store(source, campaignId, read.value, observed);
            cursor =
              !one && typeof body?.next_starting_after === "string"
                ? body.next_starting_after
                : undefined;
            if (cursor) {
              if (!values.length || seenCursors.has(cursor))
                throw new Error("Invalid mail continuation");
              seenCursors.add(cursor);
            }
          } while (cursor && fetched <= (scope.pageEnd ?? 200));
          output.partial ||= !!cursor;
          output.status = "ready";
        }
        // The mail service files a person's reply under their newest campaign. A reply in another
        // of this account's own campaigns is the role's when the role emailed that person: the
        // rule the reply anchor and get_email use. Only campaigns a confirmed send of this account
        // emailed one of those people from can hold such a reply, so only those are read.
        if (!one && readCampaigns.size) {
          const emailed = new Set(contactEmails);
          for (const row of emails.values())
            if (row.direction === "sent" && row.campaignId && readCampaigns.has(row.campaignId))
              for (const to of row.recipients)
                for (const entry of addressparser(to))
                  if (entry.address) emailed.add(entry.address.trim().toLowerCase());
          const others = await otherCampaignsThatEmailed(
            deps.prisma,
            actor,
            [...readCampaigns],
            [...emailed],
            OTHER_CAMPAIGNS,
          );
          output.partial ||= others.length > OTHER_CAMPAIGNS;
          for (const campaignId of others.slice(0, OTHER_CAMPAIGNS)) {
            if (
              await deps.prisma.recruitingRoleCampaign.findFirst({
                where: {
                  spaceId: actor.spaceId,
                  userId: actor.userId,
                  mcpServerId: source.id,
                  campaignId,
                  AND: [{ roleId: { not: null } }, { roleId: { not: scope.roleId } }],
                },
                select: { id: true },
              })
            )
              continue;
            const read: { value?: { observedAt: string; botId: string; operationId: string } } = {};
            const body = record(
              await execute(
                source,
                tool,
                {
                  campaign_id: campaignId,
                  ...(scope.contactEmail ? { lead: scope.contactEmail } : {}),
                  limit: 100,
                },
                (observedAt, botId, operationId) => {
                  read.value = { observedAt, botId, operationId };
                },
              ),
            );
            if (!Array.isArray(body?.items)) throw new Error("Invalid mail page");
            output.partial ||= typeof body.next_starting_after === "string";
            const found: RecruitingCorrespondence["emails"] = [];
            for (const value of body.items) {
              const email = readInstantlyEmail(value);
              const from = (email?.lead ?? email?.from_address_email)?.trim().toLowerCase();
              if (email?.campaign_id !== campaignId || email.ue_type !== 2 || !from) continue;
              if (!emailed.has(from)) continue;
              const row = await mailRow(source, email, campaignId);
              if (!row) continue;
              emails.set(row.id, row);
              found.push(row);
            }
            // Stored for the account Inbox when the role's own confirmed send emailed the sender,
            // the fact the storage job checks again.
            const sent = await confirmedSendRecipients(
              deps.prisma,
              actor,
              [...readCampaigns],
              found.flatMap((row) => (row.sender ? [row.sender] : [])),
            );
            store(
              source,
              campaignId,
              read.value,
              found.filter((row) => row.sender && sent.has(row.sender.trim().toLowerCase())),
            );
          }
        }
        // Instantly was checked: a role without a campaign has no replies, not an unknown count.
        if (output.status === "not_checked") output.status = "ready";
      } else {
        const day = Math.floor(Date.now() / 86400000) * 86400000;
        const from = new Date(day - 30 * 86400000).toISOString();
        const to = new Date(day + 90 * 86400000).toISOString();
        let pageToken: string | undefined;
        const seenTokens = new Set<string>();
        for (;;) {
          // Google Calendar MCP's list_events: primary calendar by default, events in `events`.
          const args = {
            startTime: from,
            endTime: to,
            pageSize: 250,
            orderBy: "startTime",
            ...(pageToken ? { pageToken } : {}),
          };
          const body = record(await execute(source, tool, args));
          const rows = body?.events ?? [];
          if (!Array.isArray(rows)) throw new Error("Invalid calendar page");
          for (const value of rows) {
            const row = record(value);
            if (!row || typeof row.id !== "string" || !row.id.trim()) {
              output.partial = true;
              continue;
            }
            const id = `${source.id}:${row.id}`;
            const attendees = guestEmails(row);
            // The calendar's own owner and organizer are the recruiter, on every event; only
            // another guest can make an event one of this role's interviews.
            const guests = Array.isArray(row.attendees)
              ? row.attendees.flatMap((value) => {
                  const guest = record(value);
                  return guest?.self !== true &&
                    guest?.organizer !== true &&
                    typeof guest?.email === "string"
                    ? [guest.email]
                    : [];
                })
              : [];
            if (
              !bookingIds.has(id) &&
              !guests.some((email) => contactEmails.has(email.toLowerCase()))
            )
              continue;
            // Compare provider timestamps only. A lagging list must not undo a move.
            // A cancellation always wins, including a host withdrawal outside this role.
            const receipt = receipts.get(id);
            const newer = receipt && row.status === "confirmed" &&
              Date.parse(String(receipt.updated)) > Date.parse(String(row.updated));
            const event = newer
              ? calendarRow(id, receipt, guestEmails(receipt))
              : calendarRow(id, row, attendees);
            if (event.success) events.set(event.data.id, event.data);
            else output.partial = true;
          }
          const next = body?.nextPageToken;
          if (next === undefined || next === null) break;
          if (typeof next !== "string" || !next || seenTokens.has(next))
            throw new Error("Invalid calendar continuation");
          seenTokens.add(next);
          pageToken = next;
        }
        output.status = "ready";
      }
      output.checkedAt = new Date().toISOString();
      // This read of the source is current, so an earlier saved check of it no longer stands.
      const connection = output.connections.find((connection) => connection.name === source.name);
      if (connection) connection.checkIssue = null;
    } catch (error) {
      if (error instanceof IsolationError) throw error;
      output.partial = true;
      const connection = output.connections.find((connection) => connection.name === source.name);
      if (connection)
        connection.checkIssue = { status: "failed", checkedAt: new Date().toISOString() };
      output.status = "failed";
    }
  }
  output.emails = [...emails.values()].sort(
    (a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.id.localeCompare(a.id),
  );
  for (const [id, row] of cancelled) {
    const plan = [...planBookingIds].find(([, bookingId]) => bookingId === id)?.[0];
    const planned = plan ? events.get(plan) : undefined;
    if (planned) events.set(plan!, { ...planned, status: "cancelled" });
    // A stale calendar page must not revive the event or its join link after deletion.
    const listed = events.get(id);
    if (listed) {
      const { conferenceUrl: _oldLink, ...rest } = listed;
      events.set(id, { ...rest, status: "cancelled", url: null });
      continue;
    }
    if (!row) continue;
    const event = calendarRow(id, row, guestEmails(row), "cancelled");
    if (event.success) events.set(id, event.data);
  }
  for (const [planId, bookingId] of planBookingIds)
    if (events.has(bookingId)) events.delete(planId);
  if (scope.view === "interview") {
    const owners = await interviewBookingOwners(deps.prisma, actor, [...events.keys()].filter(id => !id.startsWith("plan:")));
    for (const [id, owner] of owners) if (owner !== scope.roleId) events.delete(id);
  }
  output.events = [...events.values()].sort(
    (a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id),
  );
  if (output.events.length || output.emails.length) output.status = "ready";
  else if (output.status === "ready") output.status = "empty";
}
