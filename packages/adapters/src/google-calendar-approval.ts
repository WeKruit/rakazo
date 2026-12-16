import type { CallToolResult } from "@modelcontextprotocol/client";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorProvider,
  ConnectorRoute,
} from "@rakazo/adapter-kit";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { bookingTime, eventTime } from "./approval-ask.js";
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
  recruiterTimeZone?: string,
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
  // Google returns times in the calendar's own offset; the recruiter reads them in their zone.
  const start = eventTime(event?.start);
  const end = eventTime(event?.end, start?.zone);
  const shownZone = recruiterTimeZone ?? start?.zone;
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
      ...(start && end && shownZone
        ? {
            recruiterTime: {
              start: bookingTime(start.at, shownZone),
              end: bookingTime(end.at, shownZone),
            },
          }
        : {}),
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
      original = event;
      facts.originalEvent = {
        updated: event.updated ?? null,
        organizer: record(event.organizer)?.email ?? null,
        summary: typeof event.summary === "string" ? event.summary : null,
        start,
        end: dateTime(event.end) ?? null,
        timeZone: record(event.start)?.timeZone ?? null,
        attendees: Array.isArray(event.attendees) ? event.attendees : [],
      };
    } catch {
      facts.originalEvent = null;
    }
  }
  if (input.route.toolName === "delete_event" || (!args.startTime && !args.endTime)) return facts;
  try {
    const startTime = args.startTime ?? dateTime(original?.start);
    const endTime = args.endTime ?? dateTime(original?.end);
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
