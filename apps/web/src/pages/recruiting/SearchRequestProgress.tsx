import { Trans, useLingui } from "@lingui/react/macro";
import { type RecruitingRequestProgress, verifiedRequestCount } from "@rakazo/contracts";

/** Show the find-N request's one count (P5) alongside current search activity; the saved role
 * shortlist only while there is no request (gap board S15: "0 shortlisted candidates" stood beside
 * 54 people counted toward the request). */
export function SearchRequestProgress({
  progress,
  showBudget = false,
}: {
  progress: RecruitingRequestProgress;
  showBudget?: boolean;
}) {
  const { t } = useLingui();
  const target = progress.requestId ? progress.target : null;
  const found = verifiedRequestCount(progress);
  const hasCount = target !== null || progress.shortlistedCount !== undefined;
  return (
    <>
      {target !== null ? (
        <span
          data-count="request"
          data-count-value={found}
          data-count-scope="role"
          title={t`Counted toward the target: meets the must-haves, or graded Strong or Promising with no must-have contradicted. The list below also shows everyone else the search found.`}
        >
          <Trans>
            {found} counted · target {target}
          </Trans>
        </span>
      ) : hasCount ? (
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
          {/* Each search event moves this line (round BZ 12-12: a run that sent working steps but
              no profiles left it unchanged for 80 s until 46 people landed at once). */}
          {progress.sourceProgress.steps ? (
            <Trans>
              Searching, step {progress.sourceProgress.steps}, {progress.sourceProgress.sources}{" "}
              profiles read
            </Trans>
          ) : progress.sourceProgress.sources ? (
            <Trans>Searching, {progress.sourceProgress.sources} profiles read</Trans>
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
