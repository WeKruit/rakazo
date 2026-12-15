import { Trans } from "@lingui/react/macro";
import { FileText } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

/** One step to the role's job brief: its requirements and the client's feedback on one page. */
export function RoleDetailsMenu() {
  const [params] = useSearchParams();
  const view = params.get("view");
  const current = view === "brief" || view === "feedback";
  const next = new URLSearchParams(params);
  next.set("view", "brief");
  next.delete("detail");
  return (
    <Link
      to={`?${next}`}
      aria-current={current ? "page" : undefined}
      className={`app-no-drag inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring ${current ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground"}`}
    >
      <FileText size={15} aria-hidden className="sm:hidden" />
      <span className="sr-only sm:not-sr-only">
        <Trans>Job brief</Trans>
      </span>
    </Link>
  );
}

/** The role's must-haves in one line under the candidate tabs; the job brief has the rest. */
export function MustHavesLine({ mustHaves }: { mustHaves: readonly string[] }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">
        <Trans>Must-haves</Trans>
      </span>
      {mustHaves.length ? (
        mustHaves.map((statement) => (
          <span
            key={statement}
            className="max-w-72 truncate rounded-md border border-border px-2 py-0.5"
            title={statement}
          >
            {statement}
          </span>
        ))
      ) : (
        <span className="text-muted-foreground">
          <Trans>None saved yet</Trans>
        </span>
      )}
    </div>
  );
}
