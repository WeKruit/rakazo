import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCalibrationRound } from "@rakazo/contracts";
import { Badge, Button, Input, Textarea, Toggle } from "@rakazo/ui-web";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { rpc } from "../../lib/rpc";
import { roleCandidateProfilePath } from "./roleCandidates";
import { SearchRequestProgress } from "./SearchRequestProgress";
import type { RecruitingTabProps } from "./shared";
import { tabCacheSlot, useKeyedRead } from "./shared";

type Vote = "up" | "down";
type Draft = {
  votes: Record<string, Vote>;
  notes: Record<string, string>;
  direction: string;
};
const emptyDraft: Draft = { votes: {}, notes: {}, direction: "" };

/**
 * One calibration round: the ten people it showed. Feedback on any of them, or only on the
 * direction, goes out as a single message; accepting the round moves the role on to finding more
 * people. The search does the matching, so nothing here scores or ranks anyone.
 */
export function CalibrationRoundView({
  round,
  groupId,
  published,
  onSendFeedback,
  onApprove,
}: {
  round: RecruitingCalibrationRound;
  groupId?: string;
  published?: boolean;
  onSendFeedback: (text: string) => Promise<boolean>;
  /** Left out where the surrounding card already offers the next step. */
  onApprove?: (approvalText: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [pending, setPending] = useState<"feedback" | "approve" | null>(null);
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState(false);
  // A new round starts a fresh draft.
  useEffect(() => {
    setDraft(emptyDraft);
    setSent(false);
    setFailed(false);
  }, [round.round]);
  const approved = round.approvedAt !== null;
  // A later round of a role whose calibration was accepted is not another sample to approve.
  const calibrated = approved || round.expansionAuthorized === true;
  const lines = round.candidates.flatMap((candidate) => {
    const vote = draft.votes[candidate.candidateKey];
    const note = draft.notes[candidate.candidateKey]?.trim();
    if (!vote && !note) return [];
    const name = candidate.name ?? candidate.linkedinUrl ?? t`Unnamed candidate`;
    const mark = vote === "up" ? "👍" : vote === "down" ? "👎" : "•";
    const identity = published ? ` (${candidate.linkedinUrl ?? candidate.candidateKey})` : "";
    return [`${mark} ${name}${identity}${note ? `: ${note}` : ""}`];
  });
  const direction = draft.direction.trim();
  const canReview = published || !approved;
  const canSend = canReview && pending === null && (lines.length > 0 || direction.length > 0);

  async function run(kind: "feedback" | "approve", action: () => Promise<boolean>) {
    setPending(kind);
    setFailed(false);
    try {
      const ok = await action();
      if (!ok) setFailed(true);
      else if (kind === "feedback") {
        setDraft(emptyDraft);
        setSent(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setPending(null);
    }
  }

  const people = round.candidates.map((candidate) => {
    const key = candidate.candidateKey;
    const vote = draft.votes[key];
    const name = candidate.name ?? t`Unnamed candidate`;
    const detail = [candidate.title, candidate.company].filter(Boolean).join(" · ");
    const setVote = (next: Vote, pressed: boolean) =>
      setDraft((current) => {
        const votes = { ...current.votes };
        if (pressed) votes[key] = next;
        else delete votes[key];
        return { ...current, votes };
      });
    const profile = (
      <>
        {" "}
        {groupId ? (
          <a
            className="font-medium underline underline-offset-2"
            href={roleCandidateProfilePath(groupId, key)}
          >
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
        )}
      </>
    );
    const details = (
      <>
        {" "}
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
    const feedback = (
      <>
        {" "}
        {candidate.decision ? (
          <Badge variant="outline" className="ml-auto shrink-0">
            {candidate.decision === "pass" ? <Trans>Passed</Trans> : <Trans>On hold</Trans>}
          </Badge>
        ) : null}
        {!canReview ? null : (
          <div className="flex shrink-0 gap-1">
            <Toggle
              size="sm"
              aria-label={t`Good example: ${name}`}
              pressed={vote === "up" || (!vote && candidate.recruiterVerdict === "good_example")}
              onPressedChange={(pressed) => setVote("up", pressed)}
            >
              <ThumbsUp aria-hidden />
            </Toggle>
            <Toggle
              size="sm"
              aria-label={t`Not a fit: ${name}`}
              pressed={vote === "down" || (!vote && candidate.recruiterVerdict === "not_fit")}
              onPressedChange={(pressed) => setVote("down", pressed)}
            >
              <ThumbsDown aria-hidden />
            </Toggle>
          </div>
        )}
      </>
    );
    const reason = (
      <>
        {" "}
        {vote ? (
          <Input
            className="text-base md:text-sm"
            aria-label={t`Reason: ${name}`}
            placeholder={t`Reason`}
            value={draft.notes[key] ?? ""}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                notes: { ...current.notes, [key]: event.target.value },
              }))
            }
          />
        ) : null}
      </>
    );
    return round.requestTable ? (
      <tr key={key} className="border-t align-top">
        <td className="break-words px-1 py-2">
          {profile}
          {details}
        </td>
        <td className="w-24 px-1 py-2">
          {feedback}
          {reason}
        </td>
      </tr>
    ) : (
      <li key={key} className="space-y-2 py-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            {profile}
            {details}
          </div>
          {feedback}
        </div>
        {reason}
      </li>
    );
  });

  return (
    <section aria-label={t`People to review`} className="space-y-3 text-sm">
      <h2 className="text-base font-medium">
        {/* The round is a sample to react to; the role's full list can be longer. */}
        {published || calibrated ? (
          <Trans>Candidates</Trans>
        ) : (
          <Trans>Review these {round.candidates.length} people first</Trans>
        )}
      </h2>
      {round.shortlistedCount !== undefined ? (
        <p className="text-muted-foreground">
          <Trans>{round.shortlistedCount} shortlisted candidates</Trans>
        </p>
      ) : null}
      {calibrated ? (
        <p role="status" className="text-muted-foreground">
          <Trans>Calibration accepted.</Trans>
        </p>
      ) : round.rejected ? (
        <p role="status" className="text-muted-foreground">
          <Trans>A replacement calibration sample was requested.</Trans>
        </p>
      ) : null}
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
      {!canReview ? null : (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSend) return;
            const text = [
              t`Feedback on these people:`,
              ...lines,
              ...(direction ? [t`Overall: ${direction}`] : []),
            ].join("\n");
            void run("feedback", () => onSendFeedback(text));
          }}
        >
          <Textarea
            className="text-base md:text-sm"
            aria-label={t`Overall direction`}
            placeholder={t`Overall direction`}
            value={draft.direction}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                direction: event.target.value,
              }))
            }
          />
          <div className="flex flex-wrap justify-end gap-2">
            {onApprove && !round.expansionAuthorized && !round.rejected ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending !== null}
                onClick={() =>
                  void run("approve", () => onApprove(t`These people look good. Find more.`))
                }
              >
                {pending === "approve" ? (
                  <Trans>Sending…</Trans>
                ) : (
                  <Trans>Looks good, find more</Trans>
                )}
              </Button>
            ) : null}
            <Button type="submit" disabled={!canSend}>
              {pending === "feedback" ? <Trans>Sending…</Trans> : <Trans>Send feedback</Trans>}
            </Button>
          </div>
          {failed ? (
            <p role="alert">
              <Trans>Could not confirm feedback. Try again.</Trans>
            </p>
          ) : sent ? (
            <p role="status" className="text-muted-foreground">
              <Trans>Feedback sent</Trans>
            </p>
          ) : null}
        </form>
      )}
    </section>
  );
}

type Scope = Pick<RecruitingTabProps, "readCache" | "readCacheScope"> & {
  conversation: { groupId: string } | { botId: string };
  refreshSignal?: number;
  /** Sends the recruiter's text to the role conversation, like typing it in chat. */
  onSend: (text: string) => Promise<boolean>;
  /** Once accepted, the round's people are in the candidate list below; no second list. */
  hideWhenAccepted?: boolean;
  roundId?: string;
  original?: ReactNode;
};

/** The role's latest calibration round from `recruiting.calibrationRound`; nothing before one exists. */
export function CalibrationRoundCard({
  conversation,
  refreshSignal,
  onSend,
  hideWhenAccepted = false,
  roundId,
  original,
  ...cache
}: Scope) {
  const target =
    "groupId" in conversation ? { groupId: conversation.groupId } : { botId: conversation.botId };
  const [approvals, setApprovals] = useState(0);
  const read = useKeyedRead(
    JSON.stringify(["calibrationRound", target, roundId]),
    () => rpc.recruiting.calibrationRound({ ...target, roundId }),
    tabCacheSlot(cache, ["calibrationRound", target, roundId]),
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
        published={Boolean(roundId)}
        round={round}
        onSendFeedback={onSend}
        onApprove={
          roundId
            ? undefined
            : async (text) => {
                await rpc.recruiting.approveCalibrationRound({
                  ...target,
                  round: round.round,
                });
                setApprovals((value) => value + 1);
                return onSend(text);
              }
        }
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
