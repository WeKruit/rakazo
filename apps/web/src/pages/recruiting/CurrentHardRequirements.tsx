import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  RecruitingCandidateQualification,
  RecruitingRequirementOutcome,
} from "@rakazo/contracts";
import { Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import type { ReactNode } from "react";

const DOT: Record<RecruitingRequirementOutcome["status"], string> = {
  met: "bg-success",
  open: "bg-muted-foreground/50",
  not_met: "bg-destructive",
};

function useOutcomeText() {
  const { t } = useLingui();
  return (status: RecruitingRequirementOutcome["status"]) =>
    status === "met" ? t`Met` : status === "not_met" ? t`Not met` : t`Not confirmed`;
}

function OutcomeList({
  outcomes,
  compact = false,
}: {
  outcomes: readonly RecruitingRequirementOutcome[];
  compact?: boolean;
}) {
  const text = useOutcomeText();
  return (
    <ul className="space-y-0.5">
      {outcomes.map((outcome) => (
        <li
          key={outcome.id}
          className="flex min-w-0 items-start gap-1.5"
          title={compact ? `${outcome.statement} · ${text(outcome.status)}` : undefined}
        >
          <span
            className={`mt-1.5 size-1.5 shrink-0 rounded-full ${DOT[outcome.status]}`}
            aria-hidden
          />
          <span className={compact ? "min-w-0 truncate" : "min-w-0 break-words"}>
            {outcome.statement}
            <span className="sr-only"> · {text(outcome.status)}</span>
          </span>
          {!compact ? (
            <span className="ms-auto shrink-0 ps-2 text-muted-foreground">
              {text(outcome.status)}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * The person's standing against this role's current hard requirements: one mark per requirement
 * from the same saved findings the count reads, and the search's evidence on demand.
 */
export function CurrentHardRequirements({
  qualification,
  withHeading = false,
  clamp = false,
  evidence,
  expanded = false,
}: {
  qualification?: RecruitingCandidateQualification;
  withHeading?: boolean;
  /** A table row: one line per requirement, full statements and evidence in a popover. */
  clamp?: boolean;
  /** The search's per-requirement evidence for this person, shown with the full statements. */
  evidence?: ReactNode;
  /** Show the full statements and evidence in place (the table's Evidence view). */
  expanded?: boolean;
}) {
  const { t } = useLingui();
  const reason = qualification?.reason;
  const outcomes = qualification?.requirements ?? [];
  const met = outcomes.filter((outcome) => outcome.status === "met").length;
  const total = outcomes.length;
  const more = outcomes.length - 4;
  const explanation =
    reason === "Awaiting sourced evidence for the current requirements."
      ? t`Awaiting sourced evidence for the current requirements.`
      : reason === "The saved findings do not cover the current requirements."
        ? t`The saved findings do not cover the current requirements.`
        : reason === "Ruled out by the recruiter."
          ? t`Ruled out by the recruiter.`
          : reason;
  const verdict =
    qualification?.state === "verified" && qualification.unconfirmed
      ? t`Qualifies by the search grade`
      : qualification?.state === "verified"
        ? t`Meets requirements`
        : qualification?.state === "ineligible"
          ? t`Ineligible`
          : t`More evidence needed`;
  const summary = (
    <span className="flex flex-wrap items-baseline gap-x-1.5">
      {outcomes.length ? (
        <span className="font-medium tabular-nums">
          <Trans>
            {met}/{total} met
          </Trans>
        </span>
      ) : null}
      <span className={outcomes.length ? "text-muted-foreground" : "font-medium"}>{verdict}</span>
    </span>
  );
  const details = (
    <div className="space-y-2">
      {outcomes.length ? <OutcomeList outcomes={outcomes} /> : null}
      {qualification?.state === "ineligible" && reason === "Ruled out by the recruiter." ? (
        <p className="text-muted-foreground">{explanation}</p>
      ) : null}
      {evidence ? (
        <div className="border-t border-border pt-2">
          <p className="mb-1 text-muted-foreground">
            <Trans>Search evidence</Trans>
          </p>
          {evidence}
        </div>
      ) : null}
    </div>
  );
  return (
    <div className="space-y-1 break-words text-xs">
      {withHeading ? (
        <p className="text-muted-foreground">
          <Trans>Current hard requirements</Trans>
        </p>
      ) : null}
      {clamp && !expanded && (outcomes.length || evidence) ? (
        <Popover>
          <PopoverTrigger
            aria-label={t`Show requirement details`}
            className="block w-full min-w-0 space-y-1 rounded-sm text-left hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring"
          >
            {summary}
            {outcomes.length ? <OutcomeList outcomes={outcomes.slice(0, 4)} compact /> : null}
            {outcomes.length > 4 ? (
              <span className="block text-muted-foreground">
                <Plural value={more} one="# more" other="# more" />
              </span>
            ) : null}
          </PopoverTrigger>
          <PopoverContent align="start" className="max-h-96 w-96 overflow-y-auto text-xs">
            {details}
          </PopoverContent>
        </Popover>
      ) : (
        <>
          {summary}
          {outcomes.length || evidence ? details : null}
        </>
      )}
      {qualification?.state !== "verified" && !outcomes.length ? (
        <p
          className={clamp ? "line-clamp-2 text-muted-foreground" : "text-muted-foreground"}
          title={clamp ? explanation : undefined}
        >
          {explanation ?? t`Evidence for the current requirements is unavailable.`}
        </p>
      ) : null}
    </div>
  );
}
