/**
 * Sending hours and a send the recruiter asked for now share one provider schedule per role
 * (Instantly `campaign_schedule`). A send-now opens that schedule; hours saved while those first
 * emails still wait would close it again and hold them (stage 12-20: approved "now", then weekday
 * hours for the follow-ups moved both first emails to Monday). So hours saved in that state are
 * kept on the role and applied once the emails sent now have gone out (maintainer 12-20 01:16:
 * "说发就发"; the hours hold only what nobody timed).
 */

export type HeldHours<Hours> = { hours: Hours; timezone?: string };

/** The people of `sentNow` the provider has not emailed yet, by lowercased address. */
export function stillWaiting(
  sentNow: readonly string[] | undefined,
  people: readonly { email: string; contacted?: boolean }[],
): string[] {
  if (!sentNow?.length) return [];
  const emailed = new Set(
    people.filter((person) => person.contacted).map((person) => person.email.trim().toLowerCase()),
  );
  return sentNow.filter((email) => !emailed.has(email.trim().toLowerCase()));
}

/** The addresses a send-now covers, added to those still waiting from an earlier one. */
export function withSentNow(waiting: readonly string[], recipients: readonly string[]): string[] {
  return [...new Set([...waiting, ...recipients].map((email) => email.trim().toLowerCase()))];
}
