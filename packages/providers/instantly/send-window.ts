/**
 * Instantly's campaign sending window, from the v2 campaign schedule
 * (https://developer.instantly.ai/api/v2/campaign). Pacific hours are stored one hour ahead in
 * Mountain time because the provider lists no Pacific zone that keeps daylight saving.
 */

const PROVIDER_ZONE: Record<string, string> = {
  "America/New_York": "America/Detroit",
  "America/Toronto": "America/Detroit",
  "America/Indiana/Indianapolis": "America/Detroit",
  "US/Eastern": "America/Detroit",
  "America/Denver": "America/Boise",
  "US/Mountain": "America/Boise",
  "America/Phoenix": "America/Creston",
  "US/Central": "America/Chicago",
};

/** The provider accepts only its own zone list; these common zones map to a listed zone. */
export const providerTimezone = (zone: string) => PROVIDER_ZONE[zone] ?? zone;

export const PACIFIC_WEEKDAYS = "Weekdays (Pacific)";
export const PACIFIC_ANY_TIME = "Any time (Pacific)";
export const PACIFIC_CUSTOM = "Custom (Pacific)";
export const PACIFIC = new Set([
  "America/Los_Angeles",
  "America/Vancouver",
  "America/Tijuana",
  "US/Pacific",
]);

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const clockMinutes = (value: unknown) => {
  const hit = typeof value === "string" ? /^(\d{1,2}):(\d{2})$/.exec(value) : null;
  return hit ? Number(hit[1]) * 60 + Number(hit[2]) : null;
};

/** Weekday (0 = Sunday) and minutes past midnight of `at` on the wall clock of `zone`. */
export function wallClock(at: Date, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return {
    day: WEEKDAYS.indexOf(String(parts.weekday)),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

function providerWindows(campaign: Record<string, unknown> | undefined): Record<string, unknown>[] {
  const windows = (campaign?.campaign_schedule as { schedules?: unknown } | undefined)?.schedules;
  return Array.isArray(windows)
    ? windows.filter((window) => window && typeof window === "object")
    : [];
}

function describeWindow(first: Record<string, unknown>) {
  const timing = first.timing as { from?: unknown; to?: unknown } | undefined;
  if (
    (first.name === PACIFIC_WEEKDAYS || first.name === PACIFIC_CUSTOM) &&
    typeof timing?.from === "string" &&
    typeof timing.to === "string"
  ) {
    const local = (value: string) =>
      `${String((Number(value.slice(0, 2)) + 23) % 24).padStart(2, "0")}${value.slice(2)}`;
    const days = first.days as Record<string, boolean> | undefined;
    const selected = WEEKDAYS.filter((_, index) => days?.[String(index)]);
    return `${selected.join(",") === "Mon,Tue,Wed,Thu,Fri" ? "Weekdays" : selected.join(", ")} ${local(timing.from)}-${local(timing.to)} Pacific time`;
  }
  return (
    [
      typeof first.name === "string" ? first.name : null,
      typeof timing?.from === "string" && typeof timing.to === "string"
        ? `${timing.from}-${timing.to}`
        : null,
      typeof first.timezone === "string" ? first.timezone : null,
    ]
      .filter(Boolean)
      .join(" ") || null
  );
}

export function describeSchedule(campaign: Record<string, unknown> | undefined) {
  return providerWindows(campaign).map(describeWindow).filter(Boolean).join(" / ") || null;
}

type SendWindow = { now: true } | { now: false; at: string; local: string };

function nextOpening(first: Record<string, unknown>, now: Date): SendWindow | null {
  const zone = typeof first?.timezone === "string" ? first.timezone : null;
  const timing = first?.timing as { from?: unknown; to?: unknown } | undefined;
  const from = clockMinutes(timing?.from);
  const to = clockMinutes(timing?.to);
  const days = first?.days as Record<string, unknown> | undefined;
  if (!zone || from === null || to === null || !days) return null;
  let clock: ReturnType<typeof wallClock>;
  try {
    clock = wallClock(now, zone);
  } catch {
    return null;
  }
  const open = (day: number) => days[String(day)] === true;
  if (open(clock.day) && clock.minutes >= from && clock.minutes < to) return { now: true };
  for (let ahead = 0; ahead <= 7; ahead++) {
    // The window's start on that day, corrected once for a daylight-saving change in between.
    let start = new Date(now.getTime() + ((from - clock.minutes) * 60 + ahead * 86_400) * 1000);
    const drift = wallClock(start, zone).minutes - from;
    if (drift) start = new Date(start.getTime() - drift * 60_000);
    start = new Date(Math.floor(start.getTime() / 60_000) * 60_000);
    const day = wallClock(start, zone).day;
    if (start > now && open(day)) {
      // Pacific hours are stored one hour ahead in Mountain time (see PACIFIC_WEEKDAYS).
      const pacific = first?.name === PACIFIC_WEEKDAYS || first?.name === PACIFIC_CUSTOM;
      const shownFrom = pacific ? from - 60 : from;
      const time = `${String(Math.floor(shownFrom / 60)).padStart(2, "0")}:${String(shownFrom % 60).padStart(2, "0")}`;
      const date = start.toLocaleDateString("en-US", {
        timeZone: zone,
        month: "short",
        day: "numeric",
      });
      return {
        now: false,
        at: start.toISOString(),
        local: `${WEEKDAYS[day]} ${date} ${time} ${pacific ? "Pacific time" : zone}`,
      };
    }
  }
  return null;
}

/** The first time any of the campaign's provider windows allows a queued email. */
export function nextSendWindow(
  campaign: Record<string, unknown> | undefined,
  now = new Date(),
): SendWindow | null {
  let next: Extract<SendWindow, { now: false }> | null = null;
  for (const window of providerWindows(campaign)) {
    const opening = nextOpening(window, now);
    if (opening?.now) return opening;
    if (opening && (!next || opening.at < next.at)) next = opening;
  }
  return next;
}
