import type { RecruitingCandidateSelection } from "@rakazo/contracts";
import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCalibrationRound } from "@rakazo/contracts";
import { Badge, Button } from "@rakazo/ui-web";
import { type ReactNode, useEffect, useState } from "react";
import { rpc } from "../../shared/rpc";
import { FirstTenReview, reviewFeedbackText } from "./FirstTenReview";
import { roleCandidateProfilePath } from "./roleCandidates";
import { SearchRequestProgress } from "./SearchRequestProgress";
import type { RecruitingTabProps } from "./shared";
import { calibrationRoundRead, useKeyedRead } from "./shared";

/** The initial sample offers optional feedback. Later rounds are plain lists. */
export function CalibrationRoundView({
  round,
  roleId,
  groupId,
  published,
  onSendFeedback,
  onApprove,
  compact = false,
  searchDone = false,
  progress = round.progress,
  roleCalibrated = false,
}: {
  round: RecruitingCalibrationRound;
  /** The role's review is done (accepted or skipped on any round), as its latest round says now. */
  roleCalibrated?: boolean;
  /** Above the role's table: only the review prompt, since the table already lists the people. */
  compact?: boolean;
  /** The first search has finished: the review opens by itself once (maintainer, 2026-12-14). */
  searchDone?: boolean;
  progress?: RecruitingCalibrationRound["progress"];
  /** The role whose saved people the review reads; without it the review cannot open. */
  roleId?: string;
  groupId?: string;
  published?: boolean;
  onSendFeedback: (text: string, selection?: RecruitingCandidateSelection) => Promise<boolean>;
  /** Accepts the round on the server before the review's message goes to the role. */
  onApprove?: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [reviewing, setReviewing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    setSent(false);
    setFailed(false);
  }, [round.round]);
  // A later round of a role whose calibration was accepted is not another sample to review.
  const calibrated =
    roleCalibrated || round.approvedAt !== null || round.expansionAuthorized === true;
  const awaitingReview = !calibrated && !round.rejected && !sent;
  const opened = `firstTenReview:${roleId}:${round.round}`;
  useEffect(() => {
    if (!compact || !searchDone || !awaitingReview || !roleId) return;
    if (sessionStorage.getItem(opened)) return;
    sessionStorage.setItem(opened, "1");
    setReviewing(true);
  }, [compact, searchDone, awaitingReview, roleId, opened]);

  async function submit(text: string, selection?: RecruitingCandidateSelection) {
    setFailed(false);
    try {
      await onApprove?.();
      const ok = selection ? await onSendFeedback(text, selection) : await onSendFeedback(text);
      if (ok) setSent(true);
      else setFailed(true);
      return ok;
    } catch {
      setFailed(true);
      return false;
    }
  }

  const people = round.candidates.map((candidate) => {
    const key = candidate.candidateKey;
    const name = candidate.name ?? t`Unnamed candidate`;
    const detail = [candidate.title, candidate.company].filter(Boolean).join(" · ");
    const profile = groupId ? (
      <a className="font-medium underline underline-offset-2" href={roleCandidateProfilePath(groupId, key)}>
        {name}
      </a>
    ) : candidate.linkedinUrl ? (
      <a
        href={candidate.linkedinUrl}
        target="_blank"
        rel="noreferrer"
        className="font-medium underline-offset-2 hover:underline"
      >
        {name}
      </a>
    ) : (
      <span className="font-medium">{name}</span>
    );
    const details = (
      <>
        {candidate.qualification && candidate.qualification.state !== "verified" ? (
          <p className="text-muted-foreground">
            {candidate.qualification.state === "pending" ? (
              <Trans>More evidence needed</Trans>
            ) : (
              <Trans>Does not qualify</Trans>
            )}
          </p>
        ) : null}
        {detail ? <p className="truncate text-muted-foreground">{detail}</p> : null}
      </>
    );
    const marks = (
      <>
        {candidate.recruiterVerdict ? (
          <Badge variant="outline" className="ml-auto shrink-0">
            {candidate.recruiterVerdict === "good_example" ? <Trans>Good fit</Trans> : <Trans>Not a fit</Trans>}
          </Badge>
        ) : null}
        {candidate.decision ? (
          <Badge variant="outline" className="ml-auto shrink-0">
            {candidate.decision === "pass" ? <Trans>Passed</Trans> : <Trans>On hold</Trans>}
          </Badge>
        ) : null}
      </>
    );
    return round.requestTable ? (
      <tr key={key} className="border-t align-top">
        <td className="break-words px-1 py-2">
          {profile}
          {details}
        </td>
        <td className="w-24 px-1 py-2">{marks}</td>
      </tr>
    ) : (
      <li key={key} className="flex items-start justify-between gap-2 py-2">
        <div className="min-w-0">
          {profile}
          {details}
        </div>
        {marks}
      </li>
    );
  });

  const skipReview = () => submit(t`Skip the review of these people.`);
  const review =
    roleId && reviewing ? (
      <FirstTenReview
        round={round}
        roleId={roleId}
        groupId={groupId}
        open={reviewing}
        onOpenChange={setReviewing}
        onSkipAll={skipReview}
        onSend={(draft, people) => {
          const candidateKeys = people.flatMap(({ candidateKey }) => {
            const mark = draft[candidateKey]?.mark;
            return mark && mark !== "skip" ? [candidateKey] : [];
          });
          return submit(
            reviewFeedbackText(people, draft, {
              heading: t`My review of these people:`,
              unnamed: t`Unnamed candidate`,
            }),
            candidateKeys.length ? { roleId, candidateKeys } : undefined,
          );
        }}
      />
    ) : null;
  const prompt = awaitingReview ? (
    <div className="flex flex-wrap items-center gap-3 rounded-lg bg-primary p-4 text-primary-foreground">
      <p className="min-w-0 flex-1 font-medium">
        {progress?.stopped ? (
          <Trans>Search paused. Review is optional.</Trans>
        ) : progress?.remaining === 0 ? (
          <Trans>Target met. See all matches in Results. Review is optional.</Trans>
        ) : (
          <Trans>Review is optional. Your feedback helps refine the search.</Trans>
        )}
      </p>
      <Button variant="secondary" disabled={!roleId} onClick={() => setReviewing(true)}>
        <Trans>Start review</Trans>
      </Button>
      <Button
        variant="ghost"
        className="text-primary-foreground"
        onClick={skipReview}
      >
        <Trans>Skip all</Trans>
      </Button>
    </div>
  ) : null;
  const outcome = failed ? (
    <p role="alert">
      <Trans>Could not confirm feedback. Try again.</Trans>
    </p>
  ) : sent ? (
    <p role="status" className="text-muted-foreground">
      <Trans>Feedback sent</Trans>
    </p>
  ) : null;
  if (compact)
    return prompt || outcome || review ? (
      <section aria-label={t`People to review`} className="space-y-3 text-sm">
        {prompt}
        {outcome}
        {review}
      </section>
    ) : null;

  return (
    <section aria-label={t`People to review`} className="space-y-3 text-sm">
      <h2 className="text-base font-medium">
        {awaitingReview ? (
          <Trans>Candidates ({round.candidates.length})</Trans>
        ) : (
          <Trans>Candidates</Trans>
        )}
      </h2>
      {round.shortlistedCount !== undefined ? (
        <p className="text-muted-foreground">
          <Trans>{round.shortlistedCount} shortlisted candidates</Trans>
        </p>
      ) : null}
      {round.rejected ? (
        <p role="status" className="text-muted-foreground">
          <Trans>A replacement calibration sample was requested.</Trans>
        </p>
      ) : null}
      {prompt}
      {round.requestTable ? (
        <table className="w-full table-fixed text-left text-sm">
          <thead>
            <tr>
              <th scope="col" className="px-1 py-2">
                <Trans>Name</Trans>
              </th>
              <th scope="col" className="w-24 px-1 py-2">
                <Trans>Feedback</Trans>
              </th>
            </tr>
          </thead>
          <tbody>{people}</tbody>
        </table>
      ) : (
        <ol className="divide-y divide-border">{people}</ol>
      )}
      {outcome}
      {review}
    </section>
  );
}

type Scope = Pick<RecruitingTabProps, "readCache" | "readCacheScope"> & {
  conversation: { groupId: string } | { botId: string };
  refreshSignal?: number;
  /** Sends the recruiter's text to the role conversation, like typing it in chat. */
  onSend: (text: string, selection?: RecruitingCandidateSelection) => Promise<boolean>;
  /** Once accepted, the round's people are in the candidate list below; no second list. */
  hideWhenAccepted?: boolean;
  roundId?: string;
  original?: ReactNode;
  roleCalibrated?: boolean;
};

/** The role's latest calibration round from `recruiting.calibrationRound`; nothing before one exists. */
export function CalibrationRoundCard({
  conversation,
  refreshSignal,
  onSend,
  hideWhenAccepted = false,
  roundId,
  original,
  roleCalibrated,
  ...cache
}: Scope) {
  const target =
    "groupId" in conversation ? { groupId: conversation.groupId } : { botId: conversation.botId };
  const [approvals, setApprovals] = useState(0);
  const { key, slot } = calibrationRoundRead(cache, target, roundId);
  const read = useKeyedRead(
    key,
    () => rpc.recruiting.calibrationRound({ ...target, roundId }),
    slot,
    [refreshSignal, approvals],
  );
  const round = read.data?.round;
  if (!round || (hideWhenAccepted && (round.approvedAt !== null || round.expansionAuthorized))) {
    if (roundId) return original;
    const progress = read.data?.progress;
    return progress && (progress.target !== null || progress.searchDelivery) ? (
      <p className="text-sm">
        <SearchRequestProgress progress={progress} showBudget />
      </p>
    ) : null;
  }
  return (
    <>
      <CalibrationRoundView
        groupId={"groupId" in conversation ? conversation.groupId : undefined}
        roleId={read.data?.roleId ?? undefined}
        published={Boolean(roundId)}
        round={round}
        roleCalibrated={roleCalibrated}
        compact={hideWhenAccepted}
        searchDone={(read.data?.progress ?? round.progress)?.activeSearchRunId === null}
        progress={read.data?.progress}
        onSendFeedback={onSend}
        onApprove={async () => {
          await rpc.recruiting.approveCalibrationRound({ ...target, round: round.round });
          setApprovals((value) => value + 1);
        }}
      />
      {roundId && (
        <Button
          size="sm"
          variant="outline"
          onClick={async () => {
            // Built from the saved records at download time; nothing is stored when a list posts.
            const file = await rpc.recruiting.roundCsv({ ...target, roundId });
            const url = URL.createObjectURL(
              new Blob([file.csv], { type: "text/csv;charset=utf-8" }),
            );
            const link = document.createElement("a");
            link.href = url;
            link.download = file.name;
            link.click();
            URL.revokeObjectURL(url);
          }}
        >
          <Trans>Download CSV</Trans>
        </Button>
      )}
      {original && (
        <details>
          <summary>
            <Trans>Evidence</Trans>
          </summary>
          {original}
        </details>
      )}
    </>
  );
}
