import { t } from "@lingui/core/macro";
import type { EmailNotice as Notice } from "@rakazo/contracts";
import { emailFieldsToMarkers } from "@rakazo/core";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { EmailNotice } from "./EmailNotice";

export type PreviewEmail = {
  /** Left out for a role's saved emails, which have no recipients of their own. */
  to?: string[];
  subject?: string;
  body?: string;
  notice?: Notice;
  from?: string;
  step?: number;
  daysAfter?: number;
};

const same = (a: string[] = [], b: string[] = []) => a.join("\n") === b.join("\n");

/**
 * Emails waiting for the recruiter's confirmation, or a role's emails as just saved, laid out the way a mail client previews a
 * message: who it is from and to once at the top, then each email as its subject with the text
 * folded under it. The first email is open; the others open on a tap.
 */
export function EmailPreview({ emails }: { emails: PreviewEmail[] }) {
  const [open, setOpen] = useState<Set<number>>(() => new Set([0]));
  const first = emails[0];
  const hasFields = emails.some(({ subject = "", body = "" }) =>
    emailFieldsToMarkers(subject) !== subject || emailFieldsToMarkers(body) !== body,
  );
  // One envelope for the whole card when every email goes from and to the same addresses.
  const shared = Boolean(
    first && emails.every((email) => email.from === first.from && same(email.to, first.to)),
  );
  const toggle = (index: number) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  return (
    <div
      className="mt-3 overflow-hidden rounded-xl border border-border bg-card"
      data-testid="email-preview"
    >
      {shared && first ? <Envelope email={first} /> : null}
      {hasFields ? (
        <p className="px-4 pt-3 text-sm text-muted-foreground">
          {t`Names in brackets are filled in for each person.`}
        </p>
      ) : null}
      <ol>
        {emails.map((email, index) => {
          const expanded = open.has(index);
          const place = stepLabel(email);
          return (
            <li key={index} className="border-t border-border first:border-t-0">
              {!shared ? <Envelope email={email} /> : null}
              <button
                type="button"
                className="flex w-full min-w-0 items-start gap-2 px-4 py-3 text-start hover:bg-muted/60"
                aria-expanded={expanded}
                onClick={() => toggle(index)}
              >
                <span className="min-w-0 flex-1">
                  {place ? (
                    <span className="block text-xs text-muted-foreground">{place}</span>
                  ) : null}
                  <span className="block font-medium text-foreground [overflow-wrap:anywhere]">
                    {(email.subject && emailFieldsToMarkers(email.subject)) ||
                      (email.step && email.step > 1
                        ? t`Reply in the first email's thread`
                        : t`(no subject)`)}
                  </span>
                  {!expanded && email.body ? (
                    <span className="mt-0.5 block truncate text-sm text-muted-foreground">
                      {emailFieldsToMarkers(email.body)}
                    </span>
                  ) : null}
                </span>
                <ChevronDown
                  className={`mt-1 size-4 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </button>
              {expanded && email.body ? (
                <p className="whitespace-pre-wrap px-4 pb-4 text-[15px] leading-relaxed text-foreground [overflow-wrap:anywhere]">
                  {emailFieldsToMarkers(email.body)}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Envelope({ email }: { email: PreviewEmail }) {
  if (!email.from && !email.to) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-b border-border bg-muted/40 px-4 py-2.5 text-sm">
      {email.from ? (
        <>
          <dt className="text-muted-foreground">
            {t({ message: "From", context: "email sender" })}
          </dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{email.from}</dd>
        </>
      ) : null}
      {email.to ? (
        <>
          <dt className="text-muted-foreground">
            {t({ message: "To", context: "email recipients" })}
          </dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">
            {email.to.length ? email.to.join(", ") : t`Everyone in this role it hasn't reached yet`}
            <EmailNotice notice={email.notice} className="ms-2" />
          </dd>
        </>
      ) : null}
    </dl>
  );
}

function stepLabel(email: PreviewEmail): string | undefined {
  if (!email.step) return undefined;
  if (email.step === 1) return t`First email`;
  const number = email.step - 1;
  const days = email.daysAfter;
  if (days === undefined) return t`Follow-up ${number}`;
  return days === 1
    ? t`Follow-up ${number} · 1 day later`
    : t`Follow-up ${number} · ${days} days later`;
}
