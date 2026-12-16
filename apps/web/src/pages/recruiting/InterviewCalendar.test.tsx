// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { InterviewCalendar } from "./InterviewCalendar";
import type { InterviewCalendarEvent } from "./interviewCalendarModel";

const now = new Date("2026-10-21T12:00:00Z");
const source = (extra: Partial<InterviewCalendarEvent> = {}): InterviewCalendarEvent => ({
  id: "interview",
  kind: "event",
  title: "Synthetic candidate discussion",
  start: "2026-10-21T09:00:00Z",
  end: "2026-10-21T10:00:00Z",
  timeZone: "America/New_York",
  status: "booked",
  location: "Video room",
  attendees: ["candidate@example.test"],
  url: "https://calendar.example.test/event",
  ...extra,
});
let element: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const mount = (
  events: InterviewCalendarEvent[],
  props: Partial<Parameters<typeof InterviewCalendar>[0]> = {},
) =>
  act(async () =>
    root.render(<InterviewCalendar events={events} timeZone="UTC" now={now} {...props} />),
  );
const button = (label: string) =>
  [...element.querySelectorAll("button")].find(
    (node) => node.getAttribute("aria-label") === label || node.textContent === label,
  )!;
const change = async (label: string, value: string) => {
  if (label === "Event status") {
    await act(async () => button("Event status").click());
    const all = document.querySelector<HTMLInputElement>('input[aria-label="All statuses"]')!;
    if (all.checked) await act(async () => all.click());
    else {
      await act(async () => all.click());
      await act(async () => all.click());
    }
    const labels: Record<string, string> = { booked: "Booked", cancelled: "Cancelled" };
    const target = value === "missing" ? "Status not recorded" : (labels[value.slice(2)] ?? value.slice(2));
    await act(async () =>
      document.querySelector<HTMLInputElement>(`input[aria-label="${target}"]`)!.click(),
    );
    await act(async () => button("Event status").click());
    return;
  }
  await act(async () => {
    const select = element.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

it("renders only source events and opens their time, attendee, status and location context", async () => {
  await mount([source()]);
  const trigger = element.querySelector<HTMLButtonElement>('[data-event-id="interview"]')!;
  expect(trigger.textContent).toContain("09:00–10:00");
  await act(async () => trigger.click());
  const details = element.querySelector('aside[aria-label="Event details"]')!;
  expect(details.textContent).toContain("candidate@example.test");
  expect(details.textContent).toContain("Video room");
  expect(details.textContent).toContain("Booked");
  expect(details.textContent).toContain("America/New_York");
  expect(details.querySelector("a")?.href).toBe("https://calendar.example.test/event");
  await act(async () => button("Close event details").click());
  expect(document.activeElement).toBe(trigger);
});
it("filters by exact source status and keeps availability visibly distinct", async () => {
  await mount([
    source(),
    source({ id: "available", kind: "availability", title: "Open slot", status: null }),
    source({ id: "cancelled", status: "cancelled" }),
  ]);
  expect(element.querySelector('[data-event-id="available"]')?.textContent).toContain(
    "Available time",
  );
  await change("Event status", "s:booked");
  expect(element.querySelectorAll("[data-event-id]")).toHaveLength(1);
  await change("Event status", "missing");
  expect(element.querySelectorAll("[data-event-id]")).toHaveLength(1);
  expect(element.querySelector("[data-event-id]")?.getAttribute("data-event-id")).toBe("available");
});
it("navigates weeks and Today without modifying source records", async () => {
  await mount([source()]);
  await act(async () => button("Next five days").click());
  expect(element.querySelector("[data-event-id]")).toBeNull();
  expect(element.textContent).toContain("No timed events in this date range.");
  await act(async () => button("Previous five days").click());
  expect(element.querySelector("[data-event-id]")).not.toBeNull();
  await act(async () => button("Previous five days").click());
  await act(async () => button("Today").click());
  expect(element.querySelector("[data-event-id]")).not.toBeNull();
});
it("names the actual display timezone and converts the same event when it changes", async () => {
  await mount([source()]);
  await change("Display timezone", "America/New_York");
  expect(element.querySelector('[data-event-id="interview"]')?.textContent).toContain(
    "05:00–06:00",
  );
  expect(
    element.querySelector<HTMLSelectElement>('select[aria-label="Display timezone"]')?.value,
  ).toBe("America/New_York");
});
it("provides roving keyboard day navigation for the compact view", async () => {
  await mount([source()]);
  const days = [
    ...element.querySelectorAll<HTMLButtonElement>('fieldset[aria-label="Choose day"] button'),
  ];
  expect(days[0]?.tabIndex).toBe(0);
  await act(async () =>
    days[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
  );
  expect(days[1]?.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(days[1]);
  await act(async () =>
    days[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })),
  );
  expect(document.activeElement).toBe(days[0]);
  await act(async () =>
    days[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
  );
  expect(document.activeElement).toBe(days[4]);
});
it("keeps unknown duration and invalid source times visible without inventing a block length", async () => {
  await mount([
    source({ end: null }),
    source({ id: "bad", title: "Undated record", start: "invalid", end: null }),
    source({ id: "date-only", title: "Date-only record", start: "2026-10-21", end: "2026-10-22" }),
  ]);
  const marker = element.querySelector<HTMLElement>('[data-event-id="interview"]')!;
  expect(marker.style.height).toBe("");
  expect(marker.textContent).toContain("End not recorded");
  expect(element.querySelector('[data-event-id="bad"]')).toBeNull();
  expect(element.textContent).toContain("Start time unavailable");
  expect(element.textContent).toContain("Date only; time not supplied");
  await act(async () => button("Undated record").click());
  expect(element.querySelector("aside")?.textContent).toContain("invalid");
});
it("clears selected details when an asynchronous source update removes the record", async () => {
  await mount([source()]);
  await act(async () => element.querySelector<HTMLButtonElement>("[data-event-id]")!.click());
  expect(element.querySelector('aside[aria-label="Event details"]')).not.toBeNull();
  await mount([]);
  expect(element.querySelector('aside[aria-label="Event details"]')).toBeNull();
  expect(element.querySelector('aside[aria-label="Saved calendar events"]')).not.toBeNull();
});
it("keeps a source-event rail visible and restores focus after inspecting a saved event", async () => {
  await mount([
    source(),
    source({ id: "future", title: "Next five days", start: "2026-10-28T10:00:00Z", end: null }),
  ]);
  const rail = element.querySelector('aside[aria-label="Saved calendar events"]')!;
  expect(rail.textContent).toContain("Synthetic candidate discussion");
  expect(rail.textContent).not.toContain("Next five days");
  expect(rail.textContent).toContain("All activity");
  await act(async () => rail.querySelector<HTMLButtonElement>("button")!.click());
  expect(element.querySelector('aside[aria-label="Event details"]')?.textContent).toContain(
    "Synthetic candidate discussion",
  );
  await act(async () => button("Close event details").click());
  expect(document.activeElement?.getAttribute("data-saved-event-id")).toBe("interview");
});
it("shows empty-week guidance inside the calendar before its scrolling hours", async () => {
  await mount([]);
  const guidance = element.querySelector('[data-testid="calendar-empty-guidance"]')!;
  const hours = element.querySelector('[data-testid="calendar-hours"]')!;
  expect(guidance.parentElement).toBe(hours.parentElement);
  expect(guidance.compareDocumentPosition(hours) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(guidance.textContent).toContain("Empty space does not confirm availability.");
  expect(element.querySelector('aside[aria-label="Saved calendar events"]')).not.toBeNull();
});
it("places the current-time line on the actual day and minute in the selected timezone", async () => {
  await mount([source()], { now: new Date("2026-10-21T02:30:00Z") });
  let line = element.querySelector<HTMLElement>('[data-testid="calendar-current-time"]')!;
  expect(line.style.top).toBe("120px");
  expect(line.closest("section")?.getAttribute("aria-label")).toContain("Wednesday");
  await change("Display timezone", "America/New_York");
  line = element.querySelector<HTMLElement>('[data-testid="calendar-current-time"]')!;
  expect(line.style.top).toBe("1080px");
  expect(line.closest("section")?.getAttribute("aria-label")).toContain("Tuesday");
  expect(line.textContent).toContain("22:30");
  await act(async () => button("Next five days").click());
  expect(element.querySelector('[data-testid="calendar-current-time"]')).toBeNull();
});
it("resets a status filter that is absent after an asynchronous source update", async () => {
  await mount([source()]);
  await change("Event status", "s:booked");
  await mount([source({ status: "cancelled" })]);
  expect(button("Event status").textContent).toBe("All statuses");
  expect(element.querySelectorAll("[data-event-id]")).toHaveLength(1);
});
it("advances the actual current-time line each minute when no fixture clock is supplied", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-10-21T08:00:00Z"));
  await mount([source()], { now: undefined });
  const line = () => element.querySelector('[data-testid="calendar-current-time"]');
  expect(line()?.textContent).toContain("08:00");
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(line()?.textContent).toContain("08:01");
  expect(line()?.querySelector("time")?.dateTime).toBe("2026-10-21T08:01:00.000Z");
});
it("keeps the selected compact day visible on open, keyboard navigation and week change without scrolling ancestors", async () => {
  const pageScroll = vi.spyOn(window, "scrollTo");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.getAttribute("aria-label") === "Choose day") return new DOMRect(0, 500, 340, 32);
    if (this.parentElement?.getAttribute("aria-label") === "Choose day") {
      const index = [...this.parentElement.children].indexOf(this);
      return new DOMRect(index * 100 - this.parentElement.scrollLeft, 500, 80, 32);
    }
    return new DOMRect();
  });
  await mount([source()], { now: new Date("2026-10-23T12:00:00Z") });
  const selector = element.querySelector<HTMLElement>('fieldset[aria-label="Choose day"]')!;
  expect(selector.scrollLeft).toBe(0);
  selector.scrollTop = 27;
  const days = [...selector.querySelectorAll("button")];
  const focus = vi.spyOn(days[4]!, "focus");
  await act(async () =>
    days[4]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
  );
  expect(selector.scrollLeft).toBe(140);
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  selector.scrollLeft = 0;
  await act(async () => button("Next five days").click());
  expect(selector.scrollLeft).toBe(140);
  expect(selector.scrollTop).toBe(27);
  expect(pageScroll).not.toHaveBeenCalled();
});

it("shows five consecutive days including weekends and moves the exact date range with native date input", async () => {
  await mount([], { initialDate: new Date("2026-10-31T12:00:00Z") });
  const days = [...element.querySelectorAll('fieldset[aria-label="Choose day"] button')];
  expect(days).toHaveLength(5);
  expect(days[0]?.textContent).toContain("Sat, Oct 31");
  expect(days[4]?.textContent).toContain("Wed, Nov 4");
  const date = element.querySelector<HTMLInputElement>('input[aria-label="Calendar start date"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      date,
      "2026-10-21",
    );
    date.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(element.querySelector('fieldset[aria-label="Choose day"] button')?.textContent).toContain(
    "Wed, Oct 21",
  );
  expect(date.value).toBe("2026-10-21");
});

it("combines actual status selections without turning availability into a confirmed interview", async () => {
  await mount([
    source(),
    source({ id: "cancelled", status: "cancelled" }),
    source({ id: "available", kind: "availability", status: null }),
  ]);
  await change("Event status", "s:booked");
  await act(async () => button("Event status").click());
  await act(async () =>
    document.querySelector<HTMLInputElement>('input[aria-label="Cancelled"]')!.click(),
  );
  expect(element.querySelectorAll("[data-event-id]")).toHaveLength(2);
  expect(element.querySelector('[data-event-id="available"]')).toBeNull();
});

it("returns to today after selecting a later day in the current window", async () => {
  await mount([source()]);
  const days = [
    ...element.querySelectorAll<HTMLButtonElement>('fieldset[aria-label="Choose day"] button'),
  ];
  expect(button("Today").disabled).toBe(true);
  await act(async () => days[1]!.click());
  expect(button("Today").disabled).toBe(false);
  await act(async () => button("Today").click());
  expect(days[0]!.getAttribute("aria-pressed")).toBe("true");
  expect(button("Today").disabled).toBe(true);
});

it("opens the linked source event with its actual guest response even outside the current week", async () => {
  const id = "calendar-b:provider-event";
  const tracked = source({
    id,
    start: "2026-12-02T09:00:00Z",
    end: "2026-12-02T09:30:00Z",
    attendeeResponses: [{ email: "candidate@example.test", status: "tentative" }],
  });
  await mount([source({ id: "calendar-a:provider-event" }), tracked], { initialEventId: id });
  const details = element.querySelector('[data-selected-event-id="calendar-b:provider-event"]');
  expect(details?.textContent).toContain("Tentatively accepted");
  expect(details?.querySelector("time")?.dateTime).toBe(tracked.start);
});

it("shows only the current confirmed Meet in both views and removes it on cancellation", async () => {
  const { InterviewSchedule } = await import("./InterviewSchedule");
  const first = "https://meet.google.com/abc-defg-hij";
  const next = "https://meet.google.com/klm-nopq-rst";
  const render = async (conferenceUrl: string, status: InterviewCalendarEvent["status"] = "booked") => {
    const event = source({
      start: "2026-10-21T12:30:00Z",
      end: "2026-10-21T13:00:00Z",
      status,
      conferenceUrl,
    });
    await act(async () =>
      root.render(
        <>
          <InterviewSchedule events={[event]} now={now} timeZone="UTC" />
          <InterviewCalendar events={[event]} now={now} timeZone="UTC" initialEventId={event.id} />
        </>,
      ),
    );
    const links = [...element.querySelectorAll("a")].map((link) => link.href);
    expect(links.filter((url) => url === event.url)).toHaveLength(2);
    return links.filter((url) => url !== event.url);
  };
  expect(await render(first, "pending")).toEqual([]);
  expect(await render(first)).toEqual([first, first]);
  expect(await render(next)).toEqual([next, next]);
  expect(await render(next, "cancelled")).toEqual([]);
  for (const invalid of [
    "https://meet.example.test/abc-defg-hij",
    "https://meet.google.com.attacker.test/abc-defg-hij",
    "https://user@meet.google.com/abc-defg-hij",
    "http://meet.google.com/abc-defg-hij",
    "https://meet.google.com/not-a-code",
  ]) {
    expect(await render(invalid)).toEqual([]);
  }
});

it("lists upcoming interviews soonest first, keeps one under way upcoming and past newest first", async () => {
  const { InterviewSchedule } = await import("./InterviewSchedule");
  const open = vi.fn();
  const events = [
    source({ id: "past-old", title: "Old", start: "2026-10-01T09:00:00Z", end: "2026-10-01T09:30:00Z" }),
    source({ id: "later", title: "Later", start: "2026-10-23T09:00:00Z", end: "2026-10-23T09:30:00Z", candidateKey: "linkedin:later" }),
    source({ id: "now", title: "Under way", start: "2026-10-21T11:45:00Z", end: "2026-10-21T12:15:00Z", status: "rescheduled" }),
    source({ id: "past-new", title: "Recent", start: "2026-10-20T09:00:00Z", end: "2026-10-20T09:30:00Z", status: "cancelled" }),
  ];
  await act(async () =>
    root.render(<InterviewSchedule events={events} now={now} timeZone="UTC" onOpenCandidate={open} />),
  );
  const titles = (label: string) =>
    [...element.querySelectorAll(`ul[aria-label="${label}"] li p.font-medium`)].map((node) => node.textContent);
  expect(titles("Upcoming interviews")).toEqual(["Under way", "Later"]);
  expect(titles("Past interviews")).toEqual(["Recent", "Old"]);
  expect(element.textContent).toContain("Rescheduled");
  expect(element.textContent).toContain("Cancelled");
  // Only the row with a saved candidate offers the link.
  const links = [...element.querySelectorAll("button")].filter((node) => node.textContent === "Open candidate");
  expect(links).toHaveLength(1);
  await act(async () => links[0]!.click());
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "later" }));
});

it("sends a move or cancel of an upcoming interview to the role as the recruiter's request", async () => {
  const { InterviewSchedule } = await import("./InterviewSchedule");
  const request = vi.fn();
  const events = [
    source({ id: "past", title: "Past", start: "2026-10-01T09:00:00Z", end: "2026-10-01T09:30:00Z" }),
    source({ id: "later", title: "Later", start: "2026-10-23T09:00:00Z", end: "2026-10-23T09:30:00Z" }),
    source({ id: "off", title: "Off", start: "2026-10-24T09:00:00Z", end: "2026-10-24T09:30:00Z", status: "cancelled" }),
  ];
  await act(async () =>
    root.render(<InterviewSchedule events={events} now={now} timeZone="UTC" onRequest={request} />),
  );
  // Only the interview still ahead and not cancelled can be changed.
  expect([...element.querySelectorAll("button")].filter((node) => node.textContent === "Change time")).toHaveLength(1);
  await act(async () => button("Change time").click());
  const input = element.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, "2026-10-26T15:00");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Ask to move").click());
  expect(request).toHaveBeenLastCalledWith(
    expect.stringMatching(/^Move the interview "Later" with candidate@example\.test from .+ to .+, keeping its 30 minutes\. Update the existing calendar event/),
  );
  await act(async () => button("Cancel interview").click());
  await act(async () => button("Ask to cancel").click());
  expect(request).toHaveBeenLastCalledWith(
    expect.stringMatching(/^Cancel the interview "Later" with candidate@example\.test on .+\. Delete the existing calendar event/),
  );
});

it("numbers each candidate's rounds and asks for the outcome of an ended interview", async () => {
  const { InterviewSchedule } = await import("./InterviewSchedule");
  const record = vi.fn(async () => undefined);
  const events = [
    source({ id: "r1", title: "Screen", start: "2026-10-01T09:00:00Z", end: "2026-10-01T09:30:00Z", candidateKey: "sourced:a" }),
    source({ id: "off", title: "Off", start: "2026-10-05T09:00:00Z", end: "2026-10-05T09:30:00Z", candidateKey: "sourced:a", status: "cancelled" }),
    source({ id: "r2", title: "Onsite", start: "2026-10-20T09:00:00Z", end: "2026-10-20T10:00:00Z", candidateKey: "sourced:a" }),
    source({ id: "r3", title: "Final", start: "2026-10-23T09:00:00Z", end: "2026-10-23T10:00:00Z", candidateKey: "sourced:a" }),
  ];
  const outcomes = new Map([
    [
      "role-1:r1",
      {
        roleId: "role-1",
        eventId: "r1",
        candidateKey: "sourced:a",
        round: 1,
        outcome: "advance" as const,
        feedback: "Clear communicator",
        nextStep: "Onsite with the team",
        recordedBy: "recruiter" as const,
        recordedAt: "2026-10-01T10:00:00Z",
      },
    ],
  ]);
  await act(async () =>
    root.render(
      <InterviewSchedule
        events={events}
        now={now}
        timeZone="UTC"
        roleId="role-1"
        outcomes={outcomes}
        onRecordOutcome={record}
      />,
    ),
  );
  const rowText = (title: string) =>
    [...element.querySelectorAll("li")].find((node) => node.querySelector("p.font-medium")?.textContent === title)!
      .textContent;
  // The cancelled interview is not a round; the next one is round 2.
  expect(rowText("Screen")).toContain("Round 1");
  expect(rowText("Screen")).toContain("Next round");
  expect(rowText("Screen")).toContain("Next step: Onsite with the team");
  expect(rowText("Off")).not.toContain("Round");
  expect(rowText("Onsite")).toContain("Round 2");
  expect(rowText("Onsite")).toContain("Feedback needed");
  // Upcoming interviews have a round but nothing to record yet.
  expect(rowText("Final")).toContain("Round 3");
  expect(rowText("Final")).not.toContain("Feedback needed");
  expect([...element.querySelectorAll("button")].filter((node) => node.textContent === "Record outcome")).toHaveLength(1);
  await act(async () => button("Record outcome").click());
  const select = element.querySelector<HTMLSelectElement>('select[aria-label="Outcome"]')!;
  const textarea = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Feedback"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "pass");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Not senior enough");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Save").click());
  expect(record).toHaveBeenCalledWith({
    roleId: "role-1",
    eventId: "r2",
    outcome: "pass",
    feedback: "Not senior enough",
  });
});
