/**
 * Models have no clock. Without an explicit anchor they infer "now" from training data
 * or from timestamps that happen to appear in the conversation, and then reason about
 * deadlines, recency and scheduling from a stale date. Every turn states the real present
 * moment on the user message so that never has to be guessed; it stays out of the system
 * prompt so the cacheable prefix does not change every call.
 *
 * The week ahead is listed with its dates: given only "Thursday", a model mapped a candidate's
 * "Tuesday or Wednesday" to the days just gone and wrote that the times had passed (plays
 * 11-26, candidate-conversation). A weekday is then a lookup, not date arithmetic.
 */
export function formatCurrentTimeInstruction(now: Date = new Date(), timeZone?: string): string {
  const iso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const weekday = (at: Date) =>
    new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(at);
  const week = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(now.getTime() + (index + 1) * 86_400_000);
    return `${weekday(day)} ${day.toISOString().slice(0, 10)}`;
  });
  const local = localTime(now, timeZone);
  return [
    `Current date and time: ${weekday(now)}, ${iso} (UTC).`,
    // On the recruiter's clock the UTC week can be a day off ("today" was booked on the UTC date,
    // stage 12-17), so their own dates replace it when their zone is known.
    ...(local.length ? local : [`The next seven days: ${week.join(", ")}.`]),
  ].join(" ");
}

/** The same moment on the recruiter's device clock, when their client reported a valid zone. */
function localTime(now: Date, timeZone: string | undefined): string[] {
  if (!timeZone) return [];
  try {
    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "longOffset",
    }).format(now);
    // Today's date there, then each following day from noon UTC of it (no DST edge moves a date).
    const [year, month, day] = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .format(now)
      .split("-")
      .map(Number);
    const dated = (offset: number) => {
      const at = new Date(Date.UTC(year!, month! - 1, day! + offset, 12));
      return `${new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(at)} ${at.toISOString().slice(0, 10)}`;
    };
    return [
      `The recruiter's device time zone is ${timeZone}; there it is ${local}.`,
      `Today on the recruiter's clock is ${dated(0)}.`,
      `The next seven days on the recruiter's clock: ${Array.from({ length: 7 }, (_, index) => dated(index + 1)).join(", ")}.`,
    ];
  } catch {
    return [];
  }
}
