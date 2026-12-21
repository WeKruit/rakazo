import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";

/**
 * A role's Emails page has two tabs: the mail it sent and received, and the emails it sends
 * (user 12-18: drafts are a tab of Emails, not a second page).
 */
export function RoleEmailTabs(props: { current: "inbox" | "drafts" }) {
  const [params] = useSearchParams();
  const link = (view: "inbox" | "drafts") => {
    const next = new URLSearchParams(params);
    next.set("view", view);
    for (const key of ["mailThread", "mailMessage", "crmCandidate"]) next.delete(key);
    return `?${next}`;
  };
  const tab = (view: "inbox" | "drafts", label: ReactNode) => (
    <Link
      to={link(view)}
      aria-current={props.current === view ? "page" : undefined}
      className={`-mb-px border-b-2 px-1 pb-2 text-sm ${
        props.current === view
          ? "border-primary font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
    </Link>
  );
  return (
    <nav className="mb-4 flex gap-6 border-b">
      {tab("inbox", <Trans>Sent and replies</Trans>)}
      {tab("drafts", <Trans>Drafts</Trans>)}
    </nav>
  );
}
