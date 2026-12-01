import { Trans } from "@lingui/react/macro";
import { type RecruitingRequestProgress, verifiedRequestCount } from "@rakazo/contracts";

/** Display the current request's provider-confirmed people and its separate publication receipt. */
export function SearchRequestProgress({ progress }: { progress: RecruitingRequestProgress }) {
  const awaiting = progress.verifiedAwaitingPresentation ?? 0;
  const verified = verifiedRequestCount(progress);
  return (
    <>
      {progress.target !== null ? (
        <Trans>
          {verified} / {progress.target} verified
        </Trans>
      ) : awaiting > 0 ? (
        <Trans>{verified} verified</Trans>
      ) : null}
      {awaiting > 0 ? (
        <>
          {" "}
          · <Trans>{progress.counted} shared</Trans>
        </>
      ) : null}
      {progress.searchDelivery ? (
        <>
          {progress.target !== null || awaiting > 0 ? " · " : ""}
          {progress.searchDelivery === "blocked" ? (
            <Trans>Delivery paused</Trans>
          ) : (
            <Trans>Preparing results</Trans>
          )}
        </>
      ) : null}
    </>
  );
}
