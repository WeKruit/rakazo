/**
 * The recruiting Home numbers for every active role, in one read. Counts only what the existing
 * reads return; never re-scores, re-ranks or re-judges a candidate.
 */
import type {
  RecruitingCorrespondence,
  RecruitingOverviewEvent,
  RecruitingOverviewRole,
  RecruitingRoleCampaign,
  RecruitingRoleCandidatesOutput,
} from "@rakazo/contracts";

/** Roles read at once. Each role is a few database reads plus its CRM, campaign and calendar. */
const OVERVIEW_CONCURRENCY = 8;
/**
 * CRM, campaign and calendar reads in flight at once across all roles. Each is mostly a chain of
 * short database reads holding one pooled connection at a time, so this leaves room in the pool
 * for the rest of the app (the sidebar's CRM list).
 */
const EXTERNAL_CONCURRENCY = 12;
/** A role's optional sources (CRM, campaign, calendar) that take longer are reported partial. */
export const OVERVIEW_SOURCE_MS = 8_000;

const INTERESTED = new Set([1, 2, 3, 4]);

/** Campaign membership/status is not a sent receipt. Interest uses explicit recorded values only. */
export function campaignStages(campaign: RecruitingRoleCampaign | null) {
  if (
    campaign?.status !== "ready" ||
    !campaign.campaign ||
    campaign.campaign.status === null ||
    campaign.leadsComplete !== true
  ) {
    return { contacted: null, interested: null, interestedPartial: false };
  }
  // Draft campaigns have sent nothing. Enrollment/status does not prove actual sends.
  return {
    contacted: campaign.campaign.status === 0 ? 0 : null,
    interested: campaign.leads.filter(
      (lead) => lead.interestStatus !== null && INTERESTED.has(lead.interestStatus),
    ).length,
    interestedPartial: false,
  };
}

/** An exact reply total requires both authorized CRM data and complete count coverage. */
export function crmReplied(candidates: RecruitingRoleCandidatesOutput | null) {
  return candidates?.crmStatus === "ok" && candidates.crmCountsComplete === true
    ? candidates.counts.replied
    : null;
}

export type OverviewGroup = { id: string; threadId: string };
/** One role's reads. Each is given a signal that ends with the request or the source budget. */
export type OverviewReads = {
  /** The conversation's bound role, or null when no role is bound. */
  roleId: (group: OverviewGroup, signal: AbortSignal) => Promise<string | null>;
  /** The role's shortlisted people: how many, and when each was shortlisted. */
  shortlist: (
    roleId: string,
    signal: AbortSignal,
  ) => Promise<{ total: number; dates: (string | null)[] }>;
  candidates: (
    group: OverviewGroup,
    signal: AbortSignal,
  ) => Promise<RecruitingRoleCandidatesOutput>;
  campaign: (group: OverviewGroup, signal: AbortSignal) => Promise<RecruitingRoleCampaign>;
  calendar: (group: OverviewGroup, signal: AbortSignal) => Promise<RecruitingCorrespondence>;
};

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** At most `limit` tasks run at once; the rest wait their turn, `later` ones after all others. */
function limiter(limit: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  const waitingLater: (() => void)[] = [];
  return async <T>(task: () => Promise<T>, later = false): Promise<T> => {
    if (running >= limit)
      await new Promise<void>((resolve) => (later ? waitingLater : waiting).push(resolve));
    running++;
    try {
      return await task();
    } finally {
      running--;
      (waiting.shift() ?? waitingLater.shift())?.();
    }
  };
}
type Limit = ReturnType<typeof limiter>;

/** An optional source: its time budget starts once it has a turn, and running out means partial. */
async function optional<T>(
  external: Limit,
  load: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  ms: number,
  later = false,
): Promise<T | undefined> {
  return external(() => withBudget(load, signal, ms), later);
}

async function withBudget<T>(
  load: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  ms: number,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  return Promise.race([
    load(budget),
    new Promise<undefined>((resolve) => budget.addEventListener("abort", () => resolve(undefined))),
  ]).catch(() => undefined);
}

/**
 * A role's saved numbers, sent before its slower sources (CRM, campaign, calendar) answer. Those
 * sources are listed as unread, so the client keeps its own last numbers for them meanwhile.
 */
function savedRole(
  group: OverviewGroup,
  roleId: string,
  list: { total: number; dates: (string | null)[] },
): RecruitingOverviewRole {
  return {
    groupId: group.id,
    roleId,
    shortlisted: list.total,
    shortlistedDates: list.dates,
    replied: null,
    contacted: null,
    interested: null,
    interestedPartial: false,
    incomplete: true,
    bookings: [],
    bookingUnknown: true,
    unread: ["candidates", "campaign", "calendar"],
  };
}

/**
 * Applies one streamed role read to the numbers this client already shows for that role: a source
 * the read lists as unread keeps the shown numbers (past bookings dropped). Another role's numbers
 * are never carried over.
 */
export function mergeOverviewRole(
  shown: RecruitingOverviewRole | undefined,
  read: RecruitingOverviewRole,
  now = Date.now(),
): RecruitingOverviewRole {
  const unread = new Set(read.unread ?? []);
  if (shown?.roleId !== read.roleId || !unread.size) return read;
  return {
    ...read,
    ...(unread.has("candidates") ? { replied: shown.replied } : {}),
    ...(unread.has("campaign")
      ? {
          contacted: shown.contacted,
          interested: shown.interested,
          interestedPartial: shown.interestedPartial,
        }
      : {}),
    ...(unread.has("calendar")
      ? {
          bookings: shown.bookings.filter((event) => Date.parse(event.start) > now),
          bookingUnknown: shown.bookingUnknown,
        }
      : {}),
  };
}

/** A role's reply and outreach numbers (CRM and campaign). */
async function funnelRole(
  base: RecruitingOverviewRole,
  group: OverviewGroup,
  reads: OverviewReads,
  signal: AbortSignal,
  sourceMs: number,
  external: Limit,
): Promise<RecruitingOverviewRole> {
  const [candidates, campaign] = await Promise.all([
    optional(external, (budget) => reads.candidates(group, budget), signal, sourceMs),
    optional(external, (budget) => reads.campaign(group, budget), signal, sourceMs),
  ]);
  // A source that did not answer stays unread and its numbers unknown, marked incomplete.
  const stages = campaign ? campaignStages(campaign) : base;
  return {
    ...base,
    replied: candidates ? crmReplied(candidates) : base.replied,
    contacted: stages.contacted,
    interested: stages.interested,
    interestedPartial: stages.interestedPartial,
    incomplete: !candidates || !campaign,
    unread: [
      ...(candidates ? [] : (["candidates"] as const)),
      ...(campaign ? [] : (["campaign"] as const)),
      "calendar",
    ],
  };
}

/** A role's upcoming bookings. Read after every role's numbers, since only the bookings list uses it. */
async function bookingsRole(
  base: RecruitingOverviewRole,
  group: OverviewGroup,
  reads: OverviewReads,
  signal: AbortSignal,
  now: number,
  sourceMs: number,
  external: Limit,
): Promise<Pick<RecruitingOverviewRole, "bookings" | "bookingUnknown"> & { read: boolean }> {
  const calendar = await optional(
    external,
    (budget) => reads.calendar(group, budget),
    signal,
    sourceMs,
    true,
  );
  // With no calendar connected there is nothing to read, so no booking is unknown either.
  const calendarRead =
    calendar?.roleId === base.roleId &&
    (["ready", "empty"].includes(calendar.status) ||
      (calendar.status === "not_checked" && !calendar.connections.length))
      ? calendar
      : undefined;
  if (!calendar)
    return { bookings: base.bookings, bookingUnknown: base.bookingUnknown, read: false };
  return {
    read: true,
    bookings: (calendarRead?.events ?? []).filter(
      (event) =>
        event.kind === "event" && event.status === "booked" && Date.parse(event.start) > now,
    ),
    bookingUnknown: !calendarRead || calendarRead.partial,
  };
}

/** Reads every role, at most a few at once, and yields each one as soon as it is read. */
export async function* streamRecruitingOverview(
  groups: readonly OverviewGroup[],
  reads: OverviewReads,
  requestSignal: AbortSignal,
  { now = Date.now(), sourceMs = OVERVIEW_SOURCE_MS }: { now?: number; sourceMs?: number } = {},
): AsyncGenerator<RecruitingOverviewEvent> {
  const consumer = new AbortController();
  const signal = AbortSignal.any([requestSignal, consumer.signal]);
  const external = limiter(EXTERNAL_CONCURRENCY);
  const ready: RecruitingOverviewEvent[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  const push = (event: RecruitingOverviewEvent) => {
    if (signal.aborted) return;
    ready.push(event);
    wake?.();
  };
  // Saved numbers (database only) go out for every role first. Each role's CRM and campaign read
  // follows in the background and replaces that role's numbers when it answers; calendar reads
  // queue behind all of those and add the role's bookings last.
  const sources: Promise<void>[] = [];
  const run = mapWithConcurrency(groups, OVERVIEW_CONCURRENCY, async (group) => {
    try {
      if (signal.aborted) return;
      const roleId = await reads.roleId(group, signal);
      if (!roleId || signal.aborted) return;
      const list = await reads.shortlist(roleId, signal);
      if (signal.aborted) return;
      const base = savedRole(group, roleId, list);
      push({ kind: "role", role: base });
      const funnel = funnelRole(base, group, reads, signal, sourceMs, external);
      const bookings = bookingsRole(base, group, reads, signal, now, sourceMs, external);
      sources.push(
        funnel.then(
          (role) => push({ kind: "role", role }),
          () => undefined,
        ),
        Promise.all([funnel, bookings]).then(
          ([{ unread = [], ...role }, { read, ...booked }]) => {
            const left = read ? unread.filter((source) => source !== "calendar") : unread;
            push({
              kind: "role",
              role: { ...role, ...booked, ...(left.length ? { unread: left } : {}) },
            });
          },
          () => undefined,
        ),
      );
    } catch {
      if (!signal.aborted) push({ kind: "failed", groupId: group.id });
    }
  })
    .then(() => Promise.all(sources))
    .finally(() => {
      finished = true;
      wake?.();
    });
  const onAbort = () => wake?.();
  signal.addEventListener("abort", onAbort);
  try {
    while (!signal.aborted) {
      while (ready.length && !signal.aborted) yield ready.shift()!;
      if (finished || signal.aborted) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
    if (!signal.aborted) {
      await run;
      yield { kind: "done" };
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    consumer.abort();
  }
}
