import type { AdapterContext, ConnectorRoute } from "@rakazo/adapter-kit";
import type { ExternalMeeting } from "@rakazo/contracts";
import { zoomMeetingId } from "@rakazo/contracts";
import { ZOOM_MCP_ENDPOINT, type ZOOM_MEETING_TOOLS } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { connectedZoom } from "@rakazo/db";
import { failureText } from "../../agent-session/tools/effects.js";
import { sanitizeConnectorError } from "../../connector-safety.js";
import { requireMcpToolAssignment } from "../../mcp-connector.js";
import type { ExternalMeetingProvider, MeetingLinkDeps } from "./meeting-links.js";

const privateFields = new Set(["starturl", "password", "encryptedpassword", "zak", "accesstoken", "refreshtoken"]);

// Only the guest URL can leave this boundary. Even an error may contain a host start URL.
function publicAnswer(value: unknown): string {
  const answer = mcpObject(value) ?? value;
  const text = answer instanceof Error ? answer.message : typeof answer === "string" ? answer :
    JSON.stringify(answer, (field, item) =>
      privateFields.has(field.replaceAll("_", "").toLowerCase()) ? undefined : item);
  return sanitizeConnectorError((text ?? "No response")
    .replace(/https?:[^\s"'<>]*?(?:\/s\/|[?&]zak=)[^\s"'<>]*/gi, "[host link omitted]"));
}

/** Only a guest field or a single meeting URL in a text reply is usable. Echoed meeting
 * titles, agendas and host credentials never identify the room to edit or delete. */
export function zoomJoinUrl(value: unknown): string | undefined {
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("{") || text.startsWith("[")) {
      try { return zoomJoinUrl(JSON.parse(text)); } catch { return undefined; }
    }
    const links = new Set(Array.from(text.matchAll(/https:\/\/[^\s"'<>)\]]+/g), m => m[0]).filter(link => zoomMeetingId(link)));
    return links.size === 1 ? [...links][0] : undefined;
  }
  if (Array.isArray(value)) {
    const links = new Set(value.map(zoomJoinUrl).filter(Boolean));
    return links.size === 1 ? [...links][0] : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const guest = row.join_url ?? row.joinUrl;
  if (typeof guest === "string") {
    const id = zoomMeetingId(guest);
    const expected = row.id ?? row.meetingId ?? row.meeting_id;
    return id && (expected == null || String(expected) === id) ? guest.trim() : undefined;
  }
  return zoomJoinUrl(row.structuredContent ?? row.data ?? row.result ?? row.meeting ?? row.content ?? row.text);
}

async function zoomCall(
  deps: MeetingLinkDeps, context: AdapterContext, source: ExternalMeeting,
  toolName: (typeof ZOOM_MEETING_TOOLS)[number], args: Record<string, unknown>, executionId: string,
) {
  const route: ConnectorRoute = {
    connectorId: "mcp", resourceId: source.sourceId, resourceRevision: source.sourceRevision, toolName,
  };
  const assignment = await requireMcpToolAssignment(deps.prisma, context, route, toolName);
  if (assignment.server.endpoint !== ZOOM_MCP_ENDPOINT || !assignment.server.secretId)
    throw new Error("Zoom is no longer connected to this account.");
  let result: unknown;
  for await (const event of deps.connector.execute({ tool: toolName, route, args, executionId }, context)) {
    if (event.type === "error") throw new Error(publicAnswer(event.message));
    if (event.type === "result") result = event.data;
  }
  if (result == null) throw new Error("No response from Zoom. The meeting change is unconfirmed.");
  const body = mcpObject(result);
  if ([result, body, body?.result].some(row => failureText(row) !== undefined ||
      (row as { status?: unknown } | null)?.status === "error")) throw new Error(publicAnswer(result));
  return result;
}

// Zoom's meeting fields (https://developers.zoom.us/docs/api/meetings/), UTC for both writes.
// No invitees: Google Calendar alone sends notifications to the reviewed guests.
function meetingTime(startTime: string, endTime?: string, timeZone?: string) {
  const start = Date.parse(startTime);
  const end = endTime ? Date.parse(endTime) : NaN;
  return {
    start_time: new Date(start).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...(end > start ? { duration: Math.round((end - start) / 60_000) } : {}),
    ...(timeZone ? { timezone: timeZone } : {}),
  };
}

export const zoomMeetings: ExternalMeetingProvider = {
  connected: connectedZoom,
  owns: url => zoomMeetingId(url) !== undefined,
  async create(deps, context, source, args, key) {
    const answer = await zoomCall(deps, context, source, "meeting_create", {
      topic: String(args.summary).slice(0, 200), type: 2,
      ...meetingTime(String(args.startTime), String(args.endTime), typeof args.timeZone === "string" ? args.timeZone : undefined),
    }, key);
    const link = zoomJoinUrl(answer);
    // A text-only reply can echo the supplied summary. It cannot identify another meeting.
    if (link && String(args.summary).includes(link))
      throw new Error(`Zoom returned the link already in the title. ${publicAnswer(answer)}`);
    if (!link) throw new Error(`Zoom returned no meeting link. ${publicAnswer(answer)}`);
    return link;
  },
  async change(deps, context, source, link, change, key) {
    const meetingId = zoomMeetingId(link);
    const answer = change
      ? await zoomCall(deps, context, source, "meeting_update", {
          meetingId, ...meetingTime(change.startTime, change.endTime, change.timeZone),
        }, key)
      : await zoomCall(deps, context, source, "meeting_delete", { meetingId }, key);
    return publicAnswer(answer);
  },
};
