import { Trans } from "@lingui/react/macro";
import { FileText } from "lucide-react";
import type { ReactNode } from "react";
import { createContext, useContext, useEffect } from "react";
import { Link, useSearchParams } from "react-router-dom";

/**
 * The role's main actions (job brief, role chat), supplied by the shell. A page header that
 * shows them claims them, so the shell shows them on its own only where no header does.
 */
export const RoleActionsContext = createContext<{
  actions: ReactNode;
  claim: () => () => void;
} | null>(null);

/** The role's main actions at the end of a page's title row. */
export function RoleActions() {
  const slot = useContext(RoleActionsContext);
  const claim = slot?.claim;
  useEffect(() => claim?.(), [claim]);
  return slot?.actions ? (
    <div className="ms-auto flex shrink-0 items-center gap-2">{slot.actions}</div>
  ) : null;
}

/** Pages that are the role's own conversation: its job brief opens over the role's Candidates. */
const CONVERSATION_VIEWS = new Set([null, "conversation", "brief", "feedback"]);

/** Where the role's job brief opens: a panel beside the page the recruiter is on. */
export function useRoleBriefHref() {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  if (CONVERSATION_VIEWS.has(params.get("view"))) next.set("view", "results");
  next.set("brief", "1");
  next.delete("detail");
  return `?${next}`;
}

/** One step to the role's job brief: its requirements, ideals and preferences in one panel. */
export function RoleDetailsMenu() {
  const [params] = useSearchParams();
  const current = params.get("brief") === "1";
  const href = useRoleBriefHref();
  return (
    <Link
      to={href}
      aria-current={current ? "page" : undefined}
      className={`app-no-drag inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring ${current ? "bg-muted font-medium" : "bg-background hover:bg-muted"}`}
    >
      <FileText size={15} aria-hidden />
      <span className="sr-only sm:not-sr-only">
        <Trans>Job brief</Trans>
      </span>
    </Link>
  );
}

/**
 * The role's must-haves under the candidate tabs, each in full, numbered like the job brief; the
 * job brief edits them.
 */
export function MustHavesLine({ mustHaves }: { mustHaves: readonly string[] }) {
  const href = useRoleBriefHref();
  return (
    <div className="flex min-w-0 items-start gap-3 py-1 text-sm" data-testid="must-haves-line">
      <details className="min-w-0">
        <summary className="cursor-pointer font-medium hover:underline">
          <Trans>Must-haves</Trans>{" "}
          <span className="text-muted-foreground tabular-nums">{mustHaves.length}</span>
        </summary>
        {mustHaves.length ? (
          <ol className="mt-2 max-w-prose space-y-2">
            {mustHaves.map((statement, index) => (
              <li key={statement} className="flex min-w-0 gap-2 leading-5">
                <span className="shrink-0 text-muted-foreground tabular-nums">{index + 1}.</span>
                <span className="min-w-0 break-words">{statement}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-muted-foreground">
            <Trans>None saved yet</Trans>
          </p>
        )}
      </details>
      <Link
        to={href}
        className="shrink-0 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      >
        <Trans>Edit</Trans>
      </Link>
    </div>
  );
}
