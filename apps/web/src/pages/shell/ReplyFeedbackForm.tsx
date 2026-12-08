import { Trans, useLingui } from "@lingui/react/macro";
import type { FeedbackReason, MessageFeedbackDetail } from "@rakazo/contracts";
import { FEEDBACK_REASONS } from "@rakazo/contracts";
import { Button, Textarea, Toggle } from "@rakazo/ui-web";
import { useState } from "react";

export function useFeedbackReasonLabel() {
  const { t } = useLingui();
  return (reason: FeedbackReason) =>
    ({
      wrong_facts: t`Wrong facts`,
      ignored_request: t`Didn't do what I asked`,
      weak_candidates: t`Candidates don't fit`,
      stopped_early: t`Stopped before finishing`,
      unclear: t`Too long or unclear`,
      other: t`Other`,
    })[reason];
}

/** Asked after a 👎, as in ChatGPT and Claude: the rating is already saved; this adds why. */
export function ReplyFeedbackForm({
  onSubmit,
  onSkip,
}: {
  onSubmit: (feedback: MessageFeedbackDetail) => void;
  onSkip: () => void;
}) {
  const { t } = useLingui();
  const label = useFeedbackReasonLabel();
  const [reasons, setReasons] = useState<FeedbackReason[]>([]);
  const [note, setNote] = useState("");
  const empty = reasons.length === 0 && !note.trim();
  return (
    <form
      data-testid="reply-feedback-form"
      className="flex w-[min(320px,calc(100vw-2rem))] flex-col gap-3 p-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (empty) return;
        onSubmit({ reasons, ...(note.trim() ? { note: note.trim() } : {}) });
      }}
    >
      <p className="text-sm font-medium">
        <Trans>What went wrong?</Trans>
      </p>
      <div className="flex flex-wrap gap-1.5">
        {FEEDBACK_REASONS.map((reason) => (
          <Toggle
            key={reason}
            variant="outline"
            size="sm"
            pressed={reasons.includes(reason)}
            onPressedChange={(pressed) =>
              setReasons((current) =>
                pressed ? [...current, reason] : current.filter((item) => item !== reason),
              )
            }
          >
            {label(reason)}
          </Toggle>
        ))}
      </div>
      <Textarea
        aria-label={t`Tell us more`}
        placeholder={t`Tell us more (optional)`}
        maxLength={2000}
        rows={3}
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onSkip}>
          <Trans>Skip</Trans>
        </Button>
        <Button type="submit" size="sm" disabled={empty}>
          <Trans>Send</Trans>
        </Button>
      </div>
    </form>
  );
}
