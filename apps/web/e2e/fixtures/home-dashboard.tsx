import { I18nProvider } from "@lingui/react";
import type { Group } from "@rakazo/contracts";
import { streamRecruitingOverview } from "@rakazo/core";
import { createRoot } from "react-dom/client";
import { bootstrapI18n, i18n } from "../../src/shared/i18n";
import { applyUiAppearance } from "../../src/shared/ui-appearance";
import { HomeDashboard } from "../../src/features/recruiting/HomeDashboard";
import "../../src/styles.css";

// Local synthetic records only. No application or provider requests leave this fixture.
const groups = [
  {
    id: "g1",
    threadId: "thread-g1",
    roleId: "role-thread-g1",
    name: "Staff Platform Engineer",
    updatedAt: "2026-10-23T09:00:00Z",
    archivedAt: null,
  },
  {
    id: "g2",
    threadId: "thread-g2",
    roleId: "role-thread-g2",
    name: "Product Design Lead · International Customer Experience and Research",
    updatedAt: "2026-10-22T09:00:00Z",
    archivedAt: null,
  },
] as Group[];
const date = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const requests: string[] = [];
const state = { requests, opened: "" };
Object.assign(window, { homeDashboardFixture: state });
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.includes("/rpc/")) return realFetch(input, init);
  const request =
    input instanceof Request ? input : new Request(new URL(url, location.origin), init);
  const path = new URL(request.url).pathname.replace(/^\/rpc\//, "");
  const { json: value = {} } = (await request.clone().json()) as { json?: Record<string, unknown> };
  requests.push(path);
  // Home's one overview read, composed on the server from the per-role reads answered below.
  if (path === "recruiting/overview") {
    const local = async (route: string, json: Record<string, unknown>) =>
      (await (
        await window.fetch(`/rpc/${route}`, { method: "POST", body: JSON.stringify({ json }) })
      ).json()) as { json: never };
    const events = [];
    for await (const event of streamRecruitingOverview(
      groups,
      {
        roleId: async (group) => `role-${group.threadId}`,
        saved: async (roleId) => {
          const page = (await local("recruiting/listCandidates", { roleId })).json as {
            total: number;
            items: { shortlistedAt: string | null }[];
          };
          return {
            shortlist: { total: page.total, dates: page.items.map((item) => item.shortlistedAt) },
            contacted: roleId === "role-thread-g1" ? 3 : 1,
            replied: roleId === "role-thread-g1" ? 2 : 1,
          };
        },
        campaign: async (group) =>
          (await local("recruiting/roleCampaign", { groupId: group.id })).json,
        calendar: async () => ({ status: "not_checked", connections: [] }) as never,
      },
      new AbortController().signal,
    ))
      events.push(event);
    return new Response(
      [...events.map((event) => `event: message\ndata: ${JSON.stringify({ json: event })}\n\n`),
        "event: done\ndata: {}\n\n"].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  let result: unknown;
  if (path === "recruiting/getWorkspace") result = { role: { id: `role-${value.threadId}` } };
  else if (path === "recruiting/listCandidates") {
    const days = value.roleId === "role-thread-g1" ? [0, 2, 8, 20, 42, null] : [3, 11, 27, 35, 55];
    result = {
      items: days.map((day) => ({
        shortlisted: true,
        shortlistedAt: day === null ? null : date(day),
      })),
      total: days.length,
      nextCursor: null,
    };
  } else if (path === "recruiting/roleCampaign")
    result =
      value.groupId === "g1"
        ? {
            status: "ready",
            leadsComplete: true,
            campaign: { id: "fixture-campaign", status: 1 },
            leads: [
              { candidateKey: null, email: "first@example.test", status: 1, interestStatus: null },
              { candidateKey: null, email: "second@example.test", status: 3, interestStatus: 2 },
            ],
          }
        : { status: "none", campaign: null, leads: [] };
  else if (path === "recruiting/today/read") {
    const reminder = (id: string, roleId: string, title: string, dueAt: string) => ({
      kind: "reminder",
      roleTitle: null,
      reminder: {
        id,
        roleId,
        candidateKey: null,
        title,
        note: null,
        dueAt,
        status: "open",
        completedAt: null,
        createdBy: "user",
        createdAt: date(-3),
        noReply: null,
        outcome: null,
      },
    });
    result = {
      now: [
        reminder("task-1", "role-thread-g1", "Review the platform shortlist", date(1)),
        ...Array.from({ length: 6 }, (_, index) => ({
          kind: "reply",
          roleId: "role-thread-g2",
          roleTitle: groups[1]!.name,
          threadKey: `thread-${index}`,
          providerMessageId: `message-${index}`,
          from: `Design applicant ${index + 1} <design.applicant.${index + 1}@example.test>`,
          subject: "Can we talk on Friday afternoon about the product design role?",
          at: date(10 - index),
        })),
      ],
      later: [reminder("task-2", "role-thread-g2", "Prepare design interview questions", date(-1))],
      starredWithoutNextStep: [
        {
          candidateKey: "sourced:linkedin:/in/riley-example",
          roleId: null,
          roleTitle: "Platform Engineer",
          groupId: "g1",
          name: "Riley Example",
          reason: "Strong platform work",
          starredAt: date(-2),
        },
      ],
      unavailable: [],
      checkedAt: date(0),
    };
  }
  else if (path === "recruiting/reminders/update") result = { id: value.id, status: "done" };
  else throw new Error(`Unexpected fixture request: ${path}`);
  return new Response(JSON.stringify({ json: result }), {
    headers: { "content-type": "application/json" },
  });
};
applyUiAppearance("light");
void bootstrapI18n("en").then(() =>
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <main className="flex h-dvh min-w-0 bg-background text-foreground">
        <HomeDashboard
          userName="Jordan Example"
          groups={groups}
          readCacheScope="fixture-account"
          onOpenRole={(id) => {
            state.opened = id;
          }}
          onNavigate={(href) => {
            state.opened = href;
          }}
        />
      </main>
    </I18nProvider>,
  ),
);
