import "../../shared/query.test-support";
// @vitest-environment jsdom
import type { RecruitingCorrespondence } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const correspondence = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({ rpc: { recruiting: { correspondence } } }));
vi.mock("../../shared/read-retry", () => ({
  retryTransientRead: (read: () => Promise<unknown>) => read(),
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { InterviewTab } from "./InterviewTab";
import { OpenConnectionsContext } from "./shared";

const props = {
  roleId: "role-1",
  spaceId: "space-1",
  conversation: { groupId: "group-1" },
  crmTarget: null,
};
const saved: RecruitingCorrespondence = {
  roleId: "role-1",
  status: "ready",
  checkedAt: "2026-10-21T08:00:00Z",
  connectionChanged: false,
  connections: [],
  emails: [],
  contacts: [],
  partial: false,
  nextCursor: null,
  events: [
    {
      id: "candidate-event",
      kind: "event",
      title: "Synthetic interview",
      start: "2026-10-21T09:00:00Z",
      end: "2026-10-21T10:00:00Z",
      timeZone: "UTC",
      status: "booked",
      attendees: ["candidate@example.test"],
      location: "Video room",
      url: null,
    },
    {
      id: "other-event",
      kind: "event",
      title: "Other candidate",
      start: "2026-10-21T11:00:00Z",
      end: "2026-10-21T12:00:00Z",
      timeZone: "UTC",
      status: "booked",
      attendees: ["other@example.test"],
      location: null,
      url: null,
    },
  ],
};
let element: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-21T08:00:00Z"));
  correspondence.mockResolvedValue(saved);
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const render = (extra: Partial<Parameters<typeof InterviewTab>[0]> = {}) =>
  act(async () => root.render(<InterviewTab {...props} {...extra} />));

it("renders the actual calendar from the existing interview read and preserves candidate filtering", async () => {
  await render({ candidateId: "candidate", candidateEmail: "candidate@example.test" });
  expect(correspondence).toHaveBeenCalledWith({
    limit: 200,
    groupId: "group-1",
    view: "interview",
  });
  // A person's briefing lists their own interviews; the week grid stays on the role page.
  expect(element.querySelector('[data-testid="interview-calendar"]')).toBeNull();
  const calendar = element.querySelector('[data-testid="interview-schedule"]')!;
  expect(calendar.textContent).toContain("Synthetic interview");
  expect(calendar.textContent).not.toContain("Other candidate");
  expect(element.textContent).toContain("Calendar last checked");
  const candidates = element.querySelector('details[aria-label="Candidate interview status"]')!;
  expect(
    calendar.compareDocumentPosition(candidates) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it.each([
  ["not_checked", "No interviews yet. When a candidate replies yes"],
  ["unsupported", "No calendar is connected."],
  ["failed", "Could not load interviews. Try refreshing."],
] as const)("keeps %s distinct from an empty calendar", async (status, message) => {
  correspondence.mockResolvedValue({ ...saved, status, events: [] });
  await render();
  expect(element.textContent).toContain(message);
  expect(element.querySelector('[data-testid="interview-calendar"]')).toBeNull();
  expect(element.textContent).not.toContain("No timed events");
});

it.each(["unsupported", "not_checked"] as const)("offers the calendar connection when none is connected (%s)", async (status) => {
  correspondence.mockResolvedValue({ ...saved, status, events: [], connections: [] });
  const openConnections = vi.fn();
  await act(async () =>
    root.render(
      <OpenConnectionsContext.Provider value={openConnections}>
        <InterviewTab {...props} />
      </OpenConnectionsContext.Provider>,
    ),
  );
  const button = [...element.querySelectorAll("button")].find((b) => b.textContent === "Connect calendar")!;
  await act(async () => button.click());
  expect(openConnections).toHaveBeenCalledOnce();
});

it("shows a checked empty date range without claiming that free slots are available", async () => {
  correspondence.mockResolvedValue({ ...saved, status: "empty", events: [] });
  await render();
  expect(element.querySelector('[data-testid="interview-calendar"]')).not.toBeNull();
  expect(element.textContent).toContain("No timed events in this date range.");
  expect(element.textContent).toContain("Empty space does not confirm availability.");
  expect(element.textContent).not.toContain("Available time");
});

it("preserves partial, changed-connection and access status with saved records", async () => {
  correspondence.mockResolvedValue({
    ...saved,
    partial: true,
    connectionChanged: true,
    connections: [
      {
        name: "Synthetic calendar",
        status: "needs_access",
        checkIssue: { status: "failed", checkedAt: saved.checkedAt },
      },
    ],
  });
  await render();
  expect(element.textContent).toContain("Some interviews could not be shown.");
  expect(element.textContent).toContain("These saved records may be out of date.");
  expect(element.textContent).toContain(
    "Synthetic calendar · Enable for this role · A saved check failed.",
  );
  expect(element.querySelector('[data-event-id="candidate-event"]')).not.toBeNull();
});

it("shows a read failure and ignores a late response for a previous role", async () => {
  let oldResponse!: (value: RecruitingCorrespondence) => void;
  correspondence.mockReturnValueOnce(
    new Promise((resolve) => {
      oldResponse = resolve;
    }),
  );
  await render();
  expect(element.querySelector('[role="status"]')).not.toBeNull();
  correspondence.mockRejectedValueOnce(new Error("read failed"));
  await render({ roleId: "role-2", conversation: { groupId: "group-2" } });
  await act(async () => oldResponse(saved));
  expect(element.textContent).toContain("Could not load interviews. Try refreshing.");
  expect(element.querySelector('[data-event-id="candidate-event"]')).toBeNull();
});

it("shows failed and uncertain replies separately while the event stays booked", async () => {
  const operations: NonNullable<RecruitingCorrespondence["operations"]> = [
    {
      id: "failed-reply",
      kind: "reply",
      outcome: "failed",
      checkedAt: "2026-10-21T08:00:00Z",
      sourceName: "Existing mail",
      sourceId: "mail",
      providerMessageId: "original",
    },
    {
      id: "uncertain-reply",
      kind: "reply",
      outcome: "uncertain",
      checkedAt: "2026-10-21T08:01:00Z",
      sourceName: "Existing mail",
      sourceId: "mail",
      providerMessageId: "another-original",
    },
  ];
  correspondence.mockResolvedValue({ ...saved, operations });
  await render();
  const outcomes = element.querySelector('[aria-label="Reply outcomes"]');
  expect(outcomes?.textContent).toContain("Reply failed");
  expect(outcomes?.textContent).toContain("Reply outcome unknown");
  expect(outcomes?.textContent).toContain("not linked to a specific calendar event");
  expect(outcomes?.textContent).not.toMatch(/original|failed-reply|delivered/i);
  expect(element.querySelector('[data-event-id="candidate-event"]')).not.toBeNull();
  expect(saved.events[0]!.status).toBe("booked");
  await render({ candidateId: "candidate", candidateEmail: "candidate@example.test" });
  expect(element.querySelector('[aria-label="Reply outcomes"]')).toBeNull();
});
