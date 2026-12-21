import "../../shared/query.test-support";
// @vitest-environment jsdom
import type { Group } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const getWorkspace = vi.hoisted(() => vi.fn());
const listCandidates = vi.hoisted(() => vi.fn());
const roleOutreach = vi.hoisted(() => vi.fn());
const roleCampaign = vi.hoisted(() => vi.fn());
const correspondence = vi.hoisted(() => vi.fn());
const overview = vi.hoisted(() => vi.fn());
const readToday = vi.hoisted(() => vi.fn());
const markHandled = vi.hoisted(() => vi.fn());
const clearFailedSend = vi.hoisted(() => vi.fn());
const updateReminder = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({
  rpc: {
    recruiting: {
      getWorkspace,
      listCandidates,
      roleCampaign,
      correspondence,
      overview,
      today: { read: readToday, markHandled, clearFailedSend },
      reminders: { update: updateReminder },
    },
  },
}));
// One attempt per read keeps failures immediate in tests.
vi.mock("../../shared/read-retry", () => ({
  retryTransientRead: <T,>(read: () => Promise<T>) => read(),
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, other }: { value: number; other: string }) => other.replace("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { streamRecruitingOverview } from "@rakazo/core";
import { HomeDashboard } from "./HomeDashboard";
import { TodoPage } from "./TodoPage";

const group = (id: string, name: string, updatedAt: string) =>
  ({
    id,
    name,
    threadId: `thread-${id}`,
    roleId: `role-thread-${id}`,
    updatedAt,
    archivedAt: null,
  }) as Group;
const groups = [
  group("g1", "Staff Engineer", "2026-10-20T00:00:00Z"),
  group("g2", "Product Designer", "2026-10-22T00:00:00Z"),
];

// The server's overview, composed from the per-role reads mocked above.
let serverGroups: readonly Group[] = groups;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onOpenRole = vi.fn();
const onNavigate = vi.fn();
const reminder = (id: string, title: string, roleId: string | null, dueAt: string, extra = {}) => ({
  kind: "reminder" as const,
  roleTitle: null,
  reminder: {
    id,
    roleId,
    candidateKey: null,
    title,
    note: null,
    dueAt,
    status: "open" as const,
    completedAt: null,
    createdBy: "user" as const,
    createdAt: "2026-10-01T00:00:00Z",
    noReply: null,
    outcome: null,
    ...extra,
  },
});
const today = (
  now: unknown[] = [],
  later: unknown[] = [],
  unavailable: string[] = [],
  starredWithoutNextStep: unknown[] = [],
) => ({
  nextReplyCursor: null,
  now,
  later,
  starredWithoutNextStep,
  unavailable,
  checkedAt: "2026-12-15T00:00:00Z",
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  getWorkspace.mockImplementation(async ({ threadId }: { threadId: string }) => ({
    role: { id: `role-${threadId}` },
  }));
  correspondence.mockResolvedValue({ status: "not_checked", events: [], partial: false });
  listCandidates.mockResolvedValue({
    items: [
      { shortlisted: true, shortlistedAt: new Date().toISOString(), firstDiscoveredAt: null },
    ],
    total: 3,
  });
  roleOutreach.mockResolvedValue({ contacted: 2, replied: 1 });
  roleCampaign.mockResolvedValue({ status: "none", serverId: null, campaign: null, leads: [] });
  readToday.mockResolvedValue(today());
  overview.mockImplementation(async (_input: unknown, options: unknown) =>
    streamRecruitingOverview(
      serverGroups.filter((group) => !group.archivedAt),
      {
        roleId: async (group) =>
          (
            (await getWorkspace({ threadId: group.threadId }, options)) as {
              role: { id: string };
            } | null
          )?.role.id ?? null,
        saved: async (roleId) => {
          const page = (await listCandidates(
            { roleId, shortlisted: true, sort: "recent", limit: 200 },
            options,
          )) as { total: number; items: { shortlisted: boolean; shortlistedAt: string | null }[] };
          return {
            shortlist: {
              total: page.total,
              dates: page.items
                .filter((item) => item.shortlisted)
                .map((item) => item.shortlistedAt),
            },
            ...((await roleOutreach(roleId)) as { contacted: number; replied: number }),
          };
        },
        campaign: (group) => roleCampaign({ groupId: group.id }, options),
        calendar: (group) => correspondence({ groupId: group.id, view: "interview" }, options),
      },
      new AbortController().signal,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  sessionStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function render(props: Partial<Parameters<typeof HomeDashboard>[0]> = {}) {
  serverGroups = props.groups ?? groups;
  await act(async () => {
    root.render(
      <HomeDashboard
        userName="Ada Lovelace"
        groups={groups}
        onOpenRole={onOpenRole}
        onNavigate={onNavigate}
        {...props}
      />,
    );
  });
}

const text = () => container.textContent ?? "";
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(name) || item.getAttribute("aria-label") === name,
  )!;
async function select(label: string, value: string) {
  const control = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("opens Home while the roster is pending and only confirms an empty roster after loading", async () => {
  await render({ groups: [], loadingRoles: true });
  expect(text()).toContain("Hello, Ada");
  expect(text()).not.toContain("No roles yet");
  expect(overview).not.toHaveBeenCalled();
  expect(container.querySelector('[data-testid="home-overview"]')?.getAttribute("data-state")).toBe(
    "loading",
  );
  await render({ groups: [], loadingRoles: false });
  expect(text()).toContain("No roles yet");
  expect(overview).toHaveBeenCalledTimes(1);
});

it("shows skeletons while the overview loads", async () => {
  getWorkspace.mockReturnValue(new Promise(() => undefined));
  readToday.mockReturnValue(new Promise(() => undefined));
  await render();
  expect(text()).toContain("Hello, Ada");
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(2);
  expect(text()).toContain("Staff Engineer");
});

it("aggregates every role into the weekly chart and the funnel", async () => {
  await render();
  expect(getWorkspace).toHaveBeenCalledTimes(2);
  expect(listCandidates).toHaveBeenCalledWith(
    expect.objectContaining({ roleId: "role-thread-g1", shortlisted: true }),
    expect.anything(),
  );
  const funnel = container.querySelector('[aria-label="Outreach funnel"]')!;
  const stages = [...funnel.querySelectorAll("li")].map((item) => item.textContent);
  expect(stages).toEqual(["Shortlisted6 ", "Contacted4 ", "Replied2 ", "Interested0 "]);
  const weeks = [...container.querySelectorAll('[aria-label="Shortlisted profiles"] li')];
  expect(weeks).toHaveLength(4);
  expect(weeks.at(-1)!.getAttribute("aria-label")).toMatch(/: 2$/);
  expect(text()).not.toContain("could not be read");
});

it("shows the known roles' total as partial when one role's campaign cannot be read", async () => {
  roleCampaign.mockImplementation(async ({ groupId }: { groupId: string }) =>
    groupId === "g1"
      ? {
          status: "ready",
          serverId: "fixture",
          leadsComplete: true,
          campaign: { id: "campaign", status: 1 },
          leads: [{ status: 3, interestStatus: 1 }],
        }
      : { status: "unavailable", serverId: "fixture", campaign: null, leads: [] },
  );
  await render();
  const funnel = container.querySelector('[aria-label="Outreach funnel"]')!;
  expect(funnel.textContent).toContain("Interested≥1Partial data");
  expect(funnel.textContent).toContain("Contacted4 ");
});

it("reads every role in one request and keeps the numbers on screen through a refresh", async () => {
  await render();
  expect(overview).toHaveBeenCalledTimes(1);
  const funnel = () => container.querySelector('[aria-label="Outreach funnel"]')!.textContent;
  expect(funnel()).toContain("Shortlisted6\u00a0Contacted");
  await render({ groups: [...groups].reverse() });
  expect(overview).toHaveBeenCalledTimes(1);
  overview.mockReturnValue(new Promise(() => undefined));
  await render({ groups: [...groups].reverse(), refreshSignal: 1 });
  expect(overview).toHaveBeenCalledTimes(2);
  expect(funnel()).toContain("Shortlisted6\u00a0Contacted");
});

it("shows each role as it streams in, with partial totals until the read ends", async () => {
  const role = {
    groupId: "g1",
    roleId: "role-thread-g1",
    shortlisted: 3,
    shortlistedDates: [],
    contacted: null,
    replied: null,
    interested: null,
    incomplete: false,
    bookings: [],
    bookingUnknown: false,
  };
  overview.mockImplementation(async function* () {
    yield { kind: "role", role };
    await new Promise(() => undefined);
  });
  await render();
  const funnel = container.querySelector('[aria-label="Outreach funnel"]')!;
  expect(funnel.textContent).toContain("Shortlisted≥3");
  expect(text()).not.toContain("could not be read");
});

it("does not report a failure while saved numbers wait for their sources", async () => {
  overview.mockImplementation(async function* () {
    yield {
      kind: "role",
      role: {
        groupId: "g1",
        roleId: "role-thread-g1",
        shortlisted: 3,
        shortlistedDates: [],
        contacted: null,
        replied: null,
        interested: null,
        incomplete: true,
        bookings: [],
        bookingUnknown: true,
      },
    };
    await new Promise(() => undefined);
  });
  await render();
  expect(text()).toContain("Shortlisted");
  expect(text()).not.toContain("could not be read");
});

it("opens a recent role, newest first", async () => {
  await render();
  const recents = [...container.querySelectorAll('[aria-label="Recents"] button')];
  expect(recents.map((item) => item.textContent)).toEqual([
    expect.stringContaining("Product Designer"),
    expect.stringContaining("Staff Engineer"),
  ]);
  await act(async () => (recents[0] as HTMLButtonElement).click());
  expect(onOpenRole).toHaveBeenCalledWith("g2");
});

it("finds a reply beyond the first To-do page and only handles the message shown", async () => {
  const replies = Array.from({ length: 50 }, (_, index) => ({
    kind: "reply",
    roleId: "role-thread-g1",
    roleTitle: "Staff Engineer",
    threadKey: `thread-${index}`,
    providerMessageId: `message-${index}`,
    from: `Sender ${index}`,
    subject: index === 48 ? "Available on Monday" : "Interview details",
    at: "2026-12-15T10:00:00Z",
  }));
  readToday.mockResolvedValue(
    today([
      ...replies,
      {
        kind: "card",
        card: "approval",
        groupId: "g1",
        messageId: "first",
        title: "Review draft",
      },
    ]),
  );
  const page = (refreshSignal: number) => (
    <TodoPage
      groups={groups}
      readCacheScope="alice"
      refreshSignal={refreshSignal}
      onNavigate={onNavigate}
    />
  );
  await act(async () => root.render(page(0)));
  expect(
    container.querySelector('ul[aria-label="Today"]')?.firstElementChild?.textContent,
  ).toContain("Review draft");
  expect(text()).toContain("Sender 9");
  expect(text()).not.toContain("Available on Monday");
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      " MONDAY ",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(text()).toContain("Sender 48");
  expect(text()).not.toContain("Sender 9");
  expect(text()).toContain("Review draft");
  expect(readToday).toHaveBeenCalledTimes(1);
  await act(async () => button("Available on Monday").click());
  expect(onNavigate).toHaveBeenCalledWith(
    "/app?view=inbox&role=role-thread-g1&mailThread=thread-48&mailMessage=message-48",
  );
  await act(async () => button("No reply needed").click());
  expect(markHandled).toHaveBeenCalledWith({
    threadKey: "thread-48",
    throughIncomingAt: replies[48]!.at,
  });
  expect(text()).toContain("No results");
  readToday.mockResolvedValue(today([{ ...replies[48], at: "2026-12-16T11:00:00Z" }]));
  await act(async () => root.render(page(1)));
  expect(text()).toContain("Available on Monday");
});

it("keeps decisions visible beside a backlog and handles only the expanded thread", async () => {
  readToday.mockResolvedValue(
    today([
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: "reply",
        roleId: "role-thread-g1",
        roleTitle: "Staff Engineer",
        threadKey: `thread-${i}`,
        providerMessageId: `message-${i}`,
        from: `Sender ${i}`,
        subject: `Subject ${i}`,
        at: "2026-12-15T10:00:00Z",
      })),
      reminder("follow", "Check for a reply", null, "2020-01-01T00:00:00Z"),
    ]),
  );
  markHandled.mockResolvedValue({ ok: true });
  await render({ readCacheScope: "alice" });
  expect(text()).toContain("Today7");
  expect(text()).toContain("Check for a reply");
  expect(text()).toContain("Sender 0");
  expect(text()).not.toContain("Sender 5");
  await act(async () => button("Next page").click());
  expect(text()).toContain("Sender 5");
  expect(text()).not.toContain("Sender 0");
  await render({ readCacheScope: "bob" });
  expect(text()).toContain("Sender 0");
  await render({ readCacheScope: "alice" });
  expect(text()).toContain("Sender 5");
  await act(async () => button("Reply details for Sender 5").click());
  await act(async () => button("No reply needed").click());
  expect(markHandled).toHaveBeenLastCalledWith({
    threadKey: "thread-5",
    throughIncomingAt: "2026-12-15T10:00:00Z",
  });
  expect(text()).toContain("Today6");
  expect(text()).toContain("Sender 0");
  expect(text()).not.toContain("Sender 5");
});

it("lists everything waiting on the recruiter in one Today count and opens each", async () => {
  readToday.mockResolvedValue(
    today([
      reminder("late", "Send Ada the brief", null, "2020-01-01T00:00:00Z"),
      {
        kind: "reply",
        roleId: "role-thread-g1",
        roleTitle: "Staff Engineer",
        threadKey: "thread-key",
        providerMessageId: "m1",
        from: "Casey <casey@example.com>",
        subject: "Salary?",
        at: "2026-12-15T10:00:00Z",
      },
      {
        kind: "card",
        card: "approval",
        messageId: "msg-1",
        groupId: "g2",
        groupName: "Product Designer",
        roleId: "role-thread-g2",
        title: "Send first email to Ben",
        at: "2026-12-15T09:00:00Z",
      },
    ]),
  );
  markHandled.mockResolvedValue({ ok: true });
  await render();
  const list = container.querySelector('ul[aria-label="Today"]')!;
  expect(container.querySelector("h2")?.textContent).toBeDefined();
  expect(text()).toContain("Today3");
  expect(list.children).toHaveLength(3);
  // The card opens stacked over the page (Shell's listener), to be answered there.
  const card = [...list.querySelectorAll("a[data-stacked-conversation]")].find((link) =>
    link.textContent?.includes("Send first email to Ben"),
  );
  expect(card?.getAttribute("href")).toBe("/app/g/g2?m=msg-1");
  await act(async () => button("Casey").click());
  expect(onNavigate).toHaveBeenLastCalledWith(
    "/app?view=inbox&role=role-thread-g1&mailThread=thread-key&mailMessage=m1",
  );
  await act(async () => button("Reply details for Casey <casey@example.com>").click());
  await act(async () => button("No reply needed").click());
  expect(markHandled).toHaveBeenCalledWith({
    threadKey: "thread-key",
    throughIncomingAt: "2026-12-15T10:00:00Z",
  });
  expect(text()).toContain("Today2");
});

it("counts an approved send that failed, and lists starred people and started drafts apart", async () => {
  localStorage.setItem(
    "rakazo.cardDraft.review:role-thread-g1:1",
    JSON.stringify({ index: 2, marks: { a: { mark: "good" }, b: { mark: "not_fit" }, c: {} } }),
  );
  localStorage.setItem(
    "rakazo.cardDraft.note:new:role-thread-g2:sourced:linkedin:/in/ada",
    JSON.stringify("Call went well"),
  );
  localStorage.setItem("rakazo.cardDraft.msg-1:0", JSON.stringify({ answer: "half" }));
  readToday.mockResolvedValue(
    today(
      [
        {
          kind: "failed_send",
          effectId: "effect-1",
          messageId: "msg-9",
          groupId: "g1",
          groupName: "Staff Engineer",
          roleId: "role-thread-g1",
          title: "Send first email to Kai",
          at: "2026-12-15T09:00:00Z",
        },
        {
          kind: "card",
          card: "question",
          messageId: "msg-1",
          groupId: "g2",
          groupName: "Product Designer",
          roleId: "role-thread-g2",
          title: "Which city?",
          at: "2026-12-15T09:00:00Z",
        },
      ],
      [],
      [],
      [
        {
          candidateKey: "sourced:linkedin:/in/ben",
          roleId: null,
          roleTitle: "Product Designer",
          groupId: "g2",
          name: "Ben Ray",
          reason: "Great portfolio",
          starredAt: "2026-12-15T08:00:00Z",
        },
      ],
    ),
  );
  clearFailedSend.mockResolvedValue({ ok: true });
  try {
    await render();
    expect(text()).toContain("Today2");
    expect(container.querySelector('ul[aria-label="Today"]')?.textContent).toContain("Draft");
    const starred = container.querySelector('ul[aria-label="Starred, no next step"]')!;
    expect(starred.textContent).toContain("Ben Ray");
    expect(starred.textContent).toContain("Keep warm · Great portfolio");
    await act(async () => button("Ben Ray").click());
    expect(onNavigate).toHaveBeenLastCalledWith(
      "/app/g/g2?view=contacts&detail=contact.sourced%3Alinkedin%3A%2Fin%2Fben",
    );
    const drafts = container.querySelector('ul[aria-label="Continue where you left off"]')!;
    expect(drafts.textContent).toContain("Review of the first people · 2 marked");
    expect(drafts.textContent).toContain("A note you started");
    await act(async () => button("Didn't send").click());
    expect(onNavigate).toHaveBeenLastCalledWith("/app/g/g1?view=conversation&m=msg-9");
    await act(async () => button("Clear Send first email to Kai").click());
    expect(clearFailedSend).toHaveBeenCalledWith({ effectId: "effect-1" });
    expect(text()).toContain("Today1");
  } finally {
    localStorage.clear();
  }
});

it("never reports an empty Today when a source could not be read", async () => {
  readToday.mockResolvedValue(today([], [], ["mail"]));
  await render();
  expect(text()).toContain("Could not read email. The list may be missing items.");
  expect(text()).not.toContain("Nothing needs you right now.");
});

it("shows an error with retry when no role can be read", async () => {
  getWorkspace.mockRejectedValue(new Error("down"));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not load your overview.",
  );
  getWorkspace.mockImplementation(async ({ threadId }: { threadId: string }) => ({
    role: { id: `role-${threadId}` },
  }));
  await act(async () => button("Retry").click());
  expect(container.querySelector('[aria-label="Outreach funnel"]')).not.toBeNull();
});

it("flags roles whose outreach could not be read and keeps the rest", async () => {
  roleCampaign.mockRejectedValueOnce(new Error("down"));
  await render();
  expect(text()).toContain("Some roles could not be read.");
  expect(container.querySelector('[aria-label="Outreach funnel"]')).not.toBeNull();
});

it("shows an empty overview when no role is bound yet", async () => {
  getWorkspace.mockResolvedValue(null);
  await render();
  expect(text()).toContain("No roles yet. Click New role and paste the job description, or send it to Kruit.");
  expect(listCandidates).not.toHaveBeenCalled();
});

it("marks a due reminder done and lists later ones apart", async () => {
  readToday.mockResolvedValue(
    today(
      [reminder("late", "Send Ada the brief", null, "2020-01-01T00:00:00Z")],
      [reminder("later", "Check in with Ben", "role-thread-g1", "2999-01-01T00:00:00Z")],
    ),
  );
  updateReminder.mockResolvedValue({});
  await render();
  expect(container.querySelector('ul[aria-label="Today"]')?.textContent).toContain("Overdue");
  const later = container.querySelector('ul[aria-label="Later"]')!;
  expect(later.textContent).toContain("Check in with Ben");
  expect(later.textContent).toContain("Staff Engineer");
  await act(async () => button("Mark Send Ada the brief done").click());
  expect(updateReminder).toHaveBeenCalledWith({ id: "late", status: "done" });
  expect(text()).not.toContain("Send Ada the brief");
  expect(text()).toContain("Nothing needs you right now.");
});

it("shows a retry when Today cannot load", async () => {
  readToday.mockRejectedValueOnce(new Error("down"));
  await render();
  expect(text()).toContain("Could not load Today.");
  await act(async () => button("Retry").click());
  expect(text()).toContain("Nothing needs you right now.");
});

it("keeps a local To-do search through a failed continuation and retry", async () => {
  const reply = (index: number) => ({
    kind: "reply", roleId: "role-thread-g1", roleTitle: "Busy", threadKey: `busy-${index}`,
    providerMessageId: `message-${index}`, from: `Sender ${index}`, subject: "Question",
    at: "2026-12-15T10:00:00Z",
  });
  readToday.mockResolvedValueOnce({
    ...today(Array.from({ length: 50 }, (_, i) => reply(i + 1))), nextReplyCursor: "account-next",
  }).mockResolvedValueOnce(today([], [], ["mail"])).mockResolvedValueOnce(today([reply(51)]));
  await act(async () => root.render(
    <TodoPage groups={groups} readCacheScope="alice" refreshSignal={0} onNavigate={onNavigate} />,
  ));
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  expect(search.placeholder).toBe("Search loaded replies…");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Sender 51");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(text()).toContain("No results in loaded replies");
  await act(async () => button("Load more replies").click());
  expect(text()).toContain("Showing 0 of 50 loaded replies");
  await act(async () => button("Retry loading more replies").click());
  expect(readToday).toHaveBeenLastCalledWith({ roleId: undefined, replyCursor: "account-next" });
  expect(text()).toContain("Sender 51");
  expect(text()).not.toContain("Sender 1");
});

it("opens the next batch of a busy project's replies in one click", async () => {
  const roleId = "role-thread-g2";
  const reply = (index: number) => ({
    kind: "reply", roleId, roleTitle: "Busy", threadKey: `busy-${index}`,
    providerMessageId: `message-${index}`, from: `Sender ${index}`, subject: "Question",
    at: "2026-12-15T10:00:00Z",
  });
  readToday.mockImplementation(async (input?: { roleId?: string; replyCursor?: string }) =>
    input?.replyCursor
      ? { ...today([reply(51)]), nextReplyCursor: null }
      : { ...today(Array.from({ length: 50 }, (_, i) => reply(i + 1))), nextReplyCursor: input?.roleId ? "busy-next" : "account-next" },
  );
  await render();
  await select("Project", "g2");
  expect(text()).toContain("50 replies loaded");
  await act(async () => button("Load more replies").click());
  expect(readToday).toHaveBeenLastCalledWith({ roleId, replyCursor: "busy-next" });
  expect(text()).toContain("51 replies to review");
  expect(text()).not.toContain("Load more replies");
  await act(async () => button("Sender 51").click());
  expect(onNavigate).toHaveBeenCalledWith("/app?view=inbox&role=role-thread-g2&mailThread=busy-51&mailMessage=message-51");
});

it("loads the selected project's own replies when older mail fills the account page", async () => {
  const reply = (index: number, roleId: string) => ({
    kind: "reply", roleId, roleTitle: roleId, threadKey: `thread-${index}`,
    providerMessageId: `message-${index}`, from: `Sender ${index}`, subject: `Question ${index}`,
    at: "2026-12-15T10:00:00Z",
  });
  readToday.mockImplementation(async (input?: { roleId: string }) =>
    input?.roleId === "role-thread-g2"
      ? today([reply(51, "role-thread-g2")])
      : { ...today(Array.from({ length: 50 }, (_, i) => reply(i, "role-thread-g1"))), nextReplyCursor: "account-next" },
  );
  await render();
  await select("Project", "g2");
  expect(readToday).toHaveBeenLastCalledWith({ roleId: "role-thread-g2" });
  expect(text()).toContain("Sender 51");
  expect(text()).not.toContain("Sender 0");
  await act(async () => button("Sender 51").click());
  expect(onNavigate).toHaveBeenCalledWith(
    "/app?view=inbox&role=role-thread-g2&mailThread=thread-51&mailMessage=message-51",
  );
  await select("Project", "");
  expect(text()).toContain("Sender 0");
  expect(text()).not.toContain("Sender 51");
});

it("filters project totals, recent roles, and tasks without starting more reads", async () => {
  listCandidates.mockImplementation(async ({ roleId }: { roleId: string }) => ({
    items: [{ shortlisted: true, shortlistedAt: new Date().toISOString() }],
    total: roleId === "role-thread-g1" ? 3 : 7,
  }));
  readToday.mockResolvedValue(
    today(
      [],
      [
        reminder("one", "First project task", "role-thread-g1", "2999-01-01T00:00:00Z"),
        reminder("two", "Second project task", "role-thread-g2", "2999-01-01T00:00:00Z"),
        reminder("personal", "Personal task", null, "2999-01-01T00:00:00Z"),
      ],
    ),
  );
  await render();
  expect(container.querySelector('[aria-label="Outreach funnel"] li')?.textContent).toBe(
    "Shortlisted10 ",
  );
  await select("Project", "g2");
  expect(container.querySelector('[aria-label="Outreach funnel"] li')?.textContent).toBe(
    "Shortlisted7 ",
  );
  expect(
    [...container.querySelectorAll('[aria-label="Recents"] button')].map(
      (item) => item.textContent,
    ),
  ).toEqual([expect.stringContaining("Product Designer")]);
  const tasks = container.querySelector('ul[aria-label="Later"]')!;
  expect(tasks.textContent).toContain("Second project task");
  expect(tasks.textContent).not.toContain("First project task");
  expect(tasks.textContent).not.toContain("Personal task");
  expect(getWorkspace).toHaveBeenCalledTimes(2);
  expect(listCandidates).toHaveBeenCalledTimes(2);
  expect(readToday).toHaveBeenCalledTimes(1);
  await select("Project", "");
  expect(text()).toContain("Personal task");
});

it("filters recorded shortlist dates without relabeling all-time funnel data", async () => {
  const current = new Date();
  const older = new Date(current);
  older.setDate(older.getDate() - 42);
  const future = new Date(current);
  future.setDate(future.getDate() + 1);
  listCandidates.mockResolvedValue({
    items: [
      { shortlisted: true, shortlistedAt: current.toISOString() },
      { shortlisted: true, shortlistedAt: older.toISOString() },
      { shortlisted: true, shortlistedAt: future.toISOString() },
      { shortlisted: true, shortlistedAt: null },
    ],
    total: 4,
  });
  await render({ groups: [groups[0]!] });
  expect(container.querySelector('[data-testid="weekly-shortlist-total"]')?.textContent).toBe("1");
  expect(text()).toContain("1 without a recorded date");
  const funnel = container.querySelector('[aria-label="Outreach funnel"]')!;
  const before = funnel.textContent;
  expect(before).toContain("Current totals · all dates");
  await select("Shortlist period", "8");
  expect(container.querySelector('[data-testid="weekly-shortlist-total"]')?.textContent).toBe("2");
  expect(container.querySelectorAll('[aria-label="Shortlisted profiles"] li')).toHaveLength(8);
  expect(funnel.textContent).toBe(before);
  expect(listCandidates).toHaveBeenCalledTimes(1);
});

it("keeps an unproven interest total unknown while counting stored mail", async () => {
  roleCampaign.mockResolvedValue({
    status: "ready",
    serverId: "fixture",
    campaign: { id: "campaign", status: 1 },
    leads: [
      { status: 1, interestStatus: null },
      { status: 3, interestStatus: 2 },
    ],
  });
  await render({ groups: [groups[0]!] });
  const funnel = container.querySelector('[aria-label="Outreach funnel"]')!;
  expect(funnel.textContent).toContain("Contacted2 ");
  expect(funnel.textContent).toContain("Interested—Unknown");
  expect(funnel.textContent).not.toContain("%");
  // These populations are not a shared cohort: render counts without relative bar heights.
  expect(funnel.querySelector('[style*="height"]')).toBeNull();
  expect(funnel.querySelectorAll('button[aria-label^="Inspect "]')).toHaveLength(4);
});

it("keeps every week inspectable while sparsely labeling longer chart windows", async () => {
  await render();
  const chart = container.querySelector('[aria-label="Shortlisted profiles"]')!;
  for (const count of [4, 8, 12]) {
    await select("Shortlist period", String(count));
    const weeks = [...chart.querySelectorAll("ol button")];
    const labels = [...chart.querySelectorAll('[data-testid="weekly-shortlist-tick"]')];
    expect(weeks).toHaveLength(count);
    expect(labels).toHaveLength(4);
    expect(weeks[0]?.contains(labels[0]!)).toBe(true);
    expect(weeks.at(-1)?.contains(labels.at(-1)!)).toBe(true);
    const labeledIndexes = weeks.flatMap((week, index) =>
      week.querySelector('[data-testid="weekly-shortlist-tick"]') ? [index] : [],
    );
    if (count > 4)
      expect(labeledIndexes.slice(1).every((index, i) => index - labeledIndexes[i]! >= 2)).toBe(
        true,
      );
  }
});

it("keeps a missing project's metrics partial and offers retry instead of a false empty state", async () => {
  getWorkspace.mockImplementation(async ({ threadId }: { threadId: string }) => {
    if (threadId === "thread-g2") throw new Error("unavailable");
    return { role: { id: `role-${threadId}` } };
  });
  await render();
  expect(container.querySelector('[aria-label="Outreach funnel"] li')?.textContent).toBe(
    "Shortlisted≥3Partial data",
  );
  await select("Project", "g1");
  expect(container.querySelector('[aria-label="Outreach funnel"] li')?.textContent).toBe(
    "Shortlisted3 ",
  );
  expect(text()).not.toContain("Some roles could not be read.");
  await select("Project", "g2");
  expect(text()).toContain("Could not load your overview.");
  expect(text()).not.toContain("No roles yet");
});

it("opens the source project from selected metric and weekly-chart breakdowns", async () => {
  await render();
  const funnel = container.querySelector<HTMLElement>('[aria-label="Outreach funnel"]')!;
  await act(async () =>
    funnel.querySelector<HTMLButtonElement>('button[aria-label="Inspect Shortlisted"]')!.click(),
  );
  let projects = [
    ...funnel.querySelectorAll<HTMLButtonElement>('ul[aria-label="Projects"] button'),
  ];
  expect(projects.map((item) => item.textContent)).toEqual([
    "Staff Engineer3",
    "Product Designer3",
  ]);
  await act(async () => projects[1]!.click());
  expect(onOpenRole).toHaveBeenLastCalledWith("g2", "shortlist");
  await act(async () =>
    funnel.querySelector<HTMLButtonElement>('button[aria-label="Inspect Contacted"]')!.click(),
  );
  projects = [...funnel.querySelectorAll<HTMLButtonElement>('ul[aria-label="Projects"] button')];
  expect(projects.map((item) => item.textContent)).toEqual([
    "Staff EngineerView role records2",
    "Product DesignerView role records2",
  ]);
  const chart = container.querySelector<HTMLElement>('[aria-label="Shortlisted profiles"]')!;
  const weeks = [...chart.querySelectorAll<HTMLButtonElement>("ol button")];
  await act(async () => weeks.at(-1)!.click());
  const sourceProjects = [
    ...chart.querySelectorAll<HTMLButtonElement>('ul[aria-label="Projects"] button'),
  ];
  expect(sourceProjects.map((item) => item.textContent)).toEqual([
    "Staff Engineer1",
    "Product Designer1",
  ]);
  await act(async () => sourceProjects[0]!.click());
  expect(onOpenRole).toHaveBeenLastCalledWith(
    "g1",
    "contacts",
    expect.objectContaining({ kind: "shortlisted-week", roleId: "role-thread-g1" }),
  );
  const filter = onOpenRole.mock.calls.at(-1)![2];
  expect(Date.parse(filter.from)).toBeLessThanOrEqual(Date.now());
  expect(Date.parse(filter.before)).toBeGreaterThan(Date.now());
  expect(Date.parse(filter.observedThrough)).toBeLessThanOrEqual(Date.now());
});

it("rejects a late overview response from the previous account scope and resets its project filter", async () => {
  let release: ((value: unknown) => void) | undefined;
  listCandidates.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await render({ groups: [groups[0]!], readCacheScope: "old-account" });
  await select("Project", "g1");
  listCandidates.mockResolvedValue({ items: [], total: 2 });
  await render({ groups: [groups[1]!], readCacheScope: "new-account" });
  expect(container.querySelector<HTMLSelectElement>('select[aria-label="Project"]')?.value).toBe(
    "",
  );
  expect(container.querySelector('[aria-label="Outreach funnel"] li')?.textContent).toBe(
    "Shortlisted2 ",
  );
  await act(async () => release?.({ items: [], total: 99 }));
  expect(container.querySelector('[aria-label="Outreach funnel"] li')?.textContent).toBe(
    "Shortlisted2 ",
  );
  expect(text()).not.toContain("Staff Engineer");
});

it.each([
  ["Shortlisted", "shortlist"],
  ["Contacted", "sequence"],
  ["Replied", "inbox"],
  ["Interested", "contacts"],
])("opens %s evidence in the same role's %s tab", async (label, view) => {
  await render();
  const funnel = container.querySelector<HTMLElement>('[aria-label="Outreach funnel"]')!;
  await act(async () =>
    funnel.querySelector<HTMLButtonElement>(`button[aria-label="Inspect ${label}"]`)!.click(),
  );
  const projects = funnel.querySelectorAll<HTMLButtonElement>('ul[aria-label="Projects"] button');
  await act(async () => projects[1]!.click());
  expect(onOpenRole).toHaveBeenLastCalledWith("g2", view);
  if (label !== "Shortlisted") {
    expect(funnel.textContent).toContain("View role records");
    expect(funnel.textContent).toContain(
      "The destination is not filtered to this metric’s exact candidates.",
    );
  }
});

it.each(["booked"])(
  "shows future %s recorded bookings and opens their exact role Interview",
  async (bookingStatus) => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    correspondence.mockImplementation(async ({ groupId }: { groupId: string }) => ({
      roleId: `role-thread-${groupId}`,
      status: "ready",
      partial: groupId === "g2",
      events: [
        {
          id: "confirmed",
          kind: "event",
          status: bookingStatus,
          start: future,
          title: `Confirmed ${groupId}`,
        },
        { id: "cancelled", kind: "event", status: "cancelled", start: future, title: "Cancelled" },
        { id: "pending", kind: "event", status: "pending", start: future, title: "Pending" },
        {
          id: "availability",
          kind: "availability",
          status: "booked",
          start: future,
          title: "Free slot",
        },
        { id: "unknown", kind: "event", status: null, start: future, title: "Unknown status" },
        {
          id: "past",
          kind: "event",
          status: "booked",
          start: "2000-01-01T00:00:00Z",
          title: "Past",
        },
      ],
    }));
    await render();
    const list = container.querySelector('[aria-label="Upcoming interviews"]')!;
    expect(list.querySelectorAll("li")).toHaveLength(2);
    expect(list.textContent).not.toMatch(/Cancelled|Pending|Free slot|Unknown status|Past/);
    await act(async () => list.querySelectorAll<HTMLButtonElement>("button")[1]!.click());
    expect(onOpenRole).toHaveBeenLastCalledWith("g2", "interview", undefined, "confirmed");
    expect(text()).toContain("Some calendars are unavailable.");
    await select("Project", "g1");
    expect(list.querySelectorAll("li")).toHaveLength(1);
    expect(text()).not.toContain("Some calendars are unavailable.");
  },
);
it("does not present another role's retained calendar events as this role's bookings", async () => {
  correspondence.mockResolvedValue({
    roleId: "other-role",
    status: "ready",
    partial: false,
    events: [
      {
        id: "wrong",
        kind: "event",
        status: "booked",
        title: "Wrong role",
        start: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ],
  });
  await render();
  expect(container.querySelector('[aria-label="Upcoming interviews"]')!.textContent).not.toContain(
    "Wrong role",
  );
  expect(text()).toContain("Some calendars are unavailable.");
});

it("opens with the last finished numbers while a fresh read is still running", async () => {
  await render({ readCacheScope: "account-a" });
  const funnel = () => container.querySelector('[aria-label="Outreach funnel"]')?.textContent;
  expect(funnel()).toContain("Shortlisted6");
  await act(async () => root.unmount());
  root = createRoot(container);
  overview.mockReturnValue(new Promise(() => undefined));
  await render({ readCacheScope: "account-a" });
  expect(funnel()).toContain("Shortlisted6");
  // Calendar events are never kept in the browser store.
  expect(localStorage.getItem("rakazo:home-overview:account-a")).not.toContain('"start"');
  await act(async () => root.unmount());
  root = createRoot(container);
  await render({ readCacheScope: "account-b" });
  expect(container.querySelectorAll('[role="status"]').length).toBeGreaterThan(0);
});

it("pages a long role breakdown ten at a time", async () => {
  const many = Array.from({ length: 12 }, (_, index) =>
    group(`m${index}`, `Role ${index}`, "2026-10-20T00:00:00Z"),
  );
  await render({ groups: many });
  const funnel = container.querySelector<HTMLElement>('[aria-label="Outreach funnel"]')!;
  await act(async () =>
    funnel.querySelector<HTMLButtonElement>('button[aria-label="Inspect Shortlisted"]')!.click(),
  );
  const rows = () => funnel.querySelectorAll('ul[aria-label="Projects"] li');
  expect(rows()).toHaveLength(10);
  await act(async () => button("Page 2").click());
  expect(rows()).toHaveLength(2);
});

it("keeps each arrived role for the next visit even when the read never finishes", async () => {
  overview.mockImplementation(async () =>
    (async function* () {
      yield {
        kind: "role" as const,
        role: {
          groupId: "g1",
          roleId: "role-thread-g1",
          shortlisted: 4,
          shortlistedDates: [],
          contacted: null,
          replied: null,
          interested: null,
          incomplete: true,
          bookings: [],
          bookingUnknown: true,
        },
      };
      await new Promise(() => undefined);
    })(),
  );
  await render({ readCacheScope: "account-c" });
  expect(localStorage.getItem("rakazo:home-overview:account-c")).toContain('"shortlisted":4');
});
