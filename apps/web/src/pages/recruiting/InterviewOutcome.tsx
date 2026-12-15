import { Trans, useLingui } from "@lingui/react/macro";
import type {
  RecordRecruitingInterviewOutcomeInput,
  RecruitingInterviewOutcome,
  RecruitingInterviewOutcomeRecord,
} from "@rakazo/contracts";
import { Button, Input, NativeSelect, NativeSelectOption, Textarea } from "@rakazo/ui-web";
import { useState } from "react";
import { rpc } from "../../lib/rpc";
import { useKeyedRead } from "./shared";

export type InterviewOutcomes = ReadonlyMap<string, RecruitingInterviewOutcomeRecord>;
export const outcomeKey = (roleId: string, eventId: string) => `${roleId}:${eventId}`;

/**
 * The recorded outcomes of these roles' interviews, keyed by role and event, and the one write
 * the role agent's recruiting_feedback target interview also makes. A recorded change refreshes it through `refresh`.
 */
export function useInterviewOutcomes(roleIds: readonly string[], refresh?: unknown) {
  const ids = [...new Set(roleIds)].sort();
  const read = useKeyedRead(
    ids.length ? JSON.stringify(["interview-outcomes", ids]) : null,
    () => rpc.recruiting.interviewOutcomes.list({ roleIds: ids.slice(0, 200) }),
    {},
    refresh,
  );
  const outcomes: InterviewOutcomes = new Map(
    (read.data?.items ?? []).map((item) => [outcomeKey(item.roleId, item.eventId), item]),
  );
  const record = async (input: RecordRecruitingInterviewOutcomeInput) => {
    const saved = await rpc.recruiting.interviewOutcomes.record(input);
    read.set({
      items: [
        ...(read.data?.items ?? []).filter(
          (item) => !(item.roleId === saved.roleId && item.eventId === saved.eventId),
        ),
        saved,
      ],
    });
    return saved;
  };
  return { outcomes, record };
}

export function useInterviewOutcomeLabel() {
  const { t } = useLingui();
  return (outcome: RecruitingInterviewOutcome) =>
    ({
      advance: t`Next round`,
      offer: t`Offer`,
      hold: t`On hold`,
      pass: t`Not moving forward`,
      no_show: t`No-show`,
      withdrew: t`Withdrew`,
    })[outcome];
}

const OUTCOMES: RecruitingInterviewOutcome[] = [
  "advance",
  "offer",
  "hold",
  "pass",
  "no_show",
  "withdrew",
];

/** The recruiter's record of one ended interview: outcome, round, feedback and next step. */
export function InterviewOutcomeForm({
  round,
  current,
  onSave,
  onClose,
}: {
  round: number | undefined;
  current?: RecruitingInterviewOutcomeRecord;
  onSave: (
    input: Omit<RecordRecruitingInterviewOutcomeInput, "roleId" | "eventId">,
  ) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const label = useInterviewOutcomeLabel();
  const [outcome, setOutcome] = useState<RecruitingInterviewOutcome | "">(current?.outcome ?? "");
  const [roundText, setRoundText] = useState(String(current?.round ?? round ?? 1));
  const [feedback, setFeedback] = useState(current?.feedback ?? "");
  const [nextStep, setNextStep] = useState(current?.nextStep ?? "");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const roundNumber = Number(roundText);
  const valid =
    Boolean(outcome) && Number.isInteger(roundNumber) && roundNumber >= 1 && roundNumber <= 20;
  async function submit() {
    if (!valid || pending || !outcome) return;
    setPending(true);
    setFailed(false);
    try {
      await onSave({
        outcome,
        ...(roundNumber !== round ? { round: roundNumber } : {}),
        ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
        ...(nextStep.trim() ? { nextStep: nextStep.trim() } : {}),
      });
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <form
      className="w-full space-y-2 rounded-lg border p-3"
      aria-label={t`Interview outcome`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          size="sm"
          aria-label={t`Outcome`}
          value={outcome}
          autoFocus
          onChange={(event) => setOutcome(event.target.value as RecruitingInterviewOutcome)}
        >
          <NativeSelectOption value="" disabled>
            {t`Outcome`}
          </NativeSelectOption>
          {OUTCOMES.map((value) => (
            <NativeSelectOption key={value} value={value}>
              {label(value)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <label className="flex items-center gap-1 text-sm text-muted-foreground">
          <Trans>Round</Trans>
          <Input
            className="h-7 w-16"
            type="number"
            min={1}
            max={20}
            value={roundText}
            onChange={(event) => setRoundText(event.target.value)}
          />
        </label>
      </div>
      <Textarea
        aria-label={t`Feedback`}
        placeholder={t`Feedback`}
        value={feedback}
        maxLength={4000}
        onChange={(event) => setFeedback(event.target.value)}
      />
      <Input
        aria-label={t`Next step`}
        placeholder={t`Next step`}
        value={nextStep}
        maxLength={1000}
        onChange={(event) => setNextStep(event.target.value)}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" type="submit" disabled={!valid || pending}>
          <Trans>Save</Trans>
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        {failed ? (
          <span className="text-sm text-destructive">
            <Trans>Could not save.</Trans>
          </span>
        ) : null}
      </div>
    </form>
  );
}
