import { nextCronDate } from "./cron.js";

/**
 * When a "remind me if no reply" falls due: 09:00 on the `weekdays`-th Monday–Friday after the
 * day the email went out, in the recruiter's time zone (no holiday calendar). Sent Tuesday,
 * 3 weekdays → Friday 09:00.
 */
export function noReplyDueAt(sentAt: Date, weekdays: number, timeZone: string): Date {
  // The last minute of the sending day, so a morning send never counts its own day.
  let at = nextCronDate("59 23 * * *", new Date(sentAt.getTime() - 60_000), timeZone);
  for (let day = 0; day < weekdays; day += 1) at = nextCronDate("0 9 * * 1-5", at, timeZone);
  return at;
}
