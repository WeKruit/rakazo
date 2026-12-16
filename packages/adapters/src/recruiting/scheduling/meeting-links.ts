/** One meeting per approved calendar effect. Google Meet is native to the calendar. */
import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import type { ExternalMeeting, MeetingLinkProvider, RecruitingSchedulingPlanInput } from "@rakazo/contracts";
import { isGoogleMeetUrl, MEETING_LINK_LABELS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { preferredMeetingLink, readBookedMeeting } from "@rakazo/db";
import { sanitizeConnectorError } from "../../connector-safety.js";
import { zoomMeetings } from "./zoom-meetings.js";

type Scope = { spaceId: string; userId: string };
type Args = Record<string, unknown>;
type Move = { startTime: string; endTime?: string; timeZone?: string };
export interface MeetingLinkDeps {
  prisma: PrismaClient;
  connector: Pick<ConnectorProvider, "execute">;
}

export interface ExternalMeetingProvider {
  connected(prisma: PrismaClient, actor: Scope): Promise<{ id: string; revision: number } | null>;
  owns(link: string): boolean;
  create(deps: MeetingLinkDeps, context: AdapterContext, source: ExternalMeeting, args: Args, key: string): Promise<string>;
  change(deps: MeetingLinkDeps, context: AdapterContext, source: ExternalMeeting, link: string, move: Move | null, key: string): Promise<string>;
}

const providers: Record<ExternalMeeting["provider"], ExternalMeetingProvider> = { zoom: zoomMeetings };

export async function planMeetingLink(
  prisma: PrismaClient, actor: Scope, requested?: MeetingLinkProvider,
): Promise<Pick<RecruitingSchedulingPlanInput, "addGoogleMeetUrl" | "externalMeeting" | "meetingLinkFallback">> {
  const provider = requested ?? await preferredMeetingLink(prisma, actor);
  if (provider === "google_meet") return { addGoogleMeetUrl: true };
  const source = await providers[provider].connected(prisma, actor);
  if (!source) return {
    addGoogleMeetUrl: true,
    meetingLinkFallback: { requested: provider, reason: "not_connected" },
  };
  return { externalMeeting: { provider, sourceId: source.id, sourceRevision: source.revision } };
}

/** Called only after the approved calendar effect was taken, including on delivery retries. */
export async function createMeetingLink(
  deps: MeetingLinkDeps, context: AdapterContext, source: ExternalMeeting, args: Args, key: string,
) {
  const provider = providers[source.provider];
  const current = await provider.connected(deps.prisma, context);
  if (current?.id !== source.sourceId || current.revision !== source.sourceRevision)
    throw new Error(`${MEETING_LINK_LABELS[source.provider]} is disconnected or changed since the invitation was reviewed.`);
  return provider.create(deps, context, source, args, key);
}

/** A pasted URL on a different event is never authority to edit the recruiter's meeting. */
export async function managedMeeting(
  prisma: PrismaClient, actor: Scope, route: ConnectorRoute, eventId: string, link: string,
) {
  if (isGoogleMeetUrl(link) || route.connectorId !== "mcp" || !route.resourceId ||
      typeof route.resourceRevision !== "number") return undefined;
  const source = await readBookedMeeting(prisma, actor, {
    sourceId: route.resourceId, sourceRevision: route.resourceRevision,
  }, eventId, link);
  return source && providers[source.provider].owns(link) ? source : undefined;
}

export type ManagedEvent = {
  meetingLink: string;
  managedMeeting: ExternalMeeting;
  start?: string;
  end?: string;
  timeZone?: string;
};

/** A failed second write stays visible beside the successful calendar change. */
export async function followMeetingLink(
  deps: MeetingLinkDeps,
  context: AdapterContext,
  change: {
    toolName: string; link: string; source: ExternalMeeting; startTime?: unknown; endTime?: unknown; timeZone?: unknown;
  },
) {
  const { link, source } = change;
  const provider = providers[source.provider];
  if (!provider.owns(link)) return undefined;
  const move = change.toolName === "update_event" && typeof change.startTime === "string"
    ? {
        startTime: change.startTime,
        ...(typeof change.endTime === "string" && { endTime: change.endTime }),
        ...(typeof change.timeZone === "string" && { timeZone: change.timeZone }),
      } : null;
  if (!move && change.toolName !== "delete_event") return undefined;
  const base = { meetingLink: link, meetingTool: MEETING_LINK_LABELS[source.provider] };
  try {
    const current = await provider.connected(deps.prisma, context);
    if (current?.id !== source.sourceId || current.revision !== source.sourceRevision)
      return { ...base, outcome: "not_connected" };
    const key = `${context.operationId}:${change.toolName}:${source.sourceId}`;
    const answer = await provider.change(deps, context, source, link, move, key);
    return { ...base, outcome: move ? "moved" : "deleted", providerAnswer: answer };
  } catch (error) {
    return { ...base, outcome: "failed", providerAnswer: sanitizeConnectorError(error) };
  }
}
