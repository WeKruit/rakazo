// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import type { RecruitingAccountViewOutput } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, ""),
  }),
}));
const accountView = vi.hoisted(() => vi.fn());
const memoryList = vi.hoisted(() => vi.fn());
vi.mock("../../lib/rpc", () => ({
  rpc: { recruiting: { accountView }, memory: { list: memoryList } },
}));

import { RecruitingRolesDirectory } from "./RecruitingRolesDirectory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let location = "";
function Location() {
  location = `${useLocation().pathname}${useLocation().search}`;
  return null;
}
function Routed({ children, at = "/app?view=roles" }: { children: ReactNode; at?: string }) {
  return (
    <MemoryRouter initialEntries={[at]}>
      {children}
      <Location />
    </MemoryRouter>
  );
}
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const role = (index: number) => ({
  id: `role-${index}`,
  title: `Role ${String(index).padStart(3, "0")}`,
  groupId: `group-${index}`,
  threadId: `thread-${index}`,
});
const roles = Array.from({ length: 101 }, (_, index) => role(index));
const output = {
  roles,
  items: [],
  nextCursor: "a-paged-data-cursor-not-the-catalog",
} satisfies RecruitingAccountViewOutput;
beforeEach(() => {
  vi.clearAllMocks();
  accountView.mockImplementation(async (input: { roleIds?: string[] }) =>
    input.roleIds ? { ...output, items: input.roleIds.map((roleId) => ({ roleId })) } : output,
  );
  memoryList.mockResolvedValue([]);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));
async function settle() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
}
async function type(query: string) {
  await act(async () => {
    const input = container.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("paginates the complete catalog and searches roles beyond both API item and local page boundaries", async () => {
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory spaceId="space" onNavigate={vi.fn()} />
      </Routed>,
    ),
  );
  await settle();
  const catalogReads = () => accountView.mock.calls.filter(([input]) => !input.roleIds);
  expect(catalogReads()).toEqual([[{ view: "roles", roleDirectoryOnly: true, limit: 1 }]]);
  // Only the visible page's statuses are read.
  expect(accountView).toHaveBeenCalledWith(
    { view: "roles", roleIds: roles.slice(0, 25).map((r) => r.id), limit: 25 },
    expect.anything(),
  );
  expect(container.querySelectorAll("tbody tr")).toHaveLength(25);
  expect(container.textContent).toContain("Role 000");
  expect(container.textContent).not.toContain("Role 100");
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Next")!
      .click(),
  );
  expect(container.textContent).toContain("Role 025");
  await type("  ROLE 100  ");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(container.textContent).toContain("Role 100");
  expect(catalogReads()).toHaveLength(1);
  await type("not found");
  expect(container.textContent).toContain("No roles match your search.");
  await type("");
  expect(container.textContent).toContain("Role 000");
});
it("preserves browser modified-click behavior and opens exact group or bot conversations", async () => {
  accountView.mockResolvedValue({
    roles: [role(1), { ...role(2), groupId: null, botId: "bot-2" }],
    items: [],
    nextCursor: null,
  });
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory spaceId="space" onNavigate={navigate} />
      </Routed>,
    ),
  );
  await settle();
  const links = container.querySelectorAll("a");
  expect(links[0]?.getAttribute("href")).toBe("/app/g/group-1?view=conversation");
  expect(links[1]?.getAttribute("href")).toBe("/app/bot-2?view=conversation");
  const modified = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
  act(() => links[0]!.dispatchEvent(modified));
  expect(modified.defaultPrevented).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  act(() => links[1]!.click());
  expect(navigate).toHaveBeenCalledWith("/app/bot-2?view=conversation");
});
it("does not issue an unscoped read, hides a failed catalog, and retries the owned read", async () => {
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory onNavigate={vi.fn()} />
      </Routed>,
    ),
  );
  await settle();
  expect(accountView).not.toHaveBeenCalled();
  accountView.mockRejectedValueOnce(new ORPCError("FORBIDDEN"));
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory spaceId="space" onNavigate={vi.fn()} />
      </Routed>,
    ),
  );
  await settle();
  expect(container.textContent).toContain("Could not load roles.");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
  act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Retry")!
      .click(),
  );
  await settle();
  expect(container.textContent).toContain("Role 000");
});

it("shows each role's client, keeps a client's roles together, and finds roles by client", async () => {
  accountView.mockResolvedValue({ ...output, roles: [role(1), role(2), role(3)] });
  const clients: Record<string, string> = { "group-1": "Acme", "group-3": "Acme" };
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory
          spaceId="space"
          onNavigate={vi.fn()}
          clientOf={(groupId) => clients[groupId]}
        />
      </Routed>,
    ),
  );
  await settle();
  const titles = () =>
    [...container.querySelectorAll("tbody td:first-child button")].map((item) => item.textContent);
  expect(titles()).toEqual(["Role 001Acme", "Role 003Acme", "Role 002"]);
  await type("acme");
  expect(titles()).toEqual(["Role 001Acme", "Role 003Acme"]);
});

it("shows each role's state and opens its record with the role's own memory", async () => {
  const status = {
    savedPeople: 42,
    grades: { Strong: 7 },
    shortlisted: 3,
    lastActivityAt: null,
    waitingOnYou: { kind: "question" as const, text: "Approve the first email?" },
  };
  accountView.mockImplementation(async (input: { roleIds?: string[] }) =>
    input.roleIds
      ? { roles: [role(1)], items: [{ roleId: "role-1", status }], nextCursor: null }
      : { roles: [role(1)], items: [], nextCursor: null },
  );
  memoryList.mockResolvedValue([
    {
      id: "doc-1",
      scope: "group",
      botId: null,
      path: "MEMORY.md",
      content: "Visa sponsorship: yes.",
      revision: 2,
      updatedAt: "2026-12-08T00:00:00.000Z",
    },
  ]);
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory spaceId="space" onNavigate={navigate} />
      </Routed>,
    ),
  );
  await settle();
  const row = container.querySelector("tbody tr")!;
  expect(row.textContent).toContain("Waiting on you");
  expect(row.textContent).toContain("42");
  expect(memoryList).not.toHaveBeenCalled();
  await act(async () => row.querySelector("button")!.click());
  await settle();
  expect(location).toBe("/app?view=roles&detail=role-1");
  expect(memoryList).toHaveBeenCalledWith({ groupId: "group-1" });
  const record = container.querySelector("aside")!;
  expect(record.textContent).toContain("Approve the first email?");
  expect(record.textContent).toContain("Strong 7");
  expect(record.textContent).toContain("MEMORY.md");
  const open = [...record.querySelectorAll("a")].find((a) => a.textContent === "Open role")!;
  expect(open.getAttribute("href")).toBe("/app/g/group-1?view=conversation");
  act(() => open.click());
  expect(navigate).toHaveBeenCalledWith("/app/g/group-1?view=conversation");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Back to roles"]')!.click(),
  );
  expect(location).toBe("/app?view=roles");
  expect(container.querySelector("aside")).toBeNull();
});
