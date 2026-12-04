import { isConnectFailure } from "./remote-mcp.js";

/**
 * Whether an outside write that failed may still have been carried out by the provider.
 *
 * Stripe's idempotency rules (docs.stripe.com/api/idempotent_requests): a request that failed on
 * the connection, timed out or was answered with a 5xx has an unknown result, and is never taken
 * as not done. Only two failures prove nothing happened: the provider's own answer below 500
 * (`status` on the error, as InstantlyRestError and GmailAnswerError carry it), and a connection
 * that never opened, so the request never left (`isConnectFailure`, gRPC's transparent retry).
 * Callers ask only once their write request was started; a failure before it is never unknown.
 */
export function writeOutcomeUnknown(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status < 500) return false;
  return !isConnectFailure(error);
}
