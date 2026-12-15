import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { CandidateEmailLookupOutput } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useState } from "react";
import { rpc } from "../../lib/rpc";
import { statusText } from "./shared";

type Person = CandidateEmailLookupOutput["people"][number];
export type EmailLookup = (candidateKeys: string[]) => Promise<CandidateEmailLookupOutput>;

/** The lookup the role agent uses for find_emails, called straight from the page: no chat turn. */
export function emailLookup(
  conversation: { groupId: string } | { botId: string },
  roleId: string,
  onDone: () => void,
): EmailLookup {
  return async (candidateKeys) => {
    const result = await rpc.recruiting.findEmails({
      ...conversation,
      command: { roleId, candidateKeys, clientNonce: crypto.randomUUID() },
    });
    onDone();
    return result;
  };
}

function PersonOutcome({ person }: { person: Person }) {
  const { t } = useLingui();
  if (person.outcome === "found")
    return (
      <>
        {person.emails.map((email) => (
          <span className="block break-all" key={email.address}>
            {email.address}{" "}
            <small className="text-muted-foreground">
              {[
                email.type === "work" ? t`Work` : t`Personal`,
                email.origin === "profile" ? t`From their profile` : t`Lookup`,
                email.status ? statusText(email.status) : t`Not checked`,
              ].join(" · ")}
            </small>
          </span>
        ))}
      </>
    );
  if (person.outcome === "still_looking")
    return <Trans>Still looking. Check back in a few minutes.</Trans>;
  if (person.outcome === "no_profile") return <Trans>No LinkedIn profile to look up.</Trans>;
  if (person.outcome === "not_shortlisted") return <Trans>Shortlist to find their email.</Trans>;
  return <Trans>None found</Trans>;
}

/** Find email for the person open in the panel, with its cost and its answer in place. */
export function FindEmailButton({
  find,
  shortlisted,
}: {
  find: () => Promise<CandidateEmailLookupOutput>;
  /** Lookups are for shortlisted people only. */
  shortlisted: boolean;
}) {
  const [state, setState] = useState<"idle" | "pending" | "failed" | Person>("idle");
  const run = () => {
    setState("pending");
    find()
      .then((result) => setState(result.people[0] ?? "failed"))
      .catch(() => setState("failed"));
  };
  if (!shortlisted && typeof state !== "object")
    return (
      <small className="text-xs text-muted-foreground">
        <Trans>Shortlist to find their email.</Trans>
      </small>
    );
  if (typeof state === "object")
    return (
      <span aria-live="polite" className="text-sm">
        <PersonOutcome person={state} />
      </span>
    );
  return (
    <span className="flex flex-col items-end gap-1">
      <Button size="sm" variant="outline" disabled={state === "pending"} onClick={run}>
        {state === "pending" ? <Trans>Looking up…</Trans> : <Trans>Find email</Trans>}
      </Button>
      <small aria-live="polite" className="text-xs text-muted-foreground">
        {state === "failed" ? (
          <span role="alert" className="text-destructive">
            <Trans>Could not look this up. Try again.</Trans>
          </span>
        ) : (
          <Trans>A lookup uses credits, also when it finds nothing.</Trans>
        )}
      </small>
    </span>
  );
}

/**
 * Find email for the ticked people who have no address yet. Only shortlisted people are looked
 * up; it says how many lookups it may use, and how many are left out, before it looks.
 */
export function BulkFindEmail({
  candidates,
  find,
}: {
  candidates: { candidateKey: string; shortlisted: boolean }[];
  find: EmailLookup;
}) {
  const { t } = useLingui();
  const [state, setState] = useState<
    "idle" | "confirm" | "pending" | "failed" | CandidateEmailLookupOutput
  >("idle");
  const keys = candidates
    .filter((candidate) => candidate.shortlisted)
    .slice(0, 50)
    .map((candidate) => candidate.candidateKey);
  const count = keys.length;
  const notShortlisted = candidates.filter((candidate) => !candidate.shortlisted).length;
  if (!candidates.length && typeof state !== "object") return null;
  if (state === "confirm")
    return (
      <span className="flex flex-wrap items-center gap-2 text-sm">
        <span>
          <Plural
            value={count}
            one="Look up an email for # person? It uses up to one lookup, also when nothing is found."
            other="Look up emails for # people? It uses up to # lookups, also when nothing is found."
          />
          {notShortlisted ? (
            <>
              {" "}
              <Plural
                value={notShortlisted}
                one="# selected person is not shortlisted and is left out."
                other="# selected people are not shortlisted and are left out."
              />
            </>
          ) : null}
        </span>
        <Button
          size="sm"
          onClick={() => {
            setState("pending");
            find(keys)
              .then(setState)
              .catch(() => setState("failed"));
          }}
        >
          <Trans>Look up</Trans>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setState("idle")}>
          <Trans>Cancel</Trans>
        </Button>
      </span>
    );
  if (typeof state === "object") {
    const found = state.people.filter((person) => person.outcome === "found").length;
    const looking = state.people.filter((person) => person.outcome === "still_looking").length;
    return (
      <span aria-live="polite" className="flex items-center gap-2 text-sm">
        <Trans>
          Emails found for {found} of {state.people.length}.
        </Trans>
        {looking ? <Trans>{looking} still looking; check back in a few minutes.</Trans> : null}
        <Button size="sm" variant="ghost" onClick={() => setState("idle")}>
          <Trans>OK</Trans>
        </Button>
      </span>
    );
  }
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        disabled={state === "pending" || !count}
        title={count ? undefined : t`Shortlist them to find their emails.`}
        onClick={() => setState("confirm")}
      >
        {state === "pending" ? <Trans>Looking up…</Trans> : <Trans>Find email</Trans>}
      </Button>
      {state === "failed" ? (
        <span role="alert" className="text-sm text-destructive">
          <Trans>Could not look these up. Try again.</Trans>
        </span>
      ) : null}
    </>
  );
}
