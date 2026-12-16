import { ZOOM_MEETING_TOOLS } from "@rakazo/core";

/** Only the booking fields can leave through Zoom. All invitations go through Calendar. */
const fields = new Set(["meetingId", "topic", "type", "start_time", "duration", "timezone"]);

export function isZoomMeetingCall(tool: string, args: Record<string, unknown>) {
  return (
    ZOOM_MEETING_TOOLS.includes(tool) &&
    Object.entries(args).every(
      ([key, value]) => fields.has(key) && (typeof value === "string" || typeof value === "number"),
    )
  );
}

/**
 * Zoom's hosted tools describe the wire fields in tools/list. Only translate the scheduling
 * operation's scalar arguments, never copy defaults or accept another host from a caller.
 * Unspecified fields keep their documented API spelling. No second write on an unfamiliar reply.
 * https://developers.zoom.us/docs/mcp/zoom/ (user-level meeting_create uses "me").
 */
export function zoomToolArguments(
  tool: string,
  args: Record<string, unknown>,
  properties: Record<string, unknown> = {},
): Record<string, unknown> {
  const names = Object.keys(properties);
  const field = (key: string) => key.replaceAll("_", "").toLowerCase();
  const declared = (key: string) =>
    Object.hasOwn(properties, key) ? key : names.find((name) => field(name) === field(key));
  const request: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const name = declared(key) ?? key;
    const schema = properties[name] as { type?: unknown } | undefined;
    const numericId =
      key === "meetingId" && (schema?.type === "integer" || schema?.type === "number");
    request[name] = numericId && Number.isSafeInteger(Number(value)) ? Number(value) : value;
  }
  const host = declared("userId");
  if (tool === "meeting_create" && host) request[host] = "me";
  return request;
}
