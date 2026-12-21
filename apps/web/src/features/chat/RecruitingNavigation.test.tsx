// @vitest-environment jsdom
import type { Group, RecruitingCrmSyncedRoles } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import "../../shared/query.test-support";
import { createRecruitingReadCache } from "../../shared/recruiting-read-cache";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) =>
    (value === 1 ? one : other).replace("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, ""),
    i18n: { locale: "en" },
  }),
}));

const crmData = vi.fn();
const crmSyncedRoles = vi.fn(
  async (_input: unknown): Promise<RecruitingCrmSyncedRoles> => ({ items: [] }),
);
vi.mock("../../shared/rpc", () => ({
  rpc: {
    recruiting: {
      crmData: (input: unknown) => crmData(input),
      crmSyncedRoles: (input: unknown) => crmSyncedRoles(input),
    },
  },
}));

import { RecruitingNavigation } from "./RecruitingNavigation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("distinguishes duplicate role titles by creation time without showing internal identifiers", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const group = (id: string, name: string, createdAt: string): Group => ({
    id,
    name,
    createdAt,
    updatedAt: createdAt,
    spaceId: "space-test",
    threadId: `thread-${id}`,
    members: [],
    pinned: false,
    sectionId: null,
    archivedAt: null,
    preview: "",
    unread: false,
  });
  const onView = vi.fn();
  const onViewAllRoles = vi.fn();
  const groups = [
    group("one", "Engineer", "2026-01-01T10:00:00Z"),
    group("two", "Engineer", "2026-01-02T10:00:00Z"),
    group("three", "Designer", "2026-01-03T10:00:00Z"),
  ];
  try {
    act(() =>
      root.render(
        <RecruitingNavigation
          viewHref={(view) => `/app?view=${view}`}
          kruitCurrent
          kruitHref="/app?view=conversation"
          groups={[
            ...groups,
            ...Array.from({ length: 4 }, (_, index) =>
              group(`older-${index}`, `Other role ${index}`, "2025-01-01T00:00:00Z"),
            ),
          ]}
          onViewAllRoles={onViewAllRoles}
          archivedGroups={[]}
          archivedGroupTotal={0}
          archivedGroupPage={0}
          onArchivedGroupPage={vi.fn()}
          archivedOpen={false}
          query=""
          canOpenDashboard
          canCreateRole
          onQueryChange={vi.fn()}
          view="results"
          onView={onView}
          onCollapse={vi.fn()}
          onOpenRole={vi.fn()}
          onNewRole={vi.fn()}
          canCreateRoleFrom={() => true}
          onNewRoleFrom={vi.fn()}
          onRoleMenu={vi.fn()}
          onToggleArchived={vi.fn()}
          onRestoreRole={vi.fn()}
        />,
      ),
    );
    const primary = container.querySelector('nav[aria-label="Recruiting workspace"]')!;
    expect([...primary.querySelectorAll("a")].map((button) => button.textContent)).toEqual([
      "Kruit",
      "To-do",
      "Candidates",
      "Emails",
      "Interview",
    ]);
    const inbox = primary.querySelector<HTMLAnchorElement>('a[href="/app?view=inbox"]')!;
    const modified = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
    act(() => inbox.dispatchEvent(modified));
    expect(modified.defaultPrevented).toBe(false);
    expect(onView).not.toHaveBeenCalled();
    act(() => inbox.click());
    expect(onView).toHaveBeenCalledWith("inbox");
    expect(primary.textContent).not.toMatch(/New Role|Job Brief|Client feedback|Routines|Tasks/);
    expect(container.querySelector('button[aria-label="New role"]')).not.toBeNull();
    expect(container.textContent).toContain("Across all roles");
    const allRoles = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Across all roles",
    )!;
    // Only one sidebar item reads as the current page.
    expect(primary.querySelector('a[aria-current="page"]')?.textContent).toBe("Kruit");
    expect(allRoles.getAttribute("aria-current")).toBeNull();
    expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    const times = [...container.querySelectorAll("time")];
    expect(times.map((item) => item.dateTime)).toEqual(
      groups
        .slice(0, 2)
        .reverse()
        .map((item) => item.createdAt),
    );
    expect(container.textContent).not.toContain("thread-one");
    expect(container.textContent).not.toContain("space-test");
    const directory = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Role directory",
    )!;
    onView.mockClear();
    act(() => directory.click());
    expect(onViewAllRoles).toHaveBeenCalledOnce();
    expect(onView).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("does not fetch or display sequences without a role in navigation", async () => {
  const source = { serverId: "server-1", serverRevision: 1, name: "CRM" };
  const organizationId = "00000000-0000-4000-8000-000000000001";
  const checkedAt = "2026-10-24T00:00:00.000Z";
  crmData.mockImplementation(async (input: { operation: string }) => {
    if (input.operation === "memberships")
      return {
        operation: "memberships",
        checkedAt,
        sources: [
          {
            ...source,
            status: "ready",
            memberships: [{ organizationId, name: "Org", role: "owner" }],
          },
        ],
      };
    if (input.operation === "roles")
      return { operation: "roles", source: { ...source, organizationId }, checkedAt, items: [] };
    if (input.operation === "unassignedSequences")
      return {
        operation: "unassignedSequences",
        source: { ...source, organizationId },
        checkedAt,
        items: [
          {
            id: "sequence-1",
            name: "Spring outreach",
            status: "paused",
            people: 12,
            opened: 7,
            replied: 3,
            lastContactAt: checkedAt,
            syncedAt: checkedAt,
          },
        ],
      };
    throw new Error(`unexpected ${input.operation}`);
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    root.render(
      <RecruitingNavigation
        viewHref={(view) => `/app?view=${view}`}
        kruitHref="/app?view=conversation"
        crmContext={{
          target: { groupId: "group-1" } as never,
          scope: "scope",
          cache: createRecruitingReadCache(),
        }}
        groups={[]}
        archivedGroups={[]}
        archivedGroupTotal={0}
        archivedGroupPage={0}
        onArchivedGroupPage={vi.fn()}
        archivedOpen={false}
        query=""
        canOpenDashboard
        canCreateRole
        onQueryChange={vi.fn()}
        view="results"
        onView={vi.fn()}
        onCollapse={vi.fn()}
        onOpenRole={vi.fn()}
        onNewRole={vi.fn()}
        canCreateRoleFrom={() => true}
        onNewRoleFrom={vi.fn()}
        onRoleMenu={vi.fn()}
        onToggleArchived={vi.fn()}
        onRestoreRole={vi.fn()}
      />,
    );
  try {
    await act(async () => render());
    await act(async () => {});
    expect(container.textContent).not.toContain("Sequences without a role");
    expect(crmData.mock.calls.some(([input]) => input.operation === "unassignedSequences")).toBe(
      false,
    );
  } finally {
    act(() => root.unmount());
  }
});

it("keeps one roles read running through recruiting changes and never loads forever", async () => {
  const source = { serverId: "server-1", serverRevision: 1, name: "CRM" };
  const organizationId = "00000000-0000-4000-8000-000000000001";
  const checkedAt = "2026-10-24T00:00:00.000Z";
  const pending: (() => void)[] = [];
  crmData.mockReset();
  crmData.mockImplementation(
    (input: { operation: string }) =>
      new Promise((resolve) => {
        const value =
          input.operation === "memberships"
            ? {
                operation: "memberships",
                checkedAt,
                sources: [
                  {
                    ...source,
                    status: "ready",
                    memberships: [{ organizationId, name: "Org", role: "owner" }],
                  },
                ],
              }
            : { operation: "roles", source: { ...source, organizationId }, checkedAt, items: [] };
        pending.push(() => resolve(value));
      }),
  );
  const cache = createRecruitingReadCache();
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (refreshSignal: number) =>
    root.render(
      <RecruitingNavigation
        viewHref={(view) => `/app?view=${view}`}
        kruitHref="/app?view=conversation"
        crmContext={{ target: { groupId: "group-1" } as never, scope: "scope", cache, refreshSignal }}
        groups={[]}
        archivedGroups={[]}
        archivedGroupTotal={0}
        archivedGroupPage={0}
        onArchivedGroupPage={vi.fn()}
        archivedOpen={false}
        query=""
        canOpenDashboard
        canCreateRole
        onQueryChange={vi.fn()}
        view="results"
        onView={vi.fn()}
        onCollapse={vi.fn()}
        onOpenRole={vi.fn()}
        onNewRole={vi.fn()}
        canCreateRoleFrom={() => true}
        onNewRoleFrom={vi.fn()}
        onRoleMenu={vi.fn()}
        onToggleArchived={vi.fn()}
        onRestoreRole={vi.fn()}
      />,
    );
  const settle = async () => {
    while (pending.length) await act(async () => pending.shift()!());
  };
  try {
    await act(async () => render(0));
    expect(container.textContent).toContain("Loading roles…");
    // A busy search changes recruiting data while the first read is still out.
    await act(async () => render(1));
    await act(async () => render(2));
    expect(crmData.mock.calls.filter(([input]) => input.operation === "memberships")).toHaveLength(
      1,
    );
    await settle();
    // The first answer shows, then exactly one more read covers the changes made meanwhile.
    expect(container.textContent).not.toContain("Loading roles…");
    expect(crmData.mock.calls.filter(([input]) => input.operation === "memberships")).toHaveLength(
      2,
    );
    await act(async () => render(3));
    expect(container.textContent).not.toContain("Loading roles…");
    await settle();
  } finally {
    act(() => root.unmount());
  }
});

it("shows the synced CRM roles until the live read answers, then only what the live read returns", async () => {
  const source = { serverId: "server-1", serverRevision: 1, name: "CRM" };
  const organizationId = "00000000-0000-4000-8000-000000000001";
  const checkedAt = "2026-10-24T00:00:00.000Z";
  const synced = (crmRoleId: string, roleLabel: string) => ({
    serverId: source.serverId,
    serverRevision: 1,
    organizationId,
    organizationName: "Org",
    crmRoleId,
    clientId: "00000000-0000-4000-8000-000000000009",
    clientLabel: "Client",
    roleLabel,
    summary: null,
    syncedAt: checkedAt,
  });
  crmSyncedRoles.mockResolvedValueOnce({
    items: [
      synced("00000000-0000-4000-8000-000000000002", "Synced Kept Role"),
      synced("00000000-0000-4000-8000-000000000003", "Synced Gone Role"),
    ],
  });
  const pending: (() => void)[] = [];
  crmData.mockReset();
  crmData.mockImplementation(
    (input: { operation: string }) =>
      new Promise((resolve) => {
        const value =
          input.operation === "memberships"
            ? {
                operation: "memberships",
                checkedAt,
                sources: [
                  {
                    ...source,
                    status: "ready",
                    memberships: [{ organizationId, name: "Org", role: "owner" }],
                  },
                ],
              }
            : {
                operation: "roles",
                source: { ...source, organizationId },
                checkedAt,
                items: [
                  {
                    crmRoleId: "00000000-0000-4000-8000-000000000002",
                    clientId: "00000000-0000-4000-8000-000000000009",
                    clientLabel: "Client",
                    roleLabel: "Synced Kept Role",
                    summary: null,
                  },
                ],
              };
        pending.push(() => resolve(value));
      }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <RecruitingNavigation
          viewHref={(view) => `/app?view=${view}`}
          kruitHref="/app?view=conversation"
          crmContext={{
            target: { groupId: "group-1" } as never,
            scope: "synced-scope",
            cache: createRecruitingReadCache(),
            spaceId: "space-1",
          }}
          groups={[]}
          archivedGroups={[]}
          archivedGroupTotal={0}
          archivedGroupPage={0}
          onArchivedGroupPage={vi.fn()}
          archivedOpen={false}
          query=""
          canOpenDashboard
          canCreateRole
          onQueryChange={vi.fn()}
          view="results"
          onView={vi.fn()}
          onCollapse={vi.fn()}
          onOpenRole={vi.fn()}
          onNewRole={vi.fn()}
          canCreateRoleFrom={() => true}
          onNewRoleFrom={vi.fn()}
          onRoleMenu={vi.fn()}
          onToggleArchived={vi.fn()}
          onRestoreRole={vi.fn()}
        />,
      ),
    );
    expect(crmSyncedRoles).toHaveBeenCalledWith({ spaceId: "space-1" });
    expect(container.textContent).toContain("Synced Gone Role");
    expect(container.textContent).not.toContain("Loading roles…");
    while (pending.length) await act(async () => pending.shift()!());
    expect(container.textContent).toContain("Synced Kept Role");
    expect(container.textContent).not.toContain("Synced Gone Role");
  } finally {
    act(() => root.unmount());
  }
});

it("counts every archived role and pages through them twenty at a time", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const archived = Array.from(
    { length: 20 },
    (_, index): Group => ({
      id: `archived-${index}`,
      name: `Archived role ${index}`,
      createdAt: "2026-01-01T10:00:00Z",
      updatedAt: "2026-01-01T10:00:00Z",
      spaceId: "space-test",
      threadId: `thread-archived-${index}`,
      members: [],
      pinned: false,
      sectionId: null,
      archivedAt: "2026-01-02T10:00:00Z",
      preview: "",
      unread: false,
    }),
  );
  const onArchivedGroupPage = vi.fn();
  try {
    act(() =>
      root.render(
        <RecruitingNavigation
          viewHref={(view) => `/app?view=${view}`}
          kruitHref="/app?view=conversation"
          groups={[]}
          archivedGroups={archived}
          archivedGroupTotal={45}
          archivedGroupPage={0}
          onArchivedGroupPage={onArchivedGroupPage}
          archivedOpen
          query=""
          canOpenDashboard
          canCreateRole
          onQueryChange={vi.fn()}
          view="results"
          onView={vi.fn()}
          onCollapse={vi.fn()}
          onOpenRole={vi.fn()}
          onNewRole={vi.fn()}
          canCreateRoleFrom={() => true}
          onNewRoleFrom={vi.fn()}
          onRoleMenu={vi.fn()}
          onToggleArchived={vi.fn()}
          onRestoreRole={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector('button[aria-label="Archived"]')?.textContent).toContain("45");
    expect(container.querySelectorAll("fieldset")).toHaveLength(20);
    act(() => container.querySelector<HTMLElement>('[aria-label="Page 3"]')!.click());
    expect(onArchivedGroupPage).toHaveBeenCalledExactlyOnceWith(2);
  } finally {
    act(() => root.unmount());
  }
});

it("groups roles under their company, opens the open role's company and finds roles by client", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const group = (id: string, name: string, sectionId: string | null): Group => ({
    id,
    name,
    createdAt: "2026-01-01T10:00:00Z",
    updatedAt: "2026-01-01T10:00:00Z",
    spaceId: "space-test",
    threadId: `thread-${id}`,
    members: [],
    pinned: false,
    sectionId,
    archivedAt: null,
    preview: "",
    unread: false,
  });
  const render = (query: string, groupId?: string) =>
    act(() =>
      root.render(
        <RecruitingNavigation
          viewHref={(view) => `/app?view=${view}`}
          kruitHref="/app?view=conversation"
          groupId={groupId}
          companyHref={(id) => `/app?view=company&company=${id}`}
          groups={[group("one", "Engineer", "client-acme"), group("two", "Designer", null)]}
          clients={[
            {
              id: "client-acme",
              name: "Acme",
              position: 0,
              createdAt: "2026-01-01T10:00:00Z",
              updatedAt: "2026-01-01T10:00:00Z",
            },
          ]}
          archivedGroups={[]}
          archivedGroupTotal={0}
          archivedGroupPage={0}
          onArchivedGroupPage={vi.fn()}
          archivedOpen={false}
          query={query}
          canOpenDashboard
          canCreateRole
          onQueryChange={vi.fn()}
          view="results"
          onView={vi.fn()}
          onCollapse={vi.fn()}
          onOpenRole={vi.fn()}
          onNewRole={vi.fn()}
          canCreateRoleFrom={() => true}
          onNewRoleFrom={vi.fn()}
          onRoleMenu={vi.fn()}
          onToggleArchived={vi.fn()}
          onRestoreRole={vi.fn()}
        />,
      ),
    );
  try {
    render("");
    const companies = () =>
      [...container.querySelectorAll('nav[aria-label="Role conversations"] button[aria-expanded]')]
        .filter((button) => button.classList.contains("hire-company-button"))
        .map((button) => [button.textContent, button.getAttribute("aria-expanded")]);
    const roles = () =>
      [...container.querySelectorAll('nav[aria-label="Role conversations"] .hire-role-name')].map(
        (name) => name.textContent,
      );
    // Companies start closed, roles without one last.
    expect(companies()).toEqual([
      ["ACAcme1", "false"],
      ["No company1", "false"],
    ]);
    expect(roles()).toEqual([]);
    render("acme");
    expect(companies()).toEqual([["ACAcme1", "true"]]);
    expect(roles()).toEqual(["Engineer"]);
    render("", "one");
    // The open role's company opens, with its context page first.
    expect(roles()).toEqual(["Engineer"]);
    expect(
      container.querySelector('a[href="/app?view=company&company=client-acme"]')?.textContent,
    ).toBe("Company context");
    const current = container.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toBe("Candidates");
  } finally {
    act(() => root.unmount());
  }
});

it("gives each role one line of what it is doing, from the same facts as the chats", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const group = (id: string, name: string, facts: Partial<Group>): Group => ({
    id,
    name,
    createdAt: "2026-01-01T10:00:00Z",
    updatedAt: "2026-01-01T10:00:00Z",
    spaceId: "space-test",
    threadId: `thread-${id}`,
    members: [],
    pinned: false,
    sectionId: null,
    archivedAt: null,
    preview: "",
    unread: false,
    ...facts,
  });
  try {
    act(() =>
      root.render(
        <RecruitingNavigation
          viewHref={(view) => `/app?view=${view}`}
          kruitHref="/app?view=conversation"
          groups={[
            group("searching", "Engineer", {
              progress: { requestId: "e", shortlistedCount: 7, counted: 12, target: 20, remaining: 8, stopped: false },
              searching: true,
            }),
            group("waiting", "Designer", {
              progress: { requestId: "d", shortlistedCount: 2, counted: 1, target: 10, remaining: 9, stopped: false },
              attention: "approval",
            }),
            group("asking", "Analyst", {
              progress: { requestId: "a", shortlistedCount: 0, counted: 0, target: 5, remaining: 5, stopped: false },
              needsInput: true,
            }),
            group("limited", "Lead", {
              progress: { requestId: "l", shortlistedCount: 0, counted: 4, target: 8, remaining: 4, stopped: false, limit: "provider" },
            }),
            group("quiet", "Writer", { searching: false }),
          ]}
          archivedGroups={[]}
          archivedGroupTotal={0}
          archivedGroupPage={0}
          onArchivedGroupPage={vi.fn()}
          archivedOpen={false}
          query=""
          canOpenDashboard
          canCreateRole
          onQueryChange={vi.fn()}
          view="results"
          onView={vi.fn()}
          onCollapse={vi.fn()}
          onOpenRole={vi.fn()}
          onNewRole={vi.fn()}
          canCreateRoleFrom={() => true}
          onNewRoleFrom={vi.fn()}
          onRoleMenu={vi.fn()}
          onToggleArchived={vi.fn()}
          onRestoreRole={vi.fn()}
        />,
      ),
    );
    const lines = Object.fromEntries(
      [...container.querySelectorAll('nav[aria-label="Role conversations"] button')].flatMap(
        (button) => {
          const line = button.querySelector('[data-testid="role-activity"]');
          const name = button.querySelector("span.block")?.textContent;
          return name ? [[name, line?.textContent ?? null]] : [];
        },
      ),
    );
    expect(lines).toEqual({
      // Gap board S15: the line shows the request's one count (P5), not the recruiter's shortlist.
      Designer: "Needs confirmation · 1 counted · target 10",
      Analyst: "Needs input · 0 counted · target 5",
      Engineer: "Searching… · 12 counted · target 20",
      Lead: "Search service limit reached · 4 counted · target 8",
      Writer: null,
    });
  } finally {
    act(() => root.unmount());
  }
});
