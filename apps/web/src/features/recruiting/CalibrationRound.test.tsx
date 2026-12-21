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

vi.mock("../../shared/rpc", () => ({
  rpc: { recruiting: { listCandidates: vi.fn(async () => ({ items: [] })) } },
}));

import { readCardDraft } from "../../shared/composer-draft";
import { CalibrationRoundView } from "./CalibrationRound";
import { reviewFeedbackText } from "./FirstTenReview";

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

async function mount(
  value: RecruitingCalibrationRound,
  groupId?: string,
  above?: { searchDone: boolean },
  roleCalibrated?: boolean,
) {
  const onSendFeedback = vi.fn(async (_text: string) => true);
  const onApprove = vi.fn(async () => undefined);
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <CalibrationRoundView roleId="role-1" groupId={groupId} published={Boolean(groupId)} round={value} onSendFeedback={onSendFeedback} onApprove={onApprove} compact={Boolean(above)} searchDone={above?.searchDone} roleCalibrated={roleCalibrated} />,
    ),
  );
  return { onSendFeedback, onApprove };
}

const button = (label: string) =>
  [...container!.querySelectorAll("button")].find(
    (item) => item.getAttribute("aria-label") === label || item.textContent === label,
  )!;

it("offers optional feedback and accepts the round before sending a skip without asking for more people", async () => {
  const { onApprove, onSendFeedback } = await mount(round());
  expect(container!.querySelector("h2")!.textContent).toBe("Candidates (10)");
  expect(container!.textContent).toContain("Review is optional.");
  expect(button("Start review")).toBeDefined();
  expect(container!.querySelector('button[aria-label^="Good example"]')).toBeNull();
  await act(async () => button("Skip all").click());
  expect(onApprove).toHaveBeenCalledTimes(1);
  expect(onSendFeedback).toHaveBeenCalledWith("Skip the review of these people.");
  expect(onApprove.mock.invocationCallOrder[0]!).toBeLessThan(onSendFeedback.mock.invocationCallOrder[0]!);
  expect(button("Skip all")).toBeUndefined();
  expect(container!.textContent).toContain("Feedback sent");
});

it.each([
  { stopped: false, remaining: 0, prompt: "Target met. See all matches in Results." },
  { stopped: true, remaining: 3, prompt: "Search paused." },
  { stopped: false, remaining: 3, prompt: "Your feedback helps refine the search." },
])("offers optional review for a search with stopped=$stopped and remaining=$remaining", async ({ stopped, remaining, prompt }) => {
  const { onSendFeedback } = await mount({
    ...round(),
    progress: { requestId: "search", target: 13, counted: 10, remaining, stopped, verifiedAwaitingPresentation: 3 - remaining },
  });
  expect(container!.textContent).toContain(prompt);
  expect(container!.textContent).toContain("Review is optional.");
  expect(button("Start review")).toBeDefined();
  await act(async () => button("Skip all").click());
  expect(onSendFeedback).toHaveBeenCalledWith("Skip the review of these people.");
});

it("shows an accepted round without review controls", async () => {
  await mount(round("2026-10-23T17:00:00.000Z"));
  expect(container!.querySelector("h2")!.textContent).toBe("Candidates");
  expect(button("Start review")).toBeUndefined();
  expect(container!.querySelectorAll("a")).toHaveLength(10);
});

it("drops the review prompt from an earlier list once the review was skipped on a later one", async () => {
  // PM 12-15 (QA15C): round 1 (9 people) stayed "Review these 9" after Skip all accepted round 2.
  await mount(round(), "role-group", undefined, true);
  expect(container!.querySelector("h2")!.textContent).toBe("Candidates");
  expect(button("Start review")).toBeUndefined();
  expect(button("Skip all")).toBeUndefined();
});

it("presents a later round of a calibrated role as a plain list", async () => {
  const value = { ...round(), expansionAuthorized: true };
  value.candidates[2] = { ...value.candidates[2]!, recruiterVerdict: "not_fit" as const };
  await mount(value);
  expect(container!.querySelector("h2")!.textContent).toBe("Candidates");
  expect(button("Skip all")).toBeUndefined();
  expect([...container!.querySelectorAll("li")][2]!.textContent).toContain("Not a fit");
});

it("writes the review as one message, leaving skipped and unmarked people out", () => {
  const value = round();
  expect(
    reviewFeedbackText(
      value.candidates,
      {
        "person-1": { mark: "good" },
        "person-4": { mark: "not_fit", reason: " Too retail " },
        "person-5": { mark: "skip" },
      },
      { heading: "My review:", unnamed: "Unnamed" },
    ),
  ).toBe(
    "My review:\n👍 Person 1 (https://www.linkedin.com/in/person-1)\n👎 Person 4 (https://www.linkedin.com/in/person-4): Too retail",
  );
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
  expect(button("Start review")).toBeUndefined();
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
  expect(container!.textContent).not.toContain("37 profiles read");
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

it("opens the role's exact profile with no review controls after an earlier published round was accepted", async () => {
  const value = round("2026-10-23T17:00:00.000Z");
  await mount(value, "role-group");
  const link = container!.querySelector("a")!;
  expect(link.pathname).toBe("/app/g/role-group");
  expect(new URL(link.href).searchParams.get("detail")).toBe(
    "contact.sourced:person-0",
  );
  expect(container!.textContent).not.toContain("Skip all");
});

it("shows an interactive table from the first batch of a large request", async () => {
  await mount({ ...round(), requestTable: true }, "role-group");
  const table = container!.querySelector("table")!;
  expect(table.querySelectorAll("tbody tr")).toHaveLength(10);
  expect(table.querySelectorAll("tbody a")).toHaveLength(10);
  expect(container!.querySelector('[aria-label^="Good example"]')).toBeNull();
});

it("above the table shows only the review prompt and opens the review once the first search is done", async () => {
  sessionStorage.clear();
  await mount(round(), "role-group", { searchDone: false });
  expect(container!.querySelector("h2")).toBeNull();
  expect(container!.querySelectorAll("a")).toHaveLength(0);
  expect(button("Start review")).toBeDefined();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  container!.remove();
  await mount(round(), "role-group", { searchDone: true });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(sessionStorage.getItem("firstTenReview:role-1:2")).toBe("1");
});

it("reviews the first ten by keyboard and sends the same message as the buttons", async () => {
  const value = round();
  value.candidates = value.candidates.slice(0, 3);
  const { onSendFeedback } = await mount(value);
  await act(async () => button("Start review").click());
  const dialog = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!;
  const press = async (key: string, target: HTMLElement = dialog, init: KeyboardEventInit = {}) =>
    act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    });
  await press("g");
  await press("k");
  await press("j");
  await press("r");
  const reason = document.activeElement as HTMLInputElement;
  expect(reason.getAttribute("aria-label")).toBe("Why: Person 1");
  await press("n", reason);
  expect(dialog.textContent).toContain("1 of 3 reviewed");
  await press("Escape", reason);
  expect(document.activeElement).not.toBe(reason);
  expect(dialog.isConnected).toBe(true);
  await press("n");
  await press("s");
  expect(dialog.textContent).toContain("3 of 3 reviewed");
  onSendFeedback.mockResolvedValueOnce(false);
  await press("Enter", dialog, { ctrlKey: true });
  expect(readCardDraft("review:role-1:2", null)).toMatchObject({
    marks: { "person-0": { mark: "good" }, "person-1": { mark: "not_fit" } },
  });
  await press("Enter", dialog, { ctrlKey: true });
  expect(readCardDraft("review:role-1:2", null)).toBeNull();
  expect(onSendFeedback).toHaveBeenCalledWith(
    "My review of these people:\n👍 Person 0 (https://www.linkedin.com/in/person-0)\n👎 Person 1 (https://www.linkedin.com/in/person-1)",
    { roleId: "role-1", candidateKeys: ["person-0", "person-1"] },
  );
});
