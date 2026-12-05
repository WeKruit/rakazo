import { Trans } from "@lingui/react/macro";
import type { RecruitingSequenceOutput } from "@rakazo/contracts";

type Emails = NonNullable<RecruitingSequenceOutput["campaign"]>["recipientEmails"];

export function SavedRecipientEmails({ emails }: { emails: Emails }) {
  if (!emails?.length) return null;
  return (
    <section className="space-y-2 rounded-xl border border-border p-4">
      <h3 className="text-sm font-semibold">
        <Trans>Saved emails</Trans>
      </h3>
      {emails.map(({ email, subject, body }) => (
        <details key={email} className="rounded-lg border border-border text-sm">
          <summary className="cursor-pointer break-words px-3 py-2">{email}</summary>
          <article className="space-y-2 border-t border-border px-3 py-3">
            <h4 className="break-words font-medium">{subject}</h4>
            <p className="whitespace-pre-wrap break-words">{body}</p>
          </article>
        </details>
      ))}
    </section>
  );
}
