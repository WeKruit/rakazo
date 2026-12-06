// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import type { RecruitingCalibrationRound } from "@rakazo/contracts";

vi.mock("../../lib/rpc", () => ({ rpc: {} }));

import { CalibrationRoundView } from "./CalibrationRound";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | undefined;
afterEach(() => container?.remove());

const round = (approvedAt: string | null = null): RecruitingCalibrationRound => ({
  round: 2,
  shortlistedCount: 3,
  createdAt: "2026-10-23T16:00:00.000Z",
  approvedAt,
  candidates: Array.from({ length: 10 }, (_, index) => ({
    number: index + 1,
    candidateKey: `person-${index}`,
    name: `Person ${index}`,
    title: "Warehouse operations manager",
    company: `Company ${index}`,
    location: null,
    linkedinUrl: `https://www.linkedin.com/in/person-${index}`,
  })),
});

async function mount(value: RecruitingCalibrationRound, groupId?: string) {
  const onSendFeedback = vi.fn(async (_text: string) => true);
  const onApprove = vi.fn(async (_text: string) => true);
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <CalibrationRoundView groupId={groupId} published={Boolean(groupId)} round={value} onSendFeedback={onSendFeedback} onApprove={onApprove} />,
    ),
  );
  return { onSendFeedback, onApprove };
}

const button = (label: string) =>
  [...container!.querySelectorAll("button")].find(
    (item) => item.getAttribute("aria-label") === label || item.textContent === label,
  )!;

function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

it("sends feedback on a few people and the direction as one message", async () => {
  const { onSendFeedback } = await mount(round());
  const send = button("Send feedback");
  expect(send.disabled).toBe(true);
  await act(async () => button("Good example: Person 1").click());
  await act(async () => button("Not a fit: Person 4").click());
  await act(async () => {
    type(
      container!.querySelector<HTMLInputElement>('input[aria-label="Reason: Person 4"]')!,
      "Too retail",
    );
  });
  await act(async () => {
    type(container!.querySelector("textarea")!, "More cross-dock sites");
  });
  expect(send.disabled).toBe(false);
  await act(async () => send.click());
  expect(onSendFeedback).toHaveBeenCalledTimes(1);
  expect(onSendFeedback.mock.calls[0]![0]).toBe(
    "Feedback on these people:\n👍 Person 1\n👎 Person 4: Too retail\nOverall: More cross-dock sites",
  );
  expect(container!.textContent).toContain("Feedback sent");
});

it("accepts the round with the recruiter's words", async () => {
  const { onApprove, onSendFeedback } = await mount(round());
  await act(async () => button("Looks good, find more").click());
  expect(onApprove).toHaveBeenCalledWith("These people look good. Find more.");
  expect(onSendFeedback).not.toHaveBeenCalled();
});

it("shows an accepted round without feedback controls", async () => {
  await mount(round("2026-10-23T17:00:00.000Z"));
  expect(container!.textContent).toContain("Calibration accepted.");
  expect(container!.querySelector("form")).toBeNull();
  expect(container!.querySelectorAll("a")).toHaveLength(10);
});

it("presents a later round of a calibrated role as candidates, still open to feedback", async () => {
  await mount({ ...round(), expansionAuthorized: true });
  expect(container!.querySelector("h2")!.textContent).toBe("Candidates");
  expect(container!.textContent).toContain("Calibration accepted.");
  expect(button("Looks good, find more")).toBeUndefined();
  expect(button("Send feedback")).toBeDefined();
});

it("marks a person the recruiter already passed on", async () => {
  const value = round();
  value.candidates[3] = { ...value.candidates[3]!, decision: "pass" };
  await mount(value);
  const rows = [...container!.querySelectorAll("li")];
  expect(rows[3]!.textContent).toContain("Passed");
  expect(rows.filter((row) => row.textContent?.includes("Passed"))).toHaveLength(1);
});

it("shows the role shortlist count and a concise status for unverified candidates", async () => {
  const value = round();
  value.progress = { requestId: "first", target: 12, counted: 0, remaining: 12, stopped: false };
  value.candidates[0]!.qualification = { state: "pending", reason: "Japanese fluency" };
  await mount(value);
  expect(container!.textContent).toContain("3 shortlisted candidates");
  expect(container!.textContent).not.toContain("verified");
  expect(container!.textContent).toContain("More evidence needed");
  expect(container!.textContent).not.toContain("Japanese fluency");
  expect(container!.querySelectorAll("a")).toHaveLength(10);
});

it("shows a rejected calibration and prevents approval of the superseded sample", async () => {
  await mount({ ...round(), rejected: true });
  expect(container?.textContent).toContain("A replacement calibration sample was requested.");
  expect(button("Looks good, find more")).toBeUndefined();
  expect(container?.textContent).toContain("Person 0");
});

it("keeps the shortlist count independent of pending publication", async () => {
  const value = round();
  value.progress = {
    requestId: "additional",
    target: 1,
    counted: 0,
    remaining: 0,
    stopped: false,
    searchDelivery: "blocked",
    verifiedAwaitingPresentation: 1,
  };
  await mount(value);
  expect(container!.textContent).toContain("3 shortlisted candidates");
  expect(container!.textContent).not.toContain("Chat update paused");
  expect(container!.textContent).not.toContain("0 shared");
});

it("shows the approved request total separately from actual charges and open reservations", async () => {
  const value = round();
  value.progress = {
    requestId: "additional",
    target: 3,
    counted: 1,
    remaining: 2,
    stopped: false,
    activeSearchRunId: "reserved-search",
    searchBudget: {
      approvedTotalUsd: 2,
      settledUsd: 0.025,
      reservedUsd: 1.97,
      firstStartedAt: "2026-10-23T17:00:00Z",
    },
  };
  await mount(value);
  const text = container!.textContent!.replaceAll("\u00a0", " ");
  expect(text).not.toContain("Spent USD 0.025 · Reserved USD 1.97");
  expect(text).not.toContain("Approved for this request USD 2.00");
  expect(text).not.toContain("You can raise the budget in chat");
});

it("keeps service event counts off the candidate card", async () => {
  const value = round();
  value.progress = {
    requestId: "sources",
    target: 1001,
    remaining: 1000,
    counted: 1,
    stopped: false,
    sourceProgress: { started: true, sources: 37 },
  };
  await mount(value);
  expect(container!.textContent).toContain("3 shortlisted candidates");
  expect(container!.textContent).not.toContain("Source updates received: 37");
});

it("keeps the shortlist count visible when search status is unavailable", async () => {
  const value = round();
  value.progress = {
    requestId: "existing",
    target: 6,
    counted: 2,
    remaining: 4,
    stopped: false,
    searchReadIssue: {
      reason: "access",
      lastStatus: "running",
      lastConfirmedAt: "2026-11-26T12:00:00Z",
      retryAt: "2026-11-26T12:15:00Z",
    },
    sourceProgress: { started: true, sources: 0 },
  };
  await mount(value);
  expect(container!.textContent).toContain("3 shortlisted candidates");
  expect(container!.textContent).not.toContain(
    "Search status unavailable. Service access needs attention.",
  );
  expect(container!.textContent).not.toContain("Search in progress");
});

it("opens the role's exact profile and can send feedback after an earlier published round was accepted", async () => {
  const value = round("2026-10-23T17:00:00.000Z");
  const { onSendFeedback } = await mount(value, "role-group");
  const link = container!.querySelector("a")!;
  expect(link.pathname).toBe("/app/g/role-group");
  expect(new URL(link.href).searchParams.get("detail")).toBe(
    "contact.sourced:person-0",
  );
  await act(async () => button("Not a fit: Person 0").click());
  await act(async () => button("Send feedback").click());
  expect(onSendFeedback.mock.calls[0]?.[0]).toContain(
    "👎 Person 0 (https://www.linkedin.com/in/person-0)",
  );
});

it("shows an interactive table from the first batch of a large request", async () => {
  const { onSendFeedback } = await mount({ ...round(), requestTable: true }, "role-group");
  const table = container!.querySelector("table")!;
  expect(table.querySelectorAll("tbody tr")).toHaveLength(10);
  expect(table.querySelectorAll("tbody a")).toHaveLength(10);
  await act(async () => button("Good example: Person 9").click());
  await act(async () => button("Send feedback").click());
  expect(onSendFeedback.mock.calls[0]?.[0]).toContain("👍 Person 9 (https://www.linkedin.com/in/person-9)");
});
