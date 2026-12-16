import { USER_CONNECTIONS, userConnectionAt, ZOOM_MEETING_TOOLS } from "@rakazo/core";
import {
  connectAskBlock,
  findAccountConnectAsk,
  loadConnectServer,
  type PrismaClient,
} from "@rakazo/db";

import { unfiledCorrespondence } from "./candidate-mail-disposition.js";
import { hasPlatformMcpCredential } from "./mcp-connector.js";

type ConnectBlock = ReturnType<typeof connectAskBlock>;
/** roleId: the role conversation asking; its unfiled correspondence holds the card (see below). */
type Scope = { spaceId: string; userId: string; botId: string; threadId: string; roleId?: string };

const meetingGrant = (slug: string) =>
  slug === "zoom" ? { allowAllTools: false, allowedTools: ZOOM_MEETING_TOOLS } : {};

const key = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** A provider name → the user's server row, creating it (unconnected, assigned to this bot) from the catalog. */
async function resolveProvider(prisma: PrismaClient, scope: Scope, provider: string) {
  const wanted = key(provider);
  const entry = USER_CONNECTIONS.find((item) =>
    [item.slug, item.name, ...item.aliases].some((name) => key(name) === wanted),
  );
  const rows = await prisma.mcpServer.findMany({
    where: { spaceId: scope.spaceId, userId: scope.userId, enabled: true },
    select: { id: true, slug: true, name: true, endpoint: true },
  });
  const row = rows.find(
    (server) =>
      key(server.slug) === wanted ||
      key(server.name) === wanted ||
      (entry !== undefined && userConnectionAt(server.endpoint) === entry),
  );
  if (row) return { serverId: row.id };
  if (!entry)
    return {
      error: `No connector named "${provider}". Available: ${USER_CONNECTIONS.map((item) => item.name).join(", ")}.`,
    };
  try {
    // Same row add_mcp_server/Integrations create: no credential yet; the card's Connect supplies it.
    return await prisma.$transaction(async (tx) => {
      const server = await tx.mcpServer.create({
        data: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          slug: entry.slug,
          name: entry.name,
          transport: "streamable_http",
          endpoint: entry.endpoint,
          enabled: true,
        },
        select: { id: true },
      });
      await tx.botMcpServer.create({
        data: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botId,
          serverId: server.id,
          ...meetingGrant(entry.slug),
        },
      });
      return { serverId: server.id };
    });
  } catch (error) {
    // P2002: a disabled row already owns this slug.
    if ((error as { code?: unknown } | null)?.code !== "P2002") throw error;
    return {
      error: `${entry.name} exists but is disabled in Integrations.`,
    };
  }
}

/** request_connection: connected → result; otherwise one pending connect card per server and thread. */
export async function requestConnection(
  prisma: PrismaClient,
  scope: Scope,
  args: Record<string, unknown>,
  pause: (block: ConnectBlock) => Promise<boolean | void>,
) {
  let serverId = typeof args.serverId === "string" ? args.serverId.trim() : "";
  const provider = typeof args.provider === "string" ? args.provider.trim() : "";
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if ((!serverId && !provider) || !reason || reason.length > 240)
    return { error: "request_connection needs serverId or provider, and a one-sentence reason." };
  if (!serverId) {
    const resolved = await resolveProvider(prisma, scope, provider);
    if ("error" in resolved) return resolved;
    serverId = resolved.serverId;
  }
  const server = await loadConnectServer(prisma, scope, serverId);
  if (!server) return { error: "No enabled MCP server with that serverId exists." };
  // A product-provided service is connected for everyone; it never needs a card.
  const platform = hasPlatformMcpCredential({ ...server, secretId: null });
  if (server.connected || (platform && server.assigned))
    return {
      status: "connected" as const,
      message: `${server.name} is already connected and assigned to you (connectors_search_tools group "${server.slug}").`,
    };
  const connection = userConnectionAt(server.endpoint);
  if (!connection)
    return {
      error: `Not shown: ${server.name} cannot be connected here. Only ${USER_CONNECTIONS.map((item) => item.name).join(" and ")} can be connected.`,
    };
  // A user connection's row may come from Integrations or another agent; this agent gets the same
  // assignment resolveProvider gives a new row, so the recruiter sees the card instead of a refusal.
  if (!server.assigned)
    await prisma.botMcpServer
      .create({
        data: {
          spaceId: scope.spaceId, userId: scope.userId, botId: scope.botId, serverId,
          ...meetingGrant(connection.slug),
        },
      })
      .catch((error: unknown) => {
        // P2002: a concurrent request assigned it first.
        if ((error as { code?: unknown } | null)?.code !== "P2002") throw error;
      });
  if (server.credential)
    return {
      status: "connected" as const,
      message: `${server.name} is already connected and assigned to you (connectors_search_tools group "${server.slug}").`,
    };
  const existingCard = async () => {
    const pending = await findAccountConnectAsk(prisma, {
      spaceId: scope.spaceId,
      userId: scope.userId,
      serverId,
    });
    return pending
      ? {
          status: "pending" as const,
          askId: pending.id,
          message:
            pending.threadId === scope.threadId
              ? `The original ${server.name} connection card is still available here. The recruiter can use its Connect button to authorize their account.`
              : `The recruiter already has a ${server.name} Connect card open in another conversation, waiting for them; no second card was shown.`,
        }
      : null;
  };
  const existing = await existingCard();
  if (existing) return existing;
  // The card holds this conversation until the recruiter answers it, so an email this role was
  // given is filed first; otherwise its materials wait behind the card.
  const [unfiled] = scope.roleId
    ? await unfiledCorrespondence(prisma, scope, scope.roleId, null)
    : [];
  if (unfiled)
    return {
      error:
        `${unfiled.sender}'s email ${unfiled.providerMessageId}${unfiled.messageAt ? ` of ${unfiled.messageAt.toISOString()}` : ""} ` +
        "has no filing decision (recruiting_notes resolve_mail_materials). A Connect card holds this conversation until the recruiter answers it. No card was shown.",
    };
  const shown = await pause(
    connectAskBlock({
      serverId,
      name: server.name.slice(0, 80),
      reason,
    }),
  );
  if (shown === false)
    return (
      (await existingCard()) ?? {
        error: "The connection card could not be opened in this conversation.",
      }
    );
  return undefined;
}
