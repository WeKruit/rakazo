import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  WorkActivity,
  WorkEstimate,
  WorkSession,
  WorkStage,
  WorkStageKind,
  WorkStep,
} from "@rakazo/core";
import {
  formatWorkClock,
  formatWorkDuration,
  LONG_SEARCH_ASK_AFTER_MS,
  WORK_LABELS_ZH,
  workCountdownLeftMs,
  workProgressLabel,
  workSessionElapsedMs,
  workSessionStages,
  workSessionSteps,
  workTimeline,
} from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useContext, useEffect, useState } from "react";
import { LongSearchChoiceContext } from "../work-estimate";
import { LoadingState, Shimmer } from "./ai/primitives";
import { ToolSteps } from "./ToolActivityDisclosure";
import { LIVE_TOOL_STEP_WINDOW } from "./tool-activity-window";

function useWorkActivityLabels(): Record<WorkActivity, string> {
  const { t } = useLingui();
  return {
    files: t`Reading files`,
    search: t`Searching the web`,
    page: t`Reading a page`,
    playbook: t`Reading the hiring playbook`,
    recall: t`Recalling your preferences`,
    history: t`Looking back at earlier conversations`,
    memory: t`Saving notes`,
    connections: t`Checking connections`,
    connected_action: t`Using a connected app`,
    emails: t`Checking email`,
    availability: t`Checking availability`,
    drafting: t`Drafting email`,
    role: t`Reviewing the role`,
    role_save: t`Saving the role`,
    roles: t`Looking up your roles`,
    candidates: t`Reviewing candidates`,
    candidate_lookup: t`Finding the candidate`,
    contacts: t`Finding email addresses`,
    replies: t`Checking candidate replies`,
    assess: t`Assessing candidates`,
    profiles_save: t`Saving candidates`,
    notes: t`Checking candidate notes`,
    reminders: t`Checking reminders`,
    interview: t`Planning the interview`,
    research: t`Searching candidates`,
    feedback: t`Recording feedback`,
    crm: t`Checking candidate records`,
    question: t`Preparing a question`,
    specialist: t`Asking a specialist`,
    delegating: t`Handing this to the role team`,
    routine: t`Setting up a routine`,
    waiting: t`Waiting for background work`,
    writing: t`Writing to you`,
    thinking: t`Deciding the next step`,
    working: t`Working on it`,
  };
}

/** What a finished turn delivered, in the past tense: the work is done, not still running. */
function useWorkDoneLabels(): Partial<Record<WorkActivity, string>> {
  const { t } = useLingui();
  return {
    research: t`Searched candidates`,
    candidate_lookup: t`Found the candidate`,
    assess: t`Assessed candidates`,
    profiles_save: t`Saved candidates`,
    drafting: t`Drafted an email`,
    interview: t`Planned the interview`,
    role_save: t`Saved the role`,
    feedback: t`Recorded feedback`,
  };
}

/** Steps that produced something for the recruiter, named after the work folds. */
const DELIVERED = new Set<WorkActivity>([
  "research",
  "candidate_lookup",
  "assess",
  "profiles_save",
  "drafting",
  "interview",
  "role_save",
  "feedback",
]);

/** What the finished turn delivered: up to two kinds of work, and people found with email. */
export function workHighlights(steps: readonly WorkStep[]) {
  const done = steps.filter((step) => !step.status);
  return {
    activities: [
      ...new Set(done.filter((step) => DELIVERED.has(step.activity)).map((s) => s.activity)),
    ].slice(0, 2),
    withEmail: done.reduce((total, step) => total + (step.peopleWithEmail ?? 0), 0),
  };
}

/** What the model is doing with what a step just returned, for the gap before its next call. */
function useWorkThinkingLabels(): Partial<Record<WorkActivity, string>> {
  const { t } = useLingui();
  return {
    playbook: t`Applying the hiring playbook`,
    recall: t`Applying your preferences`,
    history: t`Going over earlier conversations`,
    search: t`Reviewing search results`,
    page: t`Reviewing the page`,
    role: t`Reviewing the role`,
    role_save: t`Reviewing the role`,
    roles: t`Picking the right role`,
    candidates: t`Going over the candidates`,
    candidate_lookup: t`Going over the candidate`,
    replies: t`Going over candidate replies`,
    research: t`Going over search results`,
    crm: t`Going over candidate records`,
    emails: t`Going over emails`,
    availability: t`Finding a time that works`,
  };
}

/** A step's label with its topics, e.g. "Looking back at earlier conversations · SWE hires". */
function stepLabel(label: string, detail: string | undefined): string {
  return detail ? `${label} · ${detail}` : label;
}

function useWorkStageLabels(): Record<WorkStageKind, string> {
  const { t } = useLingui();
  return {
    sourcing: t`Finding candidates`,
    outreach: t`Preparing outreach`,
    scheduling: t`Scheduling interviews`,
    other: t`Delegated task`,
  };
}

type LabeledStep = WorkStep & { label: string };

function stepIssue(steps: readonly WorkStep[]) {
  if (steps.some((step) => step.status === "failed")) return <Trans>Step failed</Trans>;
  if (steps.some((step) => step.status === "paused")) return <Trans>Paused</Trans>;
  return null;
}

function WorkDisclosure({
  summary,
  steps,
  stages,
  issue = stepIssue(steps),
  live = false,
}: {
  summary: ReactNode;
  steps: LabeledStep[];
  stages?: ReactNode;
  issue?: ReactNode;
  live?: boolean;
}) {
  return (
    <details data-testid={live ? undefined : "work-summary"} className="group">
      <summary className="flex min-h-6 w-fit cursor-pointer list-none items-center gap-1 rounded-md py-0.5 pe-1.5 text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground/75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
        <ChevronRight
          aria-hidden
          size={14}
          strokeWidth={1.8}
          className="shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
        />
        {summary}
        {issue ? <span className="shrink-0 text-warning"> · {issue}</span> : null}
      </summary>
      <div
        className={`ms-[7px] mt-0.5 border-s border-border ps-3 ${live ? "max-h-48 overflow-y-auto" : ""}`}
      >
        {steps.length ? <ToolSteps steps={steps} live={live} /> : null}
        {stages}
      </div>
    </details>
  );
}

/**
 * Work handed to a teammate, as one entry named for its purpose. It stays open with its
 * latest steps while it runs and folds once it is done; the key swap resets `open`.
 */
function WorkStageEntry({
  label,
  running,
  steps,
  onOpen,
  onCancel,
}: {
  label: string;
  running: boolean;
  steps: LabeledStep[];
  onOpen?: () => void;
  onCancel?: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [cancelling, setCancelling] = useState(false);
  const actions =
    onOpen || (running && onCancel) ? (
      <div className="flex gap-1">
        {onOpen ? (
          <Button variant="ghost" size="xs" onClick={onOpen}>
            <Trans>View</Trans>
          </Button>
        ) : null}
        {running && onCancel ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={cancelling}
            onClick={async () => {
              setCancelling(true);
              try {
                await onCancel();
              } finally {
                setCancelling(false);
              }
            }}
          >
            <Trans>Cancel task</Trans>
          </Button>
        ) : null}
      </div>
    ) : null;
  const issue = stepIssue(steps);
  const title = (
    <>
      <span
        aria-hidden
        className={`text-[12px] ${running || issue ? "text-warning" : "text-success"}`}
        style={{ animation: running ? "rkPulse 1.2s ease-in-out infinite" : undefined }}
      >
        {running ? "◷" : issue ? "!" : "✓"}
      </span>
      {running || !issue ? (
        <span className="sr-only">{running ? t`Working…` : t`Done`}: </span>
      ) : null}
      <span dir="auto" className={`truncate ${running ? "text-foreground/75" : ""}`}>
        {label}
      </span>
      {issue ? <span className="shrink-0 text-warning">{issue}</span> : null}
    </>
  );
  const row = "flex min-h-6 w-fit max-w-full items-center gap-2 py-0.5 pe-1.5 text-[13px]";
  if (!steps.length)
    return (
      <div
        data-testid="work-stage"
        data-running={running || undefined}
        className={`${row} ps-[22px] text-muted-foreground`}
      >
        {title}
        {actions}
      </div>
    );
  return (
    <details
      key={running ? "running" : "done"}
      open={running}
      data-testid="work-stage"
      data-running={running || undefined}
      className="group/stage"
    >
      <summary
        className={`${row} cursor-pointer list-none rounded-md text-muted-foreground outline-none hover:text-foreground/75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background`}
      >
        <ChevronRight
          aria-hidden
          size={14}
          strokeWidth={1.8}
          className="shrink-0 transition-transform duration-150 group-open/stage:rotate-90 motion-reduce:transition-none"
        />
        {title}
      </summary>
      <div className="ms-[7px] mt-0.5 border-s border-border ps-3">
        <ToolSteps
          steps={steps}
          limit={running ? LIVE_TOOL_STEP_WINDOW : undefined}
          live={running}
        />
        {actions}
      </div>
    </details>
  );
}

/**
 * When teammates worked side by side, where each one's part fell within the turn: a small
 * Gantt view so parallel and waiting work reads at a glance. Hidden for a single stage.
 */
function WorkTimeline({
  session,
  labelFor,
}: {
  session: WorkSession;
  labelFor: (botId: string) => string;
}) {
  const now = useNow();
  const { rows } = workTimeline(session, now);
  if (rows.length < 2) return null;
  return (
    <ul data-testid="work-timeline" className="mt-1 grid w-full max-w-md gap-1">
      {rows.map((row) => (
        <li key={row.botId} className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <span dir="auto" className="w-32 shrink-0 truncate">
            {labelFor(row.botId)}
          </span>
          <span className="relative h-1.5 flex-1 rounded-full bg-muted">
            <span
              aria-hidden
              className={`absolute inset-y-0 rounded-full ${row.running ? "bg-warning" : "bg-foreground/40"}`}
              style={{
                left: `${row.start * 100}%`,
                width: `max(4px, ${(row.end - row.start) * 100}%)`,
              }}
            />
          </span>
          <span className="w-14 shrink-0 text-end font-mono tabular-nums">
            {formatWorkDuration(row.durationMs)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Big work counts down from its estimate and starts over if it runs past; small work counts up
 * from its start. The note says once, under a countdown, that this one takes longer.
 */
function EstimateClock({ estimate }: { estimate: WorkEstimate }) {
  const now = useNow();
  const left = workCountdownLeftMs(estimate, now);
  return (
    <span
      data-testid="work-countdown"
      data-counting={left === null ? "up" : "down"}
      className="font-mono text-[12px] tabular-nums text-muted-foreground"
    >
      {left === null ? (
        formatWorkClock(now - Date.parse(estimate.startedAt))
      ) : (
        <Trans>{formatWorkClock(left)} left</Trans>
      )}
    </span>
  );
}

function EstimateNote({ estimate }: { estimate: WorkEstimate }) {
  if (!estimate.estimateMs) return null;
  const minutes = Math.round(estimate.estimateMs / 60_000);
  return (
    <p data-testid="work-countdown-note" className="text-[12px] text-muted-foreground">
      <Plural
        value={minutes}
        one="This one takes longer, about # minute. You can keep chatting or come back later."
        other="This one takes longer, about # minutes. You can keep chatting or come back later."
      />
    </p>
  );
}

/**
 * A search still running after a minute: the recruiter may get an email when it finishes, for
 * this search or every later one. Each choice is one press that saves it, so nothing looks chosen
 * that was not saved. The search itself keeps going either way.
 */
function LongSearchOffer({ estimate }: { estimate: WorkEstimate }) {
  const choose = useContext(LongSearchChoiceContext);
  const now = useNow();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!choose || estimate.kind !== "search") return null;
  // A standing choice emails only a search that ran past a minute, and a choice for this search
  // is offered only after one: before then nothing is promised.
  if (now - Date.parse(estimate.startedAt) < LONG_SEARCH_ASK_AFTER_MS) return null;
  if (estimate.longSearch === "email")
    return (
      <p data-testid="long-search-email" className="text-[12px] text-muted-foreground">
        <Trans>We'll email you when it's done.</Trans>
      </p>
    );
  if (estimate.longSearch !== "ask") return null;
  const pick = (choice: "email" | "wait", remember: boolean) => {
    setPending(true);
    setFailed(false);
    void choose(choice, remember)
      .catch(() => setFailed(true))
      .finally(() => setPending(false));
  };
  return (
    <div data-testid="long-search-offer" className="flex flex-col gap-1.5 text-[12px]">
      <p className="text-muted-foreground">
        <Trans>Still searching. Email you when it's done?</Trans>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={pending} onClick={() => pick("email", false)}>
          <Trans>Email me</Trans>
        </Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => pick("email", true)}>
          <Trans>Always email me</Trans>
        </Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => pick("wait", false)}>
          <Trans>Keep waiting</Trans>
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-destructive">
          <Trans>Could not save this choice</Trans>
        </p>
      ) : null}
    </div>
  );
}

/** Work still going after its turn ended: a search waiting at the provider. */
export function BackgroundWork({ estimate }: { estimate: WorkEstimate }) {
  const { t } = useLingui();
  const headline =
    estimate.kind === "emails"
      ? t`Looking up emails`
      : estimate.estimateMs
        ? t`Finding about ${estimate.people} people`
        : t`Finding people`;
  return (
    <div data-testid="background-work" className="space-y-0.5">
      <LoadingState
        label={headline}
        indicator={
          <span aria-hidden className="flex min-w-0 flex-wrap items-center gap-2">
            <Shimmer>{headline}</Shimmer>
            <EstimateClock estimate={estimate} />
          </span>
        }
      />
      <EstimateNote estimate={estimate} />
      <LongSearchOffer estimate={estimate} />
    </div>
  );
}

/**
 * The work behind the current turn in plain words: finished steps, then the step in
 * flight with a clock from the run's start. Once the turn ends it folds into one line.
 */
export function LiveWork({
  session,
  live,
  label,
  showSteps = true,
  stageKind = () => "other",
  estimate,
  onOpenStage,
  onCancelStage,
  chinese = false,
}: {
  session: WorkSession | null;
  live: boolean;
  /** Headline while no step is in flight, e.g. "Working…". */
  label: string;
  /** Off where tool cards already list the steps. */
  showSteps?: boolean;
  /** What each handed-off stage is for, from the member doing it. */
  stageKind?: (botId: string) => WorkStageKind;
  /** Big work this turn is part of: its countdown replaces the turn's clock. */
  estimate?: WorkEstimate | null;
  onOpenStage?: (botId: string) => void;
  onCancelStage?: (botId: string) => Promise<void>;
  /** The recruiter writes Chinese: work rows follow them even when the app is in English. */
  chinese?: boolean;
}) {
  const appLabels = useWorkActivityLabels();
  const appThinkingLabels = useWorkThinkingLabels();
  const appDoneLabels = useWorkDoneLabels();
  const appStageLabels = useWorkStageLabels();
  const labels = chinese ? WORK_LABELS_ZH.activity : appLabels;
  const thinkingLabels = chinese ? WORK_LABELS_ZH.thinking : appThinkingLabels;
  const doneLabels = chinese ? WORK_LABELS_ZH.done : appDoneLabels;
  const stageLabels = chinese ? WORK_LABELS_ZH.stage : appStageLabels;
  const labelSteps = (list: readonly WorkStep[]) =>
    list.map((step) => ({ ...step, label: stepLabel(labels[step.activity], step.detail) }));
  const split = showSteps ? workSessionStages(session) : { own: [], stages: [] as WorkStage[] };
  const steps = labelSteps(split.own);
  const stages = split.stages.length ? (
    <div className="space-y-0.5">
      {split.stages.map((stage) => (
        <WorkStageEntry
          key={stage.botId}
          label={stageLabels[stageKind(stage.botId)]}
          running={stage.running}
          steps={labelSteps(stage.steps)}
          onOpen={onOpenStage ? () => onOpenStage(stage.botId) : undefined}
          onCancel={onCancelStage ? () => onCancelStage(stage.botId) : undefined}
        />
      ))}
      {session ? (
        <WorkTimeline session={session} labelFor={(botId) => stageLabels[stageKind(botId)]} />
      ) : null}
    </div>
  ) : null;
  if (live) {
    const lastStep = (split.stages.findLast((stage) => stage.running)?.steps ?? split.own).at(-1);
    const weighing = (lastStep && thinkingLabels[lastStep.activity]) ?? labels.thinking;
    const current =
      session?.current === "thinking"
        ? weighing
        : session?.current
          ? stepLabel(labels[session.current], session.currentDetail)
          : null;
    const progress = session?.progress;
    // The runtime's summary is the model's own words; a Chinese thread never shows it in English.
    const headline = progress
      ? chinese && !/\p{Script=Han}/u.test(progress.summary ?? "")
        ? progress.phase === "thinking"
          ? `${weighing}…`
          : WORK_LABELS_ZH.progress[progress.phase]
        : workProgressLabel(progress)
      : current
        ? `${current}…`
        : label;
    const status = (
      <LoadingState
        label={headline}
        indicator={
          <span aria-hidden className="flex min-w-0 flex-wrap items-center gap-2">
            <Shimmer>{headline}</Shimmer>
            {estimate ? <EstimateClock estimate={estimate} /> : null}
          </span>
        }
      />
    );
    return (
      <div data-testid="live-work" className="space-y-1">
        {stages}
        {steps.length ? <WorkDisclosure summary={status} steps={steps} live /> : status}
        {estimate ? <EstimateNote estimate={estimate} /> : null}
        {estimate ? <LongSearchOffer estimate={estimate} /> : null}
      </div>
    );
  }
  if (!session?.endedAt) return null;
  const duration = formatWorkDuration(workSessionElapsedMs(session, Date.now()));
  const allSteps = showSteps ? workSessionSteps(session) : [];
  const highlights = workHighlights(allSteps);
  const summary = (
    <>
      {chinese ? `用时 ${duration}` : <Trans>Worked for {duration}</Trans>}
      {highlights.activities.length
        ? ` · ${highlights.activities.map((activity) => doneLabels[activity] ?? labels[activity]).join(chinese ? "、" : ", ")}`
        : null}
      {highlights.withEmail ? (
        <>
          {" · "}
          {chinese ? (
            `${highlights.withEmail} 人有邮箱`
          ) : (
            <Plural
              value={highlights.withEmail}
              one="# person with email"
              other="# people with email"
            />
          )}
        </>
      ) : null}
    </>
  );
  if (!steps.length && !stages)
    return (
      <div data-testid="work-summary" className="text-[13px] text-muted-foreground">
        {summary}
      </div>
    );
  return (
    <WorkDisclosure summary={summary} steps={steps} stages={stages} issue={stepIssue(allSteps)} />
  );
}
