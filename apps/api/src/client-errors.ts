import { getLogger } from "@rakazo/logging";

/** One line per browser crash, next to the server's own errors, keyed to the account. */
export function logClientError(
  actor: { userId: string; spaceId: string },
  input: {
    kind: "render" | "error" | "unhandledrejection";
    message: string;
    stack?: string;
    componentStack?: string;
    path: string;
  },
) {
  getLogger().error("client.error", {
    userId: actor.userId,
    spaceId: actor.spaceId,
    ...input,
  });
}
