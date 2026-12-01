import { i18n } from "@lingui/core";
import { Trans } from "@lingui/react/macro";
import { type RecruitingRequestProgress, verifiedRequestCount } from "@rakazo/contracts";

/** Display the current request's provider-confirmed people and its separate publication receipt. */
export function SearchRequestProgress({
  progress,
  showBudget = false,
}: {
  progress: RecruitingRequestProgress;
  showBudget?: boolean;
}) {
  const awaiting = progress.verifiedAwaitingPresentation ?? 0;
  const verified = verifiedRequestCount(progress);
  const budget = showBudget ? progress.searchBudget : undefined;
  const money =
    budget &&
    new Intl.NumberFormat(i18n.locale || "en", {
      style: "currency",
      currency: "USD",
      currencyDisplay: "code",
      maximumFractionDigits: 6,
    });
  return (
    <>
      {progress.target !== null ? (
        <Trans>
          {verified} / {progress.target} verified
        </Trans>
      ) : awaiting > 0 ? (
        <Trans>{verified} verified</Trans>
      ) : null}
      {progress.searchReadIssue ? (
        <>
          {" · "}
          {progress.searchReadIssue.reason === "access" ? (
            <Trans>Search status unavailable. Service access needs attention.</Trans>
          ) : progress.searchReadIssue.reason === "unknown_run" ||
            progress.searchReadIssue.reason === "unrecognized" ? (
            <Trans>Search status unconfirmed. Checking the original search.</Trans>
          ) : (
            <Trans>Search update delayed. Retrying automatically.</Trans>
          )}
        </>
      ) : null}
      {progress.sourceProgress &&
      (progress.sourceProgress.sources > 0 || !progress.searchReadIssue) ? (
        <>
          {" · "}
          {progress.sourceProgress.sources ? (
            <Trans>Source updates received: {progress.sourceProgress.sources}</Trans>
          ) : (
            <Trans>Search in progress</Trans>
          )}
        </>
      ) : null}
      {progress.searchDelivery ? (
        <>
          {progress.target !== null || awaiting > 0 ? " · " : ""}
          {progress.searchDelivery === "blocked" ? (
            <Trans>Chat update paused</Trans>
          ) : (
            <Trans>Preparing chat update</Trans>
          )}
        </>
      ) : null}
      {budget && money && (budget.firstStartedAt || budget.approvedTotalUsd !== null) ? (
        <span className="block text-sm text-muted-foreground">
          <Trans>
            Spent {money.format(budget.settledUsd)} · Reserved {money.format(budget.reservedUsd)}
          </Trans>
          {budget.approvedTotalUsd !== null ? (
            <>
              {" "}
              · <Trans>Approved for this request {money.format(budget.approvedTotalUsd)}</Trans>
            </>
          ) : null}
        </span>
      ) : null}
      {showBudget && progress.limit === "request_budget" ? (
        <span className="block text-sm">
          <Trans>
            Continuing this search would use more credits. You can raise the budget in chat.
          </Trans>
        </span>
      ) : null}
    </>
  );
}
