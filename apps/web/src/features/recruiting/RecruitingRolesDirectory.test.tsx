// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import type { RecruitingAccountViewOutput } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, "");
  return {
    Trans: ({ children }: { children: ReactNode }) => children,
    useLingui: () => ({ t }),
  };
});
const accountView = vi.hoisted(() => vi.fn());
const memoryList = vi.hoisted(() => vi.fn());
const groupsPage = vi.hoisted(() => vi.fn());
const archive = vi.hoisted(() => vi.fn());
const restore = vi.hoisted(() => vi.fn());
const overview = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../../shared/rpc", () => ({
  rpc: {
    recruiting: { accountView },
    memory: { list: memoryList },
    groups: { page: groupsPage, archive, restore },
  },
}));
// The overview stream and the requirements editor have their own tests; here they are inputs.
vi.mock("./HomeDashboard", () => ({
  useOverview: () => ({ data: overview.current, loading: !overview.current }),
}));
vi.mock("./useRecruitingWorkspace", () => ({
  useRecruitingWorkspace: (props: { threadId: string }) => props,
}));
vi.mock("./RecruitingRoleTab", () => ({
  RecruitingRoleTab: ({ model }: { model: { threadId: string } }) => (
    <p>Requirements of {model.threadId}</p>
  ),
}));

import { RecruitingRolesDirectory } from "./RecruitingRolesDirectory";

const base = { groups: [], loadingRoles: false };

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
  overview.current = undefined;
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
        <RecruitingRolesDirectory {...base} spaceId="space" onNavigate={vi.fn()} />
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
        <RecruitingRolesDirectory {...base} spaceId="space" onNavigate={navigate} />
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
        <RecruitingRolesDirectory {...base} onNavigate={vi.fn()} />
      </Routed>,
    ),
  );
  await settle();
  expect(accountView).not.toHaveBeenCalled();
  accountView.mockRejectedValueOnce(new ORPCError("FORBIDDEN"));
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory {...base} spaceId="space" onNavigate={vi.fn()} />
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

it("focuses only the linked role document on direct entry and reload", async () => {
  document.body.append(container);
  const at = "/app?view=roles&detail=role-1&note=doc-2";
  const open = async (url: string, key: number) => {
    await act(async () => root.render(
      <Routed key={key} at={url}>
        <RecruitingRolesDirectory {...base} spaceId="space" onNavigate={vi.fn()} />
      </Routed>,
    ));
    await act(async () => vi.dynamicImportSettled());
  };
  memoryList.mockResolvedValue([
    { id: "doc-1", path: "MEMORY.md", content: "First" },
    { id: "doc-2", path: "notes/second.md", content: "Second" },
  ]);
  for (const key of [1, 2]) {
    await open(at, key);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("notes/second.md");
    expect(document.activeElement?.querySelector(".rk-chat-markdown")?.textContent).toContain("Second");
  }
  memoryList.mockResolvedValue([{ id: "doc-1", path: "MEMORY.md", content: "First" }]);
  await open(at, 3);
  expect(container.textContent).not.toContain("Second");
  expect(document.activeElement).toBe(document.body);
  memoryList.mockRejectedValue(new ORPCError("FORBIDDEN"));
  await open(at, 4);
  expect(container.querySelector('[data-testid="role-memory-list"] [role="alert"]')).toBeTruthy();
  expect(container.textContent).not.toContain("First");
  expect(memoryList.mock.calls.every(([input]) => input.groupId === "group-1")).toBe(true);
  memoryList.mockClear();
  await open(at.replace("role-1", "inaccessible"), 5);
  expect(memoryList).not.toHaveBeenCalled();
  container.remove();
});

it("shows each role's client, keeps a client's roles together, and finds roles by client", async () => {
  accountView.mockResolvedValue({ ...output, roles: [role(1), role(2), role(3)] });
  const clients: Record<string, string> = { "group-1": "Acme", "group-3": "Acme" };
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory
          {...base}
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

it("shows each role's pipeline and next step, and opens its record with requirements and memory", async () => {
  const status = {
    savedPeople: 42,
    grades: { Strong: 7 },
    shortlisted: 3,
    lastActivityAt: null,
    waitingOnYou: { kind: "question" as const, text: "Approve the first email?" },
  };
  overview.current = {
    roles: [{ groupId: "group-1", shortlisted: 3, contacted: 9, replied: 4 }],
    bookings: [{ groupId: "group-1" }, { groupId: "group-1" }],
    bookingUnknownGroups: [],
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
      content: "Visa sponsorship: yes.\nLocation: remote.",
      revision: 2,
      updatedAt: "2026-12-08T00:00:00.000Z",
    },
  ]);
  const navigate = vi.fn();
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory {...base} spaceId="space" onNavigate={navigate} />
      </Routed>,
    ),
  );
  await settle();
  const row = container.querySelector("tbody tr")!;
  const cells = [...row.querySelectorAll("td")].map((cell) => cell.textContent);
  expect(cells.slice(1, 7)).toEqual(["42", "3", "9", "4", "2", "Approve the first email?"]);
  expect(memoryList).not.toHaveBeenCalled();
  await act(async () => row.querySelector("button")!.click());
  await settle();
  expect(location).toBe("/app?view=roles&detail=role-1");
  expect(memoryList).toHaveBeenCalledWith({ groupId: "group-1" });
  const record = container.querySelector("article")!;
  expect(record.textContent).toContain("Approve the first email?");
  expect(record.textContent).toContain("Requirements of thread-1");
  expect(record.textContent).toContain("Role memory");
  expect(record.textContent).toContain("MEMORY.md");
  await act(async () => vi.dynamicImportSettled());
  const paragraph = record.querySelector('[data-testid="role-memory-list"] .rk-chat-markdown p');
  expect(paragraph?.textContent).toBe("Visa sponsorship: yes.\nLocation: remote.");
  expect(paragraph?.parentElement?.parentElement?.classList).toContain("[&_p]:whitespace-pre-wrap");
  expect([...record.querySelectorAll("button")].some((b) => b.textContent === "Edit")).toBe(true);
  const open = [...record.querySelectorAll("a")].find((a) => a.textContent === "Open role")!;
  expect(open.getAttribute("href")).toBe("/app/g/group-1?view=conversation");
  act(() => open.click());
  expect(navigate).toHaveBeenCalledWith("/app/g/group-1?view=conversation");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Back to roles"]')!.click(),
  );
  expect(location).toBe("/app?view=roles");
  expect(container.querySelector("article")).toBeNull();
});

it("shows unknown pipeline numbers as unknown, never as zero", async () => {
  overview.current = {
    roles: [{ groupId: "group-1", shortlisted: 0, contacted: null, replied: null }],
    bookings: [],
    bookingUnknownGroups: ["group-1"],
  };
  accountView.mockResolvedValue({ roles: [role(1)], items: [], nextCursor: null });
  await act(async () =>
    root.render(
      <Routed>
        <RecruitingRolesDirectory {...base} spaceId="space" onNavigate={vi.fn()} />
      </Routed>,
    ),
  );
  await settle();
  const cells = [...container.querySelectorAll("tbody td")].map((cell) => cell.textContent);
  expect(cells.slice(1, 6)).toEqual(["—", "0", "—", "—", "—"]);
});

it("closes a role from its record and reopens it from Closed", async () => {
  accountView.mockResolvedValue({ roles: [role(1)], items: [], nextCursor: null });
  archive.mockResolvedValue({ ok: true });
  restore.mockResolvedValue({ ok: true });
  groupsPage.mockResolvedValue({
    items: [{ id: "group-1", name: "Role 001", archivedAt: "2026-12-08T00:00:00.000Z" }],
    total: 1,
  });
  const changed = vi.fn();
  await act(async () =>
    root.render(
      <Routed at="/app?view=roles&detail=role-1">
        <RecruitingRolesDirectory
          {...base}
          spaceId="space"
          onNavigate={vi.fn()}
          onRolesChanged={changed}
        />
      </Routed>,
    ),
  );
  await settle();
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
  await act(async () => button("Close role").click());
  await settle();
  expect(archive).toHaveBeenCalledWith({ groupId: "group-1" });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(location).toBe("/app?view=roles");
  await act(async () => button("Closed").click());
  await settle();
  expect(location).toBe("/app?view=roles&state=closed");
  expect(groupsPage).toHaveBeenCalledWith({
    archived: true,
    rolesOnly: true,
    offset: 0,
    limit: 25,
  });
  await act(async () => button("Reopen").click());
  await settle();
  expect(restore).toHaveBeenCalledWith({ groupId: "group-1" });
  expect(changed).toHaveBeenCalledTimes(2);
});

it("restores the filtered page on returning to its history entry without exposing client text in the URL", async () => {
  const mount = async (key: string, scope: string) => {
    await act(async () =>
      root.render(
        <Routed>
          <RecruitingRolesDirectory
            key={key}
            {...base}
            spaceId="space"
            readCacheScope={scope}
            onNavigate={vi.fn()}
          />
        </Routed>,
      ),
    );
    await settle();
  };
  await mount("first", "one");
  await type("Role 0");
  await act(async () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Next")!.click(),
  );
  expect(location).toBe("/app?view=roles");
  await mount("return", "one");
  expect(container.querySelector("input")!.value).toBe("Role 0");
  expect(container.textContent).toContain("Role 025");
  await mount("different-user", "two");
  expect(container.querySelector("input")!.value).toBe("");
});
