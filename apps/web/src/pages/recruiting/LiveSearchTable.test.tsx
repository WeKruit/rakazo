import "../../lib/query.test-support";
// @vitest-environment jsdom
import type { RecruitingRequestProgress } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const roleCandidates = vi.hoisted(() => vi.fn());
vi.mock("../../lib/rpc", () => ({ rpc: { recruiting: { roleCandidates } } }));
vi.mock("../../lib/read-retry", () => ({
  retryTransientRead: <T,>(read: () => Promise<T>) => read(),
}));
vi.mock("../../components/ai/primitives", () => ({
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

it("shows found people with their profile fields at once, the grade when given, and re-reads as the count grows", async () => {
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
  expect(cells()).toHaveLength(3);
  expect(cells()[2]).toContain("Partial");
  act(() => root.unmount());
});

it("shows the opening search's people, still being graded, before the role has saved its request", async () => {
  roleCandidates.mockResolvedValueOnce({ items: [row("a"), row("old", "Strong")] });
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
