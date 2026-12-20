import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Input } from "@rakazo/ui-web";
import { useId, useState } from "react";
import type { InterviewCalendarEvent } from "./interviewCalendarModel";
import { calendarInstant } from "./interviewCalendarModel";

/** The value a datetime-local input shows for an instant on this device's clock. */
function localInputValue(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Whether an interview can still be moved or cancelled from the page. */
export function interviewChangeable(event: InterviewCalendarEvent, now = Date.now()) {
  const end = calendarInstant(event.end ?? event.start);
  return (
    event.kind === "event" &&
    event.status !== "cancelled" &&
    event.status !== "failed" &&
    Boolean(end && end.getTime() >= now)
  );
}

/**
 * Moving or cancelling an interview from the page. The recruiter's choice goes to the role as
 * their own request, so the role agent changes the existing calendar event through its calendar
 * tools and the usual approval card; nothing here writes to the calendar.
 */
export function InterviewChange({
  event,
  onRequest,
}: {
  event: InterviewCalendarEvent;
  onRequest: (text: string) => void;
}) {
  const { t, i18n } = useLingui();
  const inputId = useId();
  const [mode, setMode] = useState<"move" | "cancel" | null>(null);
  const start = calendarInstant(event.start);
  const end = calendarInstant(event.end ?? event.start);
  const [value, setValue] = useState(() => (start ? localInputValue(start) : ""));
  if (!start) return null;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const when = (date: Date) =>
    new Intl.DateTimeFormat(i18n?.locale || "en", {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: zone,
    }).format(date);
  const title = event.title || t`Interview`;
  // The guests with a response are everyone but the organizer; older records list attendees only.
  const guests =
    (event.attendeeResponses?.length
      ? event.attendeeResponses.map((guest) => guest.email)
      : event.attendees
    ).join(", ") || t`its guests`;
  const next = value ? new Date(value) : null;
  const valid = next && Number.isFinite(next.getTime()) && next.getTime() !== start.getTime();
  if (!mode)
    return (
      <span className="inline-flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setMode("move")}>
          <Trans>Change time</Trans>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setMode("cancel")}>
          <Trans>Cancel interview</Trans>
        </Button>
      </span>
    );
  if (mode === "cancel")
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="destructive"
          onClick={() => {
            setMode(null);
            const on = when(start);
            onRequest(
              t`Cancel the interview "${title}" with ${guests} on ${on} (${zone}). Delete the existing calendar event so its guests are told.`,
            );
          }}
        >
          <Trans>Ask to cancel</Trans>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setMode(null)}>
          <Trans>Keep</Trans>
        </Button>
      </span>
    );
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(submit) => {
        submit.preventDefault();
        if (!valid) return;
        const minutes = end ? Math.round((end.getTime() - start.getTime()) / 60000) : 0;
        const from = when(start);
        const to = when(next);
        setMode(null);
        onRequest(
          minutes > 0
            ? t`Move the interview "${title}" with ${guests} from ${from} to ${to} (${zone}), keeping its ${minutes} minutes. Update the existing calendar event and keep its guests.`
            : t`Move the interview "${title}" with ${guests} from ${from} to ${to} (${zone}). Update the existing calendar event and keep its guests.`,
        );
      }}
    >
      <label htmlFor={inputId} className="text-xs text-muted-foreground">
        <Trans>New time ({zone})</Trans>
      </label>
      <Input
        id={inputId}
        type="datetime-local"
        className="h-8 w-auto"
        value={value}
        onChange={(change) => setValue(change.currentTarget.value)}
      />
      <Button size="sm" type="submit" disabled={!valid}>
        <Trans>Ask to move</Trans>
      </Button>
      <Button size="sm" variant="ghost" type="button" onClick={() => setMode(null)}>
        <Trans>Keep</Trans>
      </Button>
    </form>
  );
}
