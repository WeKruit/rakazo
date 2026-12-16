import { Trans, useLingui } from "@lingui/react/macro";
import type { RecordRecruitingInterviewOutcomeInput } from "@rakazo/contracts";
import { isMeetingLinkUrl } from "@rakazo/contracts";
import { interviewCandidate, interviewRounds } from "@rakazo/core";
import { Badge, Button } from "@rakazo/ui-web";
import { useState } from "react";
import { InterviewAttendees } from "./InterviewAttendees";
import { InterviewChange, interviewChangeable } from "./InterviewChange";
import type { InterviewOutcomes } from "./InterviewOutcome";
import { InterviewOutcomeForm, outcomeKey, useInterviewOutcomeLabel } from "./InterviewOutcome";
import type { InterviewCalendarEvent } from "./interviewCalendarModel";
import { calendarInstant, validCalendarZone } from "./interviewCalendarModel";

/** A saved interview as a list row; `role` names the role on the account-wide page. */
export type InterviewScheduleEvent = InterviewCalendarEvent & { role?: string; roleId?: string };

const PAST_SHOWN = 5;

export function JoinInterview({ event, now }: { event: InterviewCalendarEvent; now: number }) {
  if (event.kind !== "event" || event.status !== "booked" || !isMeetingLinkUrl(event.conferenceUrl))
    return null;
  const end = calendarInstant(event.end);
  if (!end || end.getTime() <= now) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      nativeButton={false}
      render={<a href={event.conferenceUrl} target="_blank" rel="noreferrer" />}
    >
      <Trans>Join meeting</Trans>
    </Button>
  );
}

export function useInterviewStatusLabel() {
  const { t } = useLingui();
  // A status outside the known set (an older saved record) keeps its own word.
  return (status: InterviewCalendarEvent["status"]) =>
    status
      ? ({
          planned: t`Planned, not sent`,
          pending: t`Waiting for approval`,
          booked: t`Booked`,
          rescheduled: t`Rescheduled`,
          cancelled: t`Cancelled`,
          failed: t`Booking failed`,
          uncertain: t`Not confirmed`,
        }[status] ?? status)
      : null;
}

/**
 * Upcoming and past interviews from the same saved records the calendar shows. Interviews come
 * first, soonest first; past ones newest first. A change asked for here goes to the role agent
 * as the recruiter's request; nothing here books or changes an event itself.
 */
export function InterviewSchedule({
  events,
  now,
  timeZone,
  onOpenCandidate,
  onRequest,
  onManage,
  roleId,
  outcomes,
  onRecordOutcome,
}: {
  events: readonly InterviewScheduleEvent[];
  /** The role every listed interview belongs to (a role's page); else each event's own roleId. */
  roleId?: string;
  /** Recorded outcomes by role and event (outcomeKey). */
  outcomes?: InterviewOutcomes;
  /** Saves the recruiter's outcome of an ended interview (the role agent's same write). */
  onRecordOutcome?: (input: RecordRecruitingInterviewOutcomeInput) => Promise<unknown>;
  now?: Date;
  timeZone?: string;
  /** Opens the saved candidate the event is with; rows without a candidate offer no link. */
  onOpenCandidate?: (event: InterviewScheduleEvent) => void;
  /** Sends the recruiter's move or cancel request to the role that owns these interviews. */
  onRequest?: (text: string) => void;
  /** Opens an interview in its role, where it can be moved or cancelled (the all-roles page). */
  onManage?: (event: InterviewScheduleEvent) => void;
}) {
  const { t, i18n } = useLingui();
  const statusLabel = useInterviewStatusLabel();
  const outcomeLabel = useInterviewOutcomeLabel();
  const [showAllPast, setShowAllPast] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const roleOf = (event: InterviewScheduleEvent) => event.roleId ?? roleId;
  const outcomeOf = (event: InterviewScheduleEvent) => {
    const owner = roleOf(event);
    return owner ? outcomes?.get(outcomeKey(owner, event.id)) : undefined;
  };
  // Rounds are counted within each role from its interviews with the same candidate.
  const rounds = new Map<string, number>();
  const byRole = new Map<string, InterviewScheduleEvent[]>();
  for (const event of events) {
    const owner = roleOf(event) ?? "";
    byRole.set(owner, [...(byRole.get(owner) ?? []), event]);
  }
  for (const [owner, list] of byRole) {
    const recorded = new Map(
      list.flatMap((event) => {
        const outcome = owner ? outcomes?.get(outcomeKey(owner, event.id)) : undefined;
        return outcome ? [[event.id, outcome.round] as const] : [];
      }),
    );
    for (const [id, round] of interviewRounds(list, recorded)) rounds.set(`${owner}:${id}`, round);
  }
  const locale = i18n?.locale || "en";
  const zone =
    validCalendarZone(timeZone) ||
    validCalendarZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ||
    "UTC";
  const current = (now ?? new Date()).getTime();
  const timed = events
    .filter((event) => event.kind === "event")
    .flatMap((event) => {
      const start = calendarInstant(event.start);
      return start ? [{ event, start, end: calendarInstant(event.end) }] : [];
    });
  // An interview still under way stays upcoming until it ends.
  const upcoming = timed
    .filter(({ start, end }) => (end ?? start).getTime() >= current)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const past = timed
    .filter(({ start, end }) => (end ?? start).getTime() < current)
    .sort((a, b) => b.start.getTime() - a.start.getTime());
  const day = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
  });
  const zoneName = (date: Date) =>
    new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "short" })
      .formatToParts(date)
      .find((part) => part.type === "timeZoneName")?.value ?? zone;
  const row = ({ event, start, end }: (typeof timed)[number]) => {
    const status = statusLabel(event.status);
    const owner = roleOf(event);
    const round = rounds.get(`${owner ?? ""}:${event.id}`);
    const outcome = outcomeOf(event);
    const ended = (end ?? start).getTime() < current;
    // An ended interview with a candidate that took place waits for the recruiter's outcome.
    const recordable =
      ended &&
      Boolean(interviewCandidate(event) && owner) &&
      event.status !== "cancelled" &&
      event.status !== "failed";
    return (
      <li key={event.id} className="flex flex-wrap items-start gap-x-4 gap-y-1 py-3">
        <time dateTime={event.start} className="w-36 shrink-0 text-sm">
          <span className="block font-medium">{day.format(start)}</span>
          <span className="block text-muted-foreground">
            {clock.format(start)}
            {end ? `–${clock.format(end)}` : ""} {zoneName(start)}
          </span>
        </time>
        <div className="min-w-48 flex-1 space-y-1 text-sm">
          <p className="break-words font-medium">{event.title || t`Interview`}</p>
          {event.role ? (
            <p className="break-words text-xs text-muted-foreground">{event.role}</p>
          ) : null}
          {event.attendees.length ? (
            <p className="break-words text-xs text-muted-foreground">
              <InterviewAttendees event={event} />
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1">
            {status ? (
              <Badge variant={event.status === "cancelled" ? "outline" : "secondary"}>
                {status}
              </Badge>
            ) : null}
            {event.roleAssociation === "contact" ? (
              <Badge variant="outline">
                <Trans>Found on your calendar</Trans>
              </Badge>
            ) : null}
            {round ? (
              <Badge variant="outline">
                <Trans>Round {round}</Trans>
              </Badge>
            ) : null}
            {outcome ? (
              <Badge variant={outcome.outcome === "pass" ? "outline" : "default"}>
                {outcomeLabel(outcome.outcome)}
              </Badge>
            ) : recordable ? (
              <Badge variant="destructive">
                <Trans>Feedback needed</Trans>
              </Badge>
            ) : null}
          </div>
          {outcome?.feedback ? (
            <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
              {outcome.feedback}
            </p>
          ) : null}
          {outcome?.nextStep ? (
            <p className="break-words text-xs">
              <Trans>Next step: {outcome.nextStep}</Trans>
            </p>
          ) : null}
          {editing === event.id && owner && onRecordOutcome ? (
            <InterviewOutcomeForm
              round={round}
              current={outcome}
              onClose={() => setEditing(null)}
              onSave={(input) => onRecordOutcome({ ...input, roleId: owner, eventId: event.id })}
            />
          ) : null}
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap gap-2">
          {recordable && onRecordOutcome && editing !== event.id ? (
            <Button
              size="sm"
              variant={outcome ? "ghost" : "default"}
              onClick={() => setEditing(event.id)}
            >
              {outcome ? <Trans>Edit outcome</Trans> : <Trans>Record outcome</Trans>}
            </Button>
          ) : null}
          {event.candidateKey && onOpenCandidate ? (
            <Button size="sm" variant="outline" onClick={() => onOpenCandidate(event)}>
              <Trans>Open candidate</Trans>
            </Button>
          ) : null}
          {onRequest && interviewChangeable(event, current) ? (
            <InterviewChange event={event} onRequest={onRequest} />
          ) : onManage && event.roleId && interviewChangeable(event, current) ? (
            <Button size="sm" variant="outline" onClick={() => onManage(event)}>
              <Trans>Change in role</Trans>
            </Button>
          ) : null}
          <JoinInterview event={event} now={current} />
          {event.url && /^https?:\/\//i.test(event.url) ? (
            <Button
              size="sm"
              variant="ghost"
              nativeButton={false}
              render={<a href={event.url} target="_blank" rel="noreferrer" />}
            >
              <Trans>Open in calendar</Trans>
            </Button>
          ) : null}
        </div>
      </li>
    );
  };
  if (!timed.length) return null;
  const shownPast = showAllPast ? past : past.slice(0, PAST_SHOWN);
  return (
    <section aria-label={t`Interviews`} className="space-y-4" data-testid="interview-schedule">
      <div>
        <h3 className="font-semibold">
          <Trans>Upcoming</Trans>
        </h3>
        {upcoming.length ? (
          <ul className="divide-y" aria-label={t`Upcoming interviews`}>
            {upcoming.map(row)}
          </ul>
        ) : (
          <p className="py-2 text-sm text-muted-foreground">
            <Trans>No upcoming interviews.</Trans>
          </p>
        )}
      </div>
      {past.length ? (
        <div>
          <h3 className="font-semibold">
            <Trans>Past</Trans>
          </h3>
          <ul className="divide-y" aria-label={t`Past interviews`}>
            {shownPast.map(row)}
          </ul>
          {past.length > shownPast.length ? (
            <Button size="sm" variant="ghost" onClick={() => setShowAllPast(true)}>
              <Trans>Show all {past.length}</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
