import "../../shared/query.test-support";
// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const findEmails = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({ rpc: { recruiting: { findEmails } } }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, other }: { value: number; other: string }) =>
    other.replaceAll("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { BulkFindEmail, emailLookup, FindEmailButton } from "./FindEmail";

// User 2026-12-15: Find email ran through the role chat, one person at a time. It now calls the
// lookup directly for the ticked people and says what it may use first.
it("looks up the ticked people after saying how many lookups it may use", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  findEmails.mockResolvedValue({
    people: [
      {
        candidateKey: "ada",
        emails: [{ address: "a@x.test", type: "personal", status: null }],
        outcome: "found",
      },
      { candidateKey: "bo", emails: [], outcome: "still_looking" },
    ],
    paidLookups: 2,
  });
  const done = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <BulkFindEmail
        find={emailLookup({ groupId: "group" }, "role", done)}
        candidates={[
          { candidateKey: "ada" },
          { candidateKey: "bo" },
        ]}
      />,
    );
  });
  const press = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === label);
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
  };
  await press("Find email");
  expect(host.textContent).toContain("It uses up to 2 lookups");
  expect(findEmails).not.toHaveBeenCalled();
  await press("Look up");
  expect(findEmails).toHaveBeenCalledExactlyOnceWith({
    groupId: "group",
    command: { roleId: "role", candidateKeys: ["ada", "bo"], clientNonce: expect.any(String) },
  });
  expect(done).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("Emails found for 1 of 2.");
  expect(host.textContent).toContain("1 still looking");
  await act(async () => root.unmount());
  host.remove();
});

it("replaces the saved pending status with the next lookup result", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  const root = createRoot(host);
  const find = vi.fn(async () => ({
    people: [{
      candidateKey: "bo",
      outcome: "found" as const,
      emails: [{ address: "bo@example.test", type: "work" as const, status: null }],
    }],
    paidLookups: 0,
  }));
  await act(async () => root.render(<FindEmailButton find={find} status="Still looking" />));
  expect(host.textContent).toContain("Still looking");
  expect(find).not.toHaveBeenCalled();
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("bo@example.test");
  expect(host.textContent).not.toContain("Still looking");
  await act(async () => root.unmount());
});

it("does not show a failed lookup as a negative result", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  const root = createRoot(host);
  const find = async () => ({
    people: [{ candidateKey: "sam", outcome: "not_looked_up" as const, emails: [] }],
    paidLookups: 0,
  });
  await act(async () => root.render(<FindEmailButton find={find} status="—" />));
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("No confirmed lookup result.");
  await act(async () => root.unmount());
});
