import { useLingui } from "@lingui/react/macro";
import type { InterviewCalendarEvent } from "./interviewCalendarModel";

export function InterviewAttendees({ event }: { event: InterviewCalendarEvent }) {
  const { t } = useLingui();
  const labels = {
    needsAction: t`Awaiting response`,
    tentative: t`Tentatively accepted`,
    accepted: t`Accepted invitation`,
    declined: t`Declined`,
  };
  const responses = new Map(
    event.attendeeResponses?.map(({ email, status }) => [email.toLowerCase(), status]),
  );
  return (
    <>
      {event.attendees
        .map((email) => {
          const response = responses.get(email.toLowerCase());
          return response ? `${email} · ${labels[response]}` : email;
        })
        .join(", ")}
    </>
  );
}
