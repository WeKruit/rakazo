import { Trans } from "@lingui/react/macro";
import type { EmailNotice as Notice } from "@rakazo/contracts";

/** Why a found address may be wrong to send to; shown beside it, the recruiter decides. */
export function EmailNotice({ notice, className = "" }: { notice?: Notice; className?: string }) {
  if (!notice) return null;
  return (
    <small className={`text-warning ${className}`}>
      {notice === "someone_else" ? (
        <Trans>May be someone else's</Trans>
      ) : notice === "unclear_name" ? (
        <Trans>Name doesn't match</Trans>
      ) : notice === "company" ? (
        <Trans>Employer's address</Trans>
      ) : (
        <Trans>Delivery not confirmed</Trans>
      )}
    </small>
  );
}
