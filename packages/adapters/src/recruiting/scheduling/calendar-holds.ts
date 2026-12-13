/**
 * Private holds on the recruiter's calendar for interview times a reply proposes to a candidate
 * (recruiter's card 2026-12-13: block proposed times privately). The role lists the times in a
 * structured field on its reply (P9: the model reads the email, code carries the field); the
 * holds follow that reply's send and end at the candidate's booking or the next proposal. A hold
 * has no guest, so it notifies nobody and needs no card of its own (P17: internal write).
 */
import { randomUUID } from "node:crypto";
import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import { GOOGLE_CALENDAR_ENDPOINT } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readCalendarResult } from "../../google-calendar-approval.js";
import { requireMcpToolAssignment } from "../../mcp-connector.js";

export const PROPOSED_TIMES_FIELD = "proposed_interview_times";
const MAX_TIMES = 6;

export interface ProposedTime {
  start: string;
  lengthInMinutes: number;
}

const DESCRIPTION =
  "Interview times this email offers the candidate, each as {start: ISO 8601 date-time with its UTC offset, lengthInMinutes}; [] when it offers none. The card shows them, and when the email is sent each is held privately on the recruiter's calendar until this candidate books.";

/** The reply tools' parameter beside open_questions and the file link, required like open_questions. */
export function withProposedTimes(schema: Record<string, unknown>): Record<string, unknown> {
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  return {
    ...schema,
    required: [...required.filter((name) => name !== PROPOSED_TIMES_FIELD), PROPOSED_TIMES_FIELD],
    properties: {
      ...((schema.properties ?? {}) as Record<string, unknown>),
      [PROPOSED_TIMES_FIELD]: {
        type: "array",
        maxItems: MAX_TIMES,
        items: {
          type: "object",
          properties: {
            start: { type: "string" },
            lengthInMinutes: { type: "integer", minimum: 5, maximum: 480 },
          },
          required: ["start", "lengthInMinutes"],
          additionalProperties: false,
        },
        description: DESCRIPTION,
      },
    },
  };
}

/** Splits the card-only times off a reply's arguments, so the mail service never sees them. */
export function takeProposedTimes(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  times: ProposedTime[];
} {
  const { [PROPOSED_TIMES_FIELD]: value, ...rest } = args;
  if (value === undefined) return { args: rest, times: [] };
  if (!Array.isArray(value) || value.length > MAX_TIMES)
    throw new Error(`Not sent: ${PROPOSED_TIMES_FIELD} lists at most ${MAX_TIMES} times. Nothing was sent.`);
  const times = value.map((item) => {
    const row = item as Partial<ProposedTime> | null;
    const length = Number(row?.lengthInMinutes);
    if (
      typeof row?.start !== "string" ||
      !/[zZ]|[+-]\d\d:\d\d$/.test(row.start) ||
      !Number.isFinite(Date.parse(row.start)) ||
      !Number.isInteger(length) ||
      length < 5 ||
      length > 480
    )
      throw new Error(
        `Not sent: each ${PROPOSED_TIMES_FIELD} entry needs start (an ISO date-time with its offset) and lengthInMinutes. Nothing was sent.`,
      );
    return { start: new Date(row.start).toISOString(), lengthInMinutes: length };
  });
  return { args: rest, times };
}

interface HoldDeps {
  prisma: PrismaClient;
  connector: Pick<ConnectorProvider, "execute">;
}

interface HoldScope {
  spaceId: string;
  userId: string;
  roleId: string;
  candidateEmail: string;
}

/** The account's connected Google Calendar, or null when none is connected. */
async function connectedCalendar(prisma: PrismaClient, scope: Pick<HoldScope, "spaceId" | "userId">) {
  return prisma.mcpServer.findFirst({
    where: {
      spaceId: scope.spaceId,
      userId: scope.userId,
      enabled: true,
      endpoint: GOOGLE_CALENDAR_ENDPOINT,
      OR: [{ secretId: { not: null } }, { transport: "stdio" }],
    },
    select: { id: true, revision: true },
  });
}

/** Whether a sent reply's proposed times can be held: the account has a connected calendar. */
export async function calendarConnected(prisma: PrismaClient, scope: Pick<HoldScope, "spaceId" | "userId">) {
  return Boolean(await connectedCalendar(prisma, scope));
}

async function calendarCall(
  deps: HoldDeps,
  context: AdapterContext,
  calendar: { id: string; revision: number },
  toolName: "create_event" | "delete_event",
  args: Record<string, unknown>,
  executionId: string,
) {
  const route: ConnectorRoute = {
    connectorId: "mcp",
    resourceId: calendar.id,
    resourceRevision: calendar.revision,
    toolName,
  };
  // The bot's own assignment of this calendar tool, as for every other calendar call it makes.
  await requireMcpToolAssignment(deps.prisma, context, route, toolName);
  return readCalendarResult(
    deps.connector,
    { tool: toolName, route, args, executionId },
    context,
  );
}

const email = (value: string) => value.trim().toLowerCase();

/** Deletes this candidate's current holds in the role from the calendar; returns how many ended. */
export async function releaseCalendarHolds(
  deps: HoldDeps,
  context: AdapterContext,
  scope: HoldScope,
  /** Holds this reply placed stay: a repeated send outcome is the same proposal. */
  keepReplyEffectId?: string,
): Promise<number> {
  const held = (
    await deps.prisma.recruitingCalendarHold.findMany({
      where: {
        spaceId: scope.spaceId,
        userId: scope.userId,
        roleId: scope.roleId,
        candidateEmail: email(scope.candidateEmail),
        status: "held",
      },
    })
  ).filter((hold) => hold.replyEffectId !== keepReplyEffectId);
  let released = 0;
  for (const hold of held) {
    const calendar = await deps.prisma.mcpServer.findFirst({
      where: { id: hold.calendarSourceId, spaceId: scope.spaceId, userId: scope.userId, enabled: true },
      select: { id: true, revision: true },
    });
    try {
      if (calendar && hold.eventId)
        await calendarCall(deps, context, calendar, "delete_event", { eventId: hold.eventId }, `${context.operationId}:release-hold-${hold.id}`);
      await deps.prisma.recruitingCalendarHold.update({
        where: { id: hold.id },
        data: { status: "released", releasedAt: new Date() },
      });
      released += 1;
    } catch (error) {
      // A hold that could not be deleted stays held, so a later release tries it again.
      await deps.prisma.recruitingCalendarHold.update({
        where: { id: hold.id },
        data: { error: String(error instanceof Error ? error.message : error).slice(0, 300) },
      });
    }
  }
  return released;
}

export interface PlacedHold {
  start: string;
  end: string;
  status: "held" | "failed";
  error?: string;
}

/**
 * After the proposing reply is sent: the candidate's earlier holds in the role end (new times
 * replace them) and each proposed time is held as a private, guest-less busy event.
 */
export async function placeCalendarHolds(
  deps: HoldDeps,
  context: AdapterContext,
  scope: HoldScope & { replyEffectId: string; roleTitle?: string },
  times: ProposedTime[],
): Promise<PlacedHold[]> {
  if (!times.length) return [];
  const calendar = await connectedCalendar(deps.prisma, scope);
  if (!calendar)
    return times.map((time) => ({
      start: time.start,
      end: new Date(Date.parse(time.start) + time.lengthInMinutes * 60_000).toISOString(),
      status: "failed",
      error: "No calendar is connected to this account.",
    }));
  await releaseCalendarHolds(deps, context, scope, scope.replyEffectId);
  const placed: PlacedHold[] = [];
  for (const time of times) {
    const startAt = new Date(time.start);
    const endAt = new Date(startAt.getTime() + time.lengthInMinutes * 60_000);
    const row = {
      spaceId: scope.spaceId,
      userId: scope.userId,
      roleId: scope.roleId,
      candidateEmail: email(scope.candidateEmail),
      calendarSourceId: calendar.id,
      replyEffectId: scope.replyEffectId,
      startAt,
      endAt,
    };
    // One hold per reply and time: a repeated send outcome never places it twice.
    const earlier = await deps.prisma.recruitingCalendarHold.findUnique({
      where: { replyEffectId_startAt: { replyEffectId: scope.replyEffectId, startAt } },
    });
    if (earlier) {
      placed.push({ start: startAt.toISOString(), end: endAt.toISOString(), status: earlier.status === "failed" ? "failed" : "held" });
      continue;
    }
    try {
      const event = await calendarCall(
        deps,
        context,
        calendar,
        "create_event",
        {
          summary: `Hold: interview with ${scope.candidateEmail}`,
          description: `Proposed to ${scope.candidateEmail}${scope.roleTitle ? ` for ${scope.roleTitle}` : ""}. Held until they choose a time.`,
          startTime: startAt.toISOString(),
          endTime: endAt.toISOString(),
          visibility: "private",
          availability: "AVAILABILITY_BUSY",
          notificationLevel: "NONE",
        },
        `${scope.replyEffectId}:hold-${startAt.toISOString()}`,
      );
      if (typeof event.id !== "string" || !event.id) throw new Error("The calendar returned no event id.");
      await deps.prisma.recruitingCalendarHold.create({
        data: { id: randomUUID(), ...row, eventId: event.id, status: "held" },
      });
      placed.push({ start: startAt.toISOString(), end: endAt.toISOString(), status: "held" });
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error).slice(0, 300);
      await deps.prisma.recruitingCalendarHold.create({
        data: { id: randomUUID(), ...row, status: "failed", error: message },
      });
      placed.push({ start: startAt.toISOString(), end: endAt.toISOString(), status: "failed", error: message });
    }
  }
  return placed;
}

/** The role's current holds, for the scheduling read: which busy times are its own proposals. */
export async function roleCalendarHolds(prisma: PrismaClient, scope: Omit<HoldScope, "candidateEmail">) {
  const rows = await prisma.recruitingCalendarHold.findMany({
    where: { spaceId: scope.spaceId, userId: scope.userId, roleId: scope.roleId, status: "held" },
    orderBy: { startAt: "asc" },
    take: 50,
  });
  return rows.map((row) => ({
    candidateEmail: row.candidateEmail,
    start: row.startAt.toISOString(),
    end: row.endAt.toISOString(),
  }));
}
