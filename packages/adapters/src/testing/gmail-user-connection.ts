import type * as Core from "@rakazo/core";
import { vi } from "vitest";

/**
 * `@rakazo/core` with the recruiter's Gmail listed as a user connection again, for tests of the
 * Gmail mail implementation that USER_CONNECTIONS switches off. Use as
 * `vi.mock("@rakazo/core", () => import("./testing/gmail-user-connection.js").then((m) => m.coreWithGmail()))`;
 * set `gmailListed.value = false` to see the product as shipped.
 */
export const gmailListed = { value: true };

export async function coreWithGmail(): Promise<typeof Core> {
  const core = await vi.importActual<typeof Core>("@rakazo/core");
  const userConnectionAt = ((endpoint: string | null | undefined) => {
    if (endpoint?.replace(/\/$/, "") !== core.GMAIL_MCP_ENDPOINT) return core.userConnectionAt(endpoint);
    return gmailListed.value
      ? { slug: "gmail", name: "Gmail", endpoint: core.GMAIL_MCP_ENDPOINT, aliases: [] }
      : undefined;
  }) as unknown as typeof core.userConnectionAt;
  return {
    ...core,
    userConnectionAt,
    recruiterService: (server) => Boolean(userConnectionAt(server.endpoint)) || core.recruiterService(server),
  };
}
