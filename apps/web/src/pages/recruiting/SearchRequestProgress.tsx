import { Trans } from "@lingui/react/macro";
import type { RecruitingRequestProgress } from "@rakazo/contracts";

/** Show the saved role shortlist alongside current search activity. */
export function SearchRequestProgress({
  progress,
  showBudget = false,
}: {
  progress: RecruitingRequestProgress;
  showBudget?: boolean;
}) {
  const hasCount = progress.shortlistedCount !== undefined;
  return (
    <>
      {hasCount ? (
        <span data-count="shortlisted" data-count-value={progress.shortlistedCount} data-count-scope="role">
          <Trans>{progress.shortlistedCount} shortlisted candidates</Trans>
        </span>
      ) : null}
      {progress.searchReadIssue ? (
        <>
          {hasCount ? " · " : ""}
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
          {hasCount || progress.searchReadIssue ? " · " : ""}
          {progress.sourceProgress.sources ? (
            <Trans>Source updates received: {progress.sourceProgress.sources}</Trans>
          ) : (
            <Trans>Search in progress</Trans>
          )}
        </>
      ) : null}
      {progress.searchDelivery ? (
        <>
          {hasCount || progress.searchReadIssue || progress.sourceProgress ? " · " : ""}
          {progress.searchDelivery === "blocked" ? (
            <Trans>Chat update paused</Trans>
          ) : (
            <Trans>Preparing chat update</Trans>
          )}
        </>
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
