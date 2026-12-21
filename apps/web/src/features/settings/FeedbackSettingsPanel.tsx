import { Trans, useLingui } from "@lingui/react/macro";
import type {
  MessageFeedbackEntry,
  MessageFeedbackReport,
  MessageFlagKind,
} from "@rakazo/contracts";
import { Badge, Button } from "@rakazo/ui-web";
import { Flag, ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../../shared/rpc";
import { useFeedbackReasonLabel } from "../chat/ReplyFeedbackForm";

const count = (value: number) => new Intl.NumberFormat().format(value);

function Entry({ entry }: { entry: MessageFeedbackEntry }) {
  const { t } = useLingui();
  const label = useFeedbackReasonLabel();
  const Icon = entry.rating === "up" ? ThumbsUp : entry.rating === "flag" ? Flag : ThumbsDown;
  const flagLabel = (kind: MessageFlagKind) =>
    kind === "frustrated" ? t`Frustrated` : t`Complaint`;
  return (
    <li className="space-y-1.5 border-t border-border py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Icon
          className="size-3.5 text-foreground"
          strokeWidth={1.75}
          aria-label={
            entry.rating === "up"
              ? t`Good reply`
              : entry.rating === "flag"
                ? t`Flagged message`
                : t`Bad reply`
          }
        />
        <span>{new Date(entry.createdAt).toLocaleString()}</span>
        {entry.accountEmail ? <span>{entry.accountEmail}</span> : null}
        {entry.conversation ? <span>{entry.conversation}</span> : null}
      </div>
      {entry.reasons.length || entry.flags.length ? (
        <div className="flex flex-wrap gap-1">
          {entry.reasons.map((reason) => (
            <Badge key={reason} variant="secondary">
              {label(reason)}
            </Badge>
          ))}
          {entry.flags.map((kind) => (
            <Badge key={kind} variant="secondary">
              {flagLabel(kind)}
            </Badge>
          ))}
        </div>
      ) : null}
      {entry.note ? <p className="whitespace-pre-wrap text-foreground">{entry.note}</p> : null}
      {entry.reply ? (
        <blockquote className="border-s-2 border-border ps-2 text-muted-foreground">
          {entry.reply}
        </blockquote>
      ) : null}
    </li>
  );
}

export function FeedbackSettingsPanel() {
  const label = useFeedbackReasonLabel();
  const [report, setReport] = useState<MessageFeedbackReport | null>(null);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setError(false);
    rpc.usage.feedback({}).then(
      (value) => {
        if (active) setReport(value);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  async function loadMore(pageToken: string) {
    setLoadingMore(true);
    try {
      const next = await rpc.usage.feedback({ pageToken });
      setReport((current) =>
        current
          ? {
              ...current,
              entries: [...current.entries, ...next.entries],
              nextPageToken: next.nextPageToken,
            }
          : next,
      );
    } catch {
      setError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  if (error)
    return (
      <div className="flex items-center justify-between gap-4" role="alert">
        <p className="text-sm text-destructive">
          <Trans>Could not load feedback</Trans>
        </p>
        <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  if (!report)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        <Trans>Loading feedback…</Trans>
      </p>
    );

  return (
    <div data-testid="feedback-settings" className="space-y-6">
      <p className="text-xs text-muted-foreground">
        <Trans>All accounts, last {report.windowDays} days</Trans>
      </p>
      <dl className="grid grid-cols-2 gap-x-5 gap-y-3 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">
            <Trans>Good replies</Trans>
          </dt>
          <dd className="mt-1 tabular-nums text-foreground">{count(report.up)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <Trans>Bad replies</Trans>
          </dt>
          <dd className="mt-1 tabular-nums text-foreground">{count(report.down)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <Trans>Flagged messages</Trans>
          </dt>
          <dd className="mt-1 tabular-nums text-foreground">{count(report.flagged)}</dd>
        </div>
        {report.reasons.map((row) => (
          <div key={row.reason}>
            <dt className="text-muted-foreground">{label(row.reason)}</dt>
            <dd className="mt-1 tabular-nums text-foreground">{count(row.count)}</dd>
          </div>
        ))}
      </dl>
      {report.entries.length ? (
        <ul>
          {report.entries.map((entry) => (
            <Entry key={entry.id} entry={entry} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          <Trans>No feedback yet</Trans>
        </p>
      )}
      {report.nextPageToken ? (
        <Button
          variant="outline"
          size="sm"
          disabled={loadingMore}
          onClick={() => loadMore(report.nextPageToken!)}
        >
          <Trans>Show more</Trans>
        </Button>
      ) : null}
    </div>
  );
}
