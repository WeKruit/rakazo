import type { MeetingLinkProvider } from "@rakazo/contracts";
import { MeetingLinkProviderSchema } from "@rakazo/contracts";
import { ZOOM_MCP_ENDPOINT } from "@rakazo/core";
import type { PrismaClient } from "./client.js";

type Scope = { spaceId: string; userId: string };
type Db = Pick<PrismaClient, "recruitingMeetingLinkChoice" | "mcpServer">;

/** The recruiter's connected Zoom account, or null when none is connected. */
export function connectedZoom(prisma: Pick<PrismaClient, "mcpServer">, actor: Scope) {
  return prisma.mcpServer.findFirst({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      enabled: true,
      endpoint: ZOOM_MCP_ENDPOINT,
      transport: "streamable_http",
      secretId: { not: null },
    },
    orderBy: { updatedAt: "desc" },
    select: { id: true, revision: true },
  });
}

/**
 * How this recruiter's interview video links are made, for every role: Google Meet unless they
 * chose Zoom, and whether a Zoom account is connected to make them.
 */
export async function readMeetingLinkChoice(
  prisma: Db,
  actor: Scope,
): Promise<{ provider: MeetingLinkProvider; zoomConnected: boolean }> {
  const [provider, zoom] = await Promise.all([
    preferredMeetingLink(prisma, actor),
    connectedZoom(prisma, actor),
  ]);
  return { provider, zoomConnected: Boolean(zoom) };
}

export async function preferredMeetingLink(prisma: Db, actor: Scope): Promise<MeetingLinkProvider> {
  const choice = await prisma.recruitingMeetingLinkChoice.findUnique({
    where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
    select: { provider: true },
  });
  return MeetingLinkProviderSchema.parse(choice?.provider ?? "google_meet");
}

/** The one write for the recruiter's meeting tool: Settings and the agent's standing_choices. */
export async function setMeetingLinkChoice(prisma: Db, actor: Scope, provider: MeetingLinkProvider) {
  const chosen = MeetingLinkProviderSchema.parse(provider);
  await prisma.recruitingMeetingLinkChoice.upsert({
    where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
    create: { userId: actor.userId, spaceId: actor.spaceId, provider: chosen },
    update: { provider: chosen },
  });
  return readMeetingLinkChoice(prisma, actor);
}
