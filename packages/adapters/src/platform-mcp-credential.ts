import type { McpServer } from "@rakazo/db";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";

export const INSTANTLY_MCP = "https://mcp.instantly.ai/mcp";
export const FULLENRICH_MCP = "https://mcp.fullenrich.com/mcp";

export function platformMcpCredential(
  server: Pick<McpServer, "secretId" | "transport" | "endpoint">,
) {
  if (server.transport !== "streamable_http") return undefined;
  // Outreach mail ships with the product: when the deployment has its account, every user's
  // connection uses it, including one that still holds a key saved before.
  if (server.endpoint === INSTANTLY_MCP) {
    const key = process.env.INSTANTLY_API_KEY?.trim();
    return key ? { key, label: "Outreach email", replacesSecret: true } : undefined;
  }
  // Contact enrichment ships with the product the same way. A key saved before (or copied with an
  // account from another deployment, where it cannot be decrypted) must not shadow it.
  if (server.endpoint === FULLENRICH_MCP) {
    const key = process.env.FULLENRICH_API_KEY?.trim();
    if (key) return { key, label: "Contact enrichment", replacesSecret: true };
    return server.secretId ? undefined : { key, label: "Contact enrichment" };
  }
  if (server.secretId) return undefined;
  // People search also works keyless at a lower rate limit, so a missing key is not a setup gap.
  if (server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT)
    return { key: process.env.EXA_API_KEY?.trim(), label: "People search", keyless: true };
  return undefined;
}

/**
 * ContactOut and LeadMagic are deployment credentials for the same email lookup.
 * A missing key skips that source. It is never a connection the recruiter configures.
 */
export function deploymentContactKeys(): { contactout?: string; leadmagic?: string } {
  const contactout = process.env.CONTACTOUT_API_KEY?.trim();
  const leadmagic = process.env.LEADMAGIC_API_KEY?.trim();
  return {
    ...(contactout ? { contactout } : {}),
    ...(leadmagic ? { leadmagic } : {}),
  };
}

/** Connection readiness only; never return deployment credentials to product clients. */
export function hasPlatformMcpCredential(
  server: Pick<McpServer, "secretId" | "transport" | "endpoint">,
): boolean {
  const credential = platformMcpCredential(server);
  return Boolean(credential?.key || credential?.keyless);
}

/** An assigned platform-mail server still needs a deployment or account credential to serve mail. */
export function unconnectedOutreachMail(
  server: Pick<McpServer, "secretId" | "transport" | "endpoint">,
): boolean {
  return server.endpoint === INSTANTLY_MCP && !server.secretId && !hasPlatformMcpCredential(server);
}

/**
 * True when this Instantly connection runs on the deployment's shared account, so every campaign,
 * lead and email must be proven to belong to the caller before it is read or changed.
 */
export function sharedInstantlyAccount(
  server: Pick<McpServer, "secretId" | "transport" | "endpoint">,
): boolean {
  return (
    server.endpoint === INSTANTLY_MCP && Boolean(platformMcpCredential(server)?.replacesSecret)
  );
}
