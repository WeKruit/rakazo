import type { CallToolResult } from "@modelcontextprotocol/client";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorProvider,
  ConnectorRoute,
} from "@rakazo/adapter-kit";
import { eventMeetingLink } from "@rakazo/contracts";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { assertConnectorToolArgs } from "./lazy-tool-catalog.js";

/** The recruiter's own Google Calendar event tools whose card the reads below fill in. */
export const GOOGLE_CALENDAR_EVENT_WRITES = ["create_event", "update_event", "delete_event"];

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;

const GUEST_EMAIL: Record<string, string> = {
  ALL: "Google Calendar emails this to every guest; it returns no delivery record.",
  EXTERNAL_ONLY:
    "Google Calendar emails this to guests outside the organizer's domain only; it returns no delivery record.",
  NONE: "No guest email was requested.",
};

/** Keep the source event intact for booking verification. The SDK receives the provider's
 * attendee roles and RSVPs alongside the notification scope of this particular call.
 * Calendar returns an Event resource, which has no per-recipient dispatch or delivery records.
 */
export function googleCalendarToolResult(
  toolName: string,
  args: Row,
  result: CallToolResult,
  roleCalendar?: { path: string; sourceId: string },
): CallToolResult {
  const read = toolName === "get_event";
  if (result.isError || (!read && !GOOGLE_CALENDAR_EVENT_WRITES.includes(toolName))) return result;
  const body = mcpObject(result);
  const event =
    typeof body?.id === "string" && (toolName === "create_event" || body.id === args.eventId)
      ? body
      : null;
  const attendees = Array.isArray(event?.attendees) ? event.attendees.map(record) : null;
  const organizer =
    record(event?.organizer) ?? attendees?.find((person) => person?.organizer === true);
  const organizerEmail =
    typeof organizer?.email === "string" ? organizer.email.toLowerCase() : null;
  const receipt = {
    event: event && {
      id: event.id,
      ...(roleCalendar
        ? {
            eventPage:
              roleCalendar.path +
              "?" +
              new URLSearchParams({
                view: "interview",
                event: roleCalendar.sourceId + ":" + event.id,
              }),
          }
        : {}),
      status: event.status ?? null,
      start: event.start ?? null,
      end: event.end ?? null,
      organizer: organizer ?? null,
      reportedGuests:
        attendees?.filter(
          (person) =>
            person &&
            person.organizer !== true &&
            !(
              organizerEmail &&
              typeof person.email === "string" &&
              person.email.toLowerCase() === organizerEmail
            ),
        ) ?? null,
      ...(event.attendeesOmitted === true ? { attendeesOmitted: true } : {}),
    },
    ...(read
      ? {}
      : {
          requestedNotificationLevel: args.notificationLevel ?? "provider_default",
          // What Google Calendar does for this setting (Events sendUpdates); it returns no
          // per-guest delivery record.
          guestEmail:
            GUEST_EMAIL[String(args.notificationLevel)] ??
            "The calendar's default guest-email setting applied; it returns no delivery record.",
        }),
  };
  return {
    ...result,
    content: [
      { type: "text", text: `Calendar evidence\n${JSON.stringify(receipt)}` },
      ...result.content,
    ],
  };
}

/** One read on the same calendar source as the write, through the tools the bot holds. */
async function readSameCalendar(
  input: {
    connector: Pick<ConnectorProvider, "execute" | "resolveCall"> &
      Partial<Pick<ConnectorProvider, "discoverTools">>;
    context: AdapterContext;
    route: ConnectorRoute;
    authorize: (route: ConnectorRoute) => Promise<void>;
  },
  toolName: string,
  args: Row,
): Promise<Row> {
  if (!input.route.resourceId || typeof input.route.resourceRevision !== "number")
    throw new Error("Calendar source identity unavailable");
  const route = {
    connectorId: "mcp",
    resourceId: input.route.resourceId,
    resourceRevision: input.route.resourceRevision,
    toolName,
  };
  const same = (value: ConnectorRoute | undefined) =>
    value?.connectorId === route.connectorId &&
    value.resourceId === route.resourceId &&
    value.resourceRevision === route.resourceRevision &&
    value.toolName === route.toolName;
  await input.authorize(route);
  const executionId = `${input.context.operationId}:calendar-${toolName}${typeof args.calendarId === "string" ? `:${args.calendarId}` : ""}`;
  const direct = (await input.connector.discoverTools?.(input.context))?.find((tool) =>
    same(tool.route),
  );
  const resolved = direct
    ? { tool: direct, call: { tool: direct.name, route, args, executionId } }
    : await input.connector.resolveCall?.(
        {
          tool: route.toolName,
          route: route,
          args: args,
          executionId,
        },
        input.context,
      );
  if (
    !resolved ||
    !same(resolved.tool.route) ||
    !same(resolved.call.route) ||
    stableJsonValue(resolved.call.args) !== stableJsonValue(args)
  )
    throw new Error("Calendar read unavailable");
  assertConnectorToolArgs(resolved.tool.inputSchema, args);
  return readCalendarResult(input.connector, resolved.call, input.context);
}

/** Execute one known calendar route through its normal assignment check and read its provider result. */
export async function readCalendarResult(
  connector: Pick<ConnectorProvider, "execute">,
  call: ConnectorCall,
  context: AdapterContext,
): Promise<Row> {
  const results: unknown[] = [];
  for await (const event of connector.execute(call, context)) {
    if (event.type === "error") throw new Error("Calendar read failed");
    if (event.type === "result") results.push(event.data);
  }
  const envelope = record(results[0]);
  const body = record(mcpObject(results[0]));
  if (results.length !== 1 || !body || envelope?.isError === true || "error" in (envelope ?? {}))
    throw new Error("Calendar read failed");
  return body;
}

/**
 * Whether invitations from this exact connected account go out as `requested`, checked before a
 * host is promised. Google's calendar list names each calendar by its address but marks none as
 * primary, and an event is created on the primary calendar. So the requested address must be a
 * listed calendar whose own event-list header (title, time zone, access, last change) is the
 * primary calendar's header. A list that does mark one primary is read by that mark.
 */
export async function confirmCalendarOrganizer(
  input: Parameters<typeof readSameCalendar>[0],
  requested: string,
): Promise<void> {
  const refused = () =>
    new Error(
      `The connected calendar cannot send an invitation as ${requested}. No guest was added.`,
    );
  const page = await readSameCalendar(input, "list_calendars", {});
  const listed = Array.isArray(page.calendars)
    ? page.calendars.map(record).filter((row): row is Row => !!row)
    : [];
  const address = requested.toLowerCase();
  const marked = listed.filter((row) => row.primary === true);
  if (marked.length) {
    if (marked.length === 1 && String(marked[0]!.id).toLowerCase() === address) return;
    throw refused();
  }
  const named = listed.find((row) => String(row.id).toLowerCase() === address);
  if (!named || typeof named.id !== "string") throw refused();
  const start = new Date();
  const window = {
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 60_000).toISOString(),
    pageSize: 1,
  };
  const header = (calendar: Row) =>
    JSON.stringify([calendar.summary, calendar.timeZone, calendar.accessRole, calendar.updated]);
  const primary = await readSameCalendar(input, "list_events", { calendarId: "primary", ...window });
  const own = await readSameCalendar(input, "list_events", { calendarId: named.id, ...window });
  if (header(primary) !== header(own)) throw refused();
}

const dateTime = (value: unknown) => {
  const at = record(value)?.dateTime;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : undefined;
};

export function eventTime(
  value: unknown,
  fallbackZone?: string,
): { at: string; zone?: string } | undefined {
  const time = typeof value === "string" ? { dateTime: value } : (value as Record<string, unknown>);
  const at = time?.dateTime ?? time?.date;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return undefined;
  const zone = typeof time.timeZone === "string" ? time.timeZone : fallbackZone;
  // A calendar reads a time without an offset as wall time in the event's zone, not UTC.
  const instant = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(at)
    ? zone && wallTimeIn(at, zone)
    : at;
  return instant ? { at: instant, ...(zone ? { zone } : {}) } : undefined;
}

/** The instant a wall-clock time ("2026-11-04T14:00:00") names in a time zone. */
function wallTimeIn(wall: string, zone: string): string | undefined {
  try {
    const asUtc = Date.parse(`${wall}Z`);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const offset = (instant: number) => {
      const parts = Object.fromEntries(
        formatter.formatToParts(instant).map((part) => [part.type, part.value]),
      );
      return (
        Date.UTC(
          Number(parts.year),
          Number(parts.month) - 1,
          Number(parts.day),
          Number(parts.hour),
          Number(parts.minute),
          Number(parts.second),
          new Date(instant).getUTCMilliseconds(),
        ) - instant
      );
    };
    // On the date the clocks change, a wall time can be missing or name two instants.
    // Leave those unresolved for the existing explicit-offset check instead of guessing.
    const day = 86_400_000;
    const offsets = [...new Set([offset(asUtc - day), offset(asUtc + day)])];
    const valid = offsets.filter((value) => offset(asUtc - value) === value);
    return valid.length === 1 ? new Date(asUtc - valid[0]!).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/** Google preserves duration when only startTime changes. The card, conflict read and the
 * meeting account must use that same interval. https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/update_event */
export function calendarChangeInterval(
  args: Row,
  original?: { start?: unknown; end?: unknown; timeZone?: unknown } | null,
) {
  const zone = args.timeZone ?? original?.timeZone;
  const instant = (time: unknown) =>
    eventTime(time, typeof zone === "string" ? zone : undefined)?.at;
  const startTime = instant(args.startTime ?? original?.start);
  let endTime = instant(args.endTime ?? original?.end);
  if (
    args.startTime !== undefined && args.endTime === undefined && startTime &&
    typeof original?.start === "string" && typeof original.end === "string"
  ) {
    const end = Date.parse(startTime) + Date.parse(original.end) - Date.parse(original.start);
    if (Number.isFinite(end)) endTime = new Date(end).toISOString();
  }
  return { startTime, endTime };
}

/**
 * What the recruiter needs on a Google Calendar card that the request itself does not say: the
 * event a move or cancellation changes (null when it could not be read), and the recruiter's own
 * events already in the new time (null when the calendar could not be checked).
 */
export async function googleCalendarApprovalFacts(input: {
  connector: Pick<ConnectorProvider, "resolveCall" | "execute">;
  ownHolds?: ReadonlySet<string>;
  context: AdapterContext;
  route: ConnectorRoute;
  args: Row;
  authorize: (route: ConnectorRoute) => Promise<void>;
}): Promise<Row> {
  const { args } = input;
  const calendarId = typeof args.calendarId === "string" ? { calendarId: args.calendarId } : {};
  const facts: Row = {};
  let original: Row | undefined;
  if (input.route.toolName !== "create_event") {
    try {
      if (typeof args.eventId !== "string" || !args.eventId) throw new Error("No event id");
      const event = await readSameCalendar(input, "get_event", {
        eventId: args.eventId,
        ...calendarId,
      });
      const start = dateTime(event.start);
      if (event.id === args.eventId && event.status === "cancelled") facts.originalCancelled = true;
      if (event.id !== args.eventId || event.status === "cancelled" || event.attendeesOmitted === true || !start) throw new Error("Event read changed");
      original = {
        updated: event.updated ?? null,
        organizer: record(event.organizer)?.email ?? null,
        summary: typeof event.summary === "string" ? event.summary : null,
        start,
        end: dateTime(event.end) ?? null,
        timeZone: record(event.start)?.timeZone ?? null,
        attendees: Array.isArray(event.attendees) ? event.attendees : [],
        // Its video link: a Zoom meeting moves or is deleted with the event (meeting-links.ts).
        meetingLink: eventMeetingLink(event) ?? null,
      };
      facts.originalEvent = original;
    } catch {
      facts.originalEvent = null;
    }
  }
  if (input.route.toolName === "delete_event" || (!args.startTime && !args.endTime)) return facts;
  try {
    const { startTime, endTime } = calendarChangeInterval(args, original);
    if (typeof startTime !== "string" || typeof endTime !== "string")
      throw new Error("Interval unknown");
    const page = await readSameCalendar(input, "list_events", {
      ...calendarId,
      startTime,
      endTime,
      ...(typeof args.timeZone === "string" ? { timeZone: args.timeZone } : {}),
      pageSize: 50,
    });
    // Google leaves `events` out of a page with no events (an empty repeated field). An event
    // whose time is not a timed span (all-day, or an unexpected shape) and a further page are
    // stated as facts for the card, never a reason to refuse the booking.
    const events = Array.isArray(page.events) ? page.events : [];
    const unchecked: Row[] = [];
    if (page.nextPageToken) facts.calendarMoreEvents = true;
    facts.calendarConflicts = events.flatMap((value) => {
      const event = record(value);
      const start = dateTime(event?.start);
      const end = dateTime(event?.end);
      if (!event) return [];
      if (
        (args.eventId && event.id === args.eventId) ||
        event.status === "cancelled" ||
        event.availability === "AVAILABILITY_FREE" ||
        event.transparency === "transparent"
      ) return [];
      if (!start || !end) {
        unchecked.push({
          summary: typeof event.summary === "string" ? event.summary : null,
          start: event.start ?? null,
          end: event.end ?? null,
        });
        return [];
      }
      // A private hold can include the organizer as the only attendee.
      if (
        typeof event.id === "string" && input.ownHolds?.has(event.id) &&
        !event.attendeesOmitted && (!event.attendees || (Array.isArray(event.attendees) &&
          event.attendees.every((person) => record(person)?.organizer === true))) &&
        Date.parse(start) === Date.parse(startTime) && Date.parse(end) === Date.parse(endTime)
      ) return [];
      return [{ start, end }];
    });
    if (unchecked.length) facts.calendarUncheckedEvents = unchecked;
  } catch {
    facts.calendarConflicts = null;
  }
  return facts;
}
