import { ConnectionEmailDrafts } from "@rakazo/contracts";
import { sendRecipients, USER_CONNECTIONS, userConnectionAt } from "@rakazo/core";
import {
  connectAskBlock,
  findAccountConnectAsk,
  loadConnectServer,
  type PrismaClient,
} from "@rakazo/db";

import { hasPlatformMcpCredential } from "./mcp-connector.js";

type ConnectBlock = ReturnType<typeof connectAskBlock>;
type Scope = { spaceId: string; userId: string; botId: string; threadId: string };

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

/**
 * A mail connect card keeps the agent's own reason and adds any address the recruiter typed that
 * the reason leaves out (gate 9fd9c2ff: the card never showed the address). A fixed line here
 * replaced the agent's "not sent yet" and claimed a kept draft even when none existed.
 */
function mailReason(reason: string, recruiterText: string) {
  const missing = sendRecipients({ text: recruiterText }).filter(
    (address) => !reason.toLowerCase().includes(address),
  );
  return missing.length ? `${reason} (${missing.join(", ")})` : reason;
}

/** request_connection: connected → result; otherwise one pending connect card per server and thread. */
export async function requestConnection(
  prisma: PrismaClient,
  scope: Scope,
  args: Record<string, unknown>,
  pause: (block: ConnectBlock) => Promise<boolean | void>,
  recruiterText = "",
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
      error: `Not shown: ${server.name} cannot be connected here. Only Gmail and Google Calendar can be connected.`,
    };
  if (!server.assigned)
    return {
      error: `${server.name} is not assigned to you.`,
    };
  const mail = connection.slug === "gmail";
  const drafts = ConnectionEmailDrafts.safeParse(args.drafts);
  if (args.purpose === "send_email" || args.drafts !== undefined) {
    if (!mail || !drafts.success)
      return {
        error:
          "To connect Gmail for sending, include the complete addressed email draft(s) in drafts. Connecting only grants account access; sending requires separate approval.",
      };
  }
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
  const shown = await pause(
    connectAskBlock({
      serverId,
      name: server.name.slice(0, 80),
      ...(drafts.success ? { drafts: drafts.data } : {}),
      reason: mail ? mailReason(reason, recruiterText) : reason,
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
