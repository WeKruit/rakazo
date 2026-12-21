import "../../shared/query.test-support";
// @vitest-environment jsdom
import type { RecruitingRequestProgress } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const roleCandidates = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({ rpc: { recruiting: { roleCandidates } } }));
vi.mock("../../shared/read-retry", () => ({
  retryTransientRead: <T,>(read: () => Promise<T>) => read(),
}));
vi.mock("../../shared/components/ai/primitives", () => ({
  Shimmer: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { appContract } from "@rakazo/contracts";
import { publishRecruitingChange } from "../../shared/recruiting-changes";
import { LiveSearchTable } from "./LiveSearchTable";

const progress = (counted: number) =>
  ({
    counted,
    remaining: 50 - counted,
    stopped: false,
    activeSearchRunId: "run",
  }) as RecruitingRequestProgress;
const row = (key: string, tier?: string) => ({
  key,
  name: `Person ${key}`,
  title: "Backend Engineer",
  location: "Shanghai",
  sourced: tier ? { tier } : {},
});

it("shows found people with their profile fields at once, the grade when given, and re-reads on the refresh, not on each count", async () => {
  roleCandidates.mockResolvedValueOnce({ items: [row("a", "Strong"), row("b")] });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<LiveSearchTable threadId="t1" groupId="g1" progress={progress(1)} />);
  });
  const cells = () => [...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent);
  expect(cells()).toEqual([
    "Person aBackend EngineerShanghaiStrong",
    "Person bBackend EngineerShanghaiGrading",
  ]);
  expect(roleCandidates).toHaveBeenCalledWith(
    { groupId: "g1", threadId: "t1", sort: "recent", limit: 50 },
    { context: { readPriority: "page" } },
  );
  // Round Z 12-10: without the group the read was refused (HTTP 400) on every call since 12-08.
  expect(() => appContract.recruiting.roleCandidates["~orpc"].inputSchema!.parse(roleCandidates.mock.calls[0]![0])).not.toThrow();

  roleCandidates.mockResolvedValueOnce({
    items: [row("c"), row("a", "Strong"), row("b", "Partial")],
  });
  await act(async () => {
    root.render(<LiveSearchTable threadId="t1" groupId="g1" progress={progress(2)} />);
  });
  expect(roleCandidates).toHaveBeenCalledTimes(1);
  await act(async () => {
    root.render(
      <LiveSearchTable threadId="t1" groupId="g1" progress={progress(2)} refreshSignal={1} />,
    );
  });
  expect(cells()).toHaveLength(3);
  expect(cells()[2]).toContain("Partial");
  act(() => root.unmount());
});

it("shows the opening search's people, still being graded, before the role has saved its request", async () => {
  roleCandidates.mockResolvedValueOnce({
    items: [row("a"), row("old", "Strong"), { ...row("contact"), sourced: { discovered: false } }],
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<LiveSearchTable threadId="t2" groupId="g2" />);
  });
  expect([...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent)).toEqual([
    "Person aBackend EngineerShanghaiGrading",
  ]);
  act(() => root.unmount());
});

it("reads and shows each person the stream names as saved, without re-reading the list", async () => {
  // User 12-10: each person the backend saves streams to the page; the table read just them.
  vi.useFakeTimers();
  try {
    roleCandidates.mockResolvedValueOnce({ items: [row("a", "Strong")] });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(<LiveSearchTable threadId="t3" groupId="g3" progress={progress(1)} />);
    });
    roleCandidates.mockClear();
    roleCandidates.mockResolvedValueOnce({ items: [row("b")] });
    await act(async () => {
      publishRecruitingChange({ roleId: "role", candidateKey: "b" });
      publishRecruitingChange({ roleId: "role", candidateKey: "b" });
      publishRecruitingChange({ roleId: null });
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(roleCandidates).toHaveBeenCalledTimes(1);
    expect(roleCandidates).toHaveBeenCalledWith(
      { groupId: "g3", threadId: "t3", sort: "recent", limit: 1, candidateKeys: ["b"] },
      { context: { readPriority: "page" } },
    );
    expect(() => appContract.recruiting.roleCandidates["~orpc"].inputSchema!.parse(roleCandidates.mock.calls[0]![0])).not.toThrow();
    expect([...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent)).toEqual([
      "Person bBackend EngineerShanghaiGrading",
      "Person aBackend EngineerShanghaiStrong",
    ]);
    act(() => root.unmount());
  } finally {
    vi.useRealTimers();
  }
});

it("shows a streamed person of the conversation's role while its first read is still waiting", async () => {
  // Round AF 12-10: at six plays the first read waited ~15 s for a browser slot, and the role was
  // known only from that read, so streamed people waited with it.
  roleCandidates.mockReturnValue(new Promise(() => {}));
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<LiveSearchTable threadId="t5" groupId="g5" roleId="r5" />);
  });
  await act(async () => {
    publishRecruitingChange({ roleId: "r5", candidateKey: "c", person: { name: "Cy Early", title: "SRE", location: "Austin" } });
  });
  expect([...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent)).toEqual([
    "Cy EarlySREAustinGrading",
  ]);
  roleCandidates.mockReset();
  act(() => root.unmount());
});

it("shows a saved person from the stream's own fields before any read returns", async () => {
  // Round AD 12-10: a one-person read took 3.5-5.8 s under load; the frame carries the row.
  roleCandidates.mockResolvedValueOnce({ roleId: "r4", items: [row("a", "Strong")] });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<LiveSearchTable threadId="t4" groupId="g4" progress={progress(1)} />);
  });
  roleCandidates.mockReturnValue(new Promise(() => {}));
  await act(async () => {
    publishRecruitingChange({ roleId: "other", candidateKey: "x", person: { name: "Elsewhere" } });
    publishRecruitingChange({
      roleId: "r4",
      candidateKey: "b",
      person: { name: "Bea Stream", title: "Staff Engineer", location: "Oakland" },
    });
  });
  expect([...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent)).toEqual([
    "Bea StreamStaff EngineerOaklandGrading",
    "Person aBackend EngineerShanghaiStrong",
  ]);
  await act(async () => {
    publishRecruitingChange({ roleId: "r4", candidateKey: "b", person: { grade: "Promising" } });
  });
  expect(container.querySelector("tbody tr")?.textContent).toBe("Bea StreamStaff EngineerOaklandPromising");
  roleCandidates.mockReset();
  act(() => root.unmount());
});

it("lists people who do not meet the current hard requirements last, keeping arrival order otherwise", async () => {
  // PM prod 12-15: the newest Uncertain people from each quick search filled the top of the table.
  const graded = (key: string, tier: string, state: string) => ({
    ...row(key, tier),
    sourced: { tier, qualification: { state, reason: "" } },
  });
  roleCandidates.mockResolvedValueOnce({
    items: [graded("u1", "Uncertain", "pending"), row("g"), graded("s1", "Strong", "verified"), graded("u2", "Uncertain", "pending"), graded("p1", "Promising", "verified")],
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<LiveSearchTable threadId="t9" groupId="g9" progress={progress(2)} />);
  });
  expect([...container.querySelectorAll("tbody tr")].map((tr) => tr.getAttribute("data-candidate-key"))).toEqual([
    "g", "s1", "p1", "u1", "u2",
  ]);
  roleCandidates.mockReset();
  act(() => root.unmount());
});
