import "../../shared/query.test-support";
// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const contact = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({ rpc: { recruiting: { candidateContact: contact } } }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));

import { CandidateContactStop } from "./CandidateContactStop";

// Plan R4 E25: not contacting someone again needed typing; the page had only pause and resume
// consideration. One control stops the person's email for good and takes it back.
it("stops a person's email for good from the page and takes it back", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const state = (stopped: boolean) => ({
    candidateKey: "ada",
    addresses: ["ada@x.test"],
    stoppedAddresses: stopped ? ["ada@x.test"] : [],
    stopped,
  });
  contact
    .mockResolvedValueOnce(state(false))
    .mockResolvedValueOnce({ ...state(true), stopped: false })
    .mockResolvedValueOnce(state(true))
    .mockResolvedValueOnce(state(false));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <CandidateContactStop target={{ botId: "bot" }} roleId="role" candidateKey="ada" />,
    );
  });
  const press = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === label);
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
  };
  await press("Don't contact again");
  expect(host.textContent).toContain("ada@x.test · New email from this account is blocked.");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("queued emails");
  await press("Don't contact again");
  expect(host.textContent).toContain("ada@x.test · New email from this account is blocked.");
  expect(host.querySelector('[role="status"]')).toBeNull();
  await press("Allow contact again");
  expect(host.textContent).toContain("ada@x.test · Email contact allowed");
  expect(contact.mock.calls.map(([input]) => input.command.action)).toEqual([
    "read",
    "stop",
    "stop",
    "allow_again",
  ]);
  expect(contact.mock.calls[1]![0]).toEqual({
    botId: "bot",
    command: { roleId: "role", candidateKey: "ada", action: "stop" },
  });
  await act(async () => root.unmount());
  host.remove();
});

it("shows nothing for a person the role has no address for", async () => {
  contact.mockResolvedValueOnce({ candidateKey: "bo", addresses: [], stopped: false });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => {
    root.render(<CandidateContactStop target={{ groupId: "g" }} roleId="role" candidateKey="bo" />);
  });
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

it("shows each address's permission when the selected person has both permitted and stopped addresses", async () => {
  contact.mockResolvedValueOnce({
    candidateKey: "ada",
    addresses: ["ada@x.test", "other@x.test", "paused@x.test"],
    roleStoppedAddresses: ["paused@x.test"],
    stoppedAddresses: ["other@x.test"],
    stopped: false,
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => {
    root.render(<CandidateContactStop target={{ groupId: "g" }} roleId="role" candidateKey="ada" />);
  });
  expect([...host.querySelectorAll("li")].map(item => item.textContent)).toEqual([
    "ada@x.test · Email contact allowed",
    "other@x.test · New email from this account is blocked.",
    "paused@x.test · Outreach stopped for this role.",
  ]);
  expect(host.querySelectorAll("button")).toHaveLength(2);
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => root.unmount());
});
