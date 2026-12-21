import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useSyncExternalStore } from "react";

// The last shortlist save that failed, read by whichever view shows the failure: the plan's
// shortlist limit when that refused it (the server's plan-limit error), else nothing.
let planLimit: number | null = null;
const listeners = new Set<() => void>();

/** The plan's shortlist limit when the server refused a shortlist for it, else null. */
export function shortlistPlanLimit(error: unknown): number | null {
  const data =
    error instanceof ORPCError ? (error.data as Record<string, unknown> | undefined) : undefined;
  return data?.planLimit === "shortlist" && typeof data.allowed === "number" ? data.allowed : null;
}

/** Remembers why a shortlist save failed, for ShortlistSaveError. */
export function noteShortlistFailure(error: unknown) {
  planLimit = shortlistPlanLimit(error);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** A failed shortlist save, saying the plan's limit when that is why. */
export function ShortlistSaveError({ fallback }: { fallback?: "retry" }) {
  const allowed = useSyncExternalStore(subscribe, () => planLimit);
  if (allowed !== null) return <Trans>Your plan allows {allowed} shortlisted people.</Trans>;
  return fallback === "retry" ? (
    <Trans>Could not update shortlist. Try again.</Trans>
  ) : (
    <Trans>Could not save shortlist</Trans>
  );
}
