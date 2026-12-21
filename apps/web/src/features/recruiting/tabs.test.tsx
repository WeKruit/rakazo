import "../../shared/query.test-support";
// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { InfiniteQueryObserver } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const roleCandidates = vi.hoisted(() => vi.fn());
const listCandidates = vi.hoisted(() => vi.fn());
const crmData = vi.hoisted(() => vi.fn());
const correspondence = vi.hoisted(() => vi.fn());
const roleCampaign = vi.hoisted(() => vi.fn());
// A failure here stands for exhausted retries unless a test turns real retries on.
const readRetries = vi.hoisted(() => ({ real: false }));
vi.mock("../../shared/read-retry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/read-retry")>();
  return {
    ...actual,
    retryTransientRead: async <T,>(read: () => Promise<T>, signal?: AbortSignal) =>
      readRetries.real ? actual.retryTransientRead(read, signal) : read(),
  };
});
vi.mock("../../shared/rpc", () => ({
  rpc: { recruiting: { listCandidates, roleCandidates, crmData, correspondence, roleCampaign } },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, other }: { value: number; other: string }) => other.replace("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import {
  clearRecruitingReads,
  createRecruitingReadCache,
} from "../../shared/recruiting-read-cache";
import { RecruitingChatContextProvider } from "../chat/recruiting-chat-context";
import { ContactsTab } from "./ContactsTab";
import type { RecruitingDetailController } from "./detail";
import { RecruitingDetailProvider } from "./detail";
import { InboxWithReply, replyStatus } from "./InboxTab";
import { InterviewTab } from "./InterviewTab";
import { InboxTab, SequenceTab } from "./index";
import { RoleCampaignCard } from "./SequenceTab";
import { LoadMore, OpenConnectionsContext, useKeyedPages } from "./shared";

const ORG = "00000000-0000-4000-8000-000000000001";
const ROLE = "00000000-0000-4000-8000-000000000002";
const CLIENT = "00000000-0000-4000-8000-000000000003";
const ADA = "00000000-0000-4000-8000-00000000000a";
const BEN = "00000000-0000-4000-8000-00000000000b";
const target = {
  mcpServerId: "crm-source",
  serverRevision: 3,
  organizationId: ORG,
  crmRoleId: ROLE,
  crmClientId: CLIENT,
  clientLabel: "Acme",
  roleLabel: "Staff Engineer",
};
const source = { serverId: "crm-source", serverRevision: 3, name: "CRM", organizationId: ORG };
const checkedAt = "2026-10-22T10:00:00Z";
function person(candidateId: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    candidateId,
    name,
    email: `${name.toLowerCase()}@example.com`,
    phone: null,
    linkedinUrl: `https://www.linkedin.com/in/${name.toLowerCase()}/`,
    location: "Remote",
    title: "Engineer",
    stage: "screening",
    contactStatus: "email_found",
    outreachStatus: "replied",
    roleSpecId: ROLE,
    legacyClientLabel: "Acme",
    legacyRoleLabel: "Staff Engineer",
    ...extra,
  };
}
const candidatesPage = {
  operation: "candidates",
  source,
  checkedAt,
  scope: "organization",
  selectedRole: null,
  items: [person(ADA, "Ada"), person(BEN, "Ben", { outreachStatus: "not_contacted" })],
  total: 2,
  offset: 0,
  nextOffset: null,
};
const savedCorrespondence = {
  roleId: "role-1",
  status: "ready",
  checkedAt,
  connectionChanged: false,
  connections: [],
  emails: [],
  events: [],
  contacts: [],
  partial: false,
};

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listCandidates.mockResolvedValue({ crmTarget: { bindingEffectId: "binding", target } });
  correspondence.mockResolvedValue(savedCorrespondence);
});
afterEach(async () => {
  readRetries.real = false;
  await cleanup?.();
  cleanup = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return Object.assign(container, {
    rerender: async (next: ReactNode) => {
      await act(async () => root.render(<MemoryRouter>{next}</MemoryRouter>));
      await settle();
    },
  });
}
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const props = { roleId: "role-1", spaceId: "space-1", conversation: { groupId: "group-1" } };

it("shows a loading indicator while the role binding is read", async () => {
  listCandidates.mockReturnValue(new Promise(() => {}));
  const view = await mount(<ContactsTab {...props} />);
  expect(view.querySelector('[role="status"]')?.textContent).toContain("Loading");
});

it("does not infer an empty candidate pool from a missing CRM binding", async () => {
  listCandidates.mockResolvedValue({ crmTarget: null });
  const view = await mount(<ContactsTab {...props} />);
  expect(view.textContent).not.toContain("No candidate records for this role yet.");
  expect(crmData).not.toHaveBeenCalled();
});

it("keeps imported candidate contact details out of lookup-only cards", async () => {
  crmData.mockResolvedValue(candidatesPage);
  const contact = {
    candidateKey: "offscreen",
    linkedinUrl: "https://linkedin.com/in/offscreen",
    emails: [{ address: "imported@example.test", status: null }],
    phones: [],
    source: "Contact history",
    checkedAt,
    imported: true,
  };
  correspondence.mockResolvedValue({
    ...savedCorrespondence,
    contacts: [
      contact,
      {
        ...contact,
        candidateKey: "lookup-only",
        imported: undefined,
        linkedinUrl: "https://linkedin.com/in/lookup-only",
        emails: [{ address: "lookup@example.test", status: null }],
      },
    ],
  });
  const view = await mount(<ContactsTab {...props} />);
  expect(view.textContent).not.toContain("imported@example.test");
  expect(view.textContent).toContain("lookup@example.test");
});

it("loads saved contacts beyond the first correspondence page", async () => {
  crmData.mockResolvedValue(candidatesPage);
  correspondence.mockImplementation(async ({ cursor }: { cursor?: string }) => ({
    ...savedCorrespondence,
    nextCursor: cursor ? null : "200",
    partial: !cursor,
    contacts: cursor
      ? [
          {
            candidateKey: "later-person",
            linkedinUrl: "https://linkedin.com/in/later-person",
            emails: [{ address: "ada-later@example.test", status: null }],
            phones: [],
            source: "Contact history",
            checkedAt,
          },
        ]
      : [],
  }));
  const view = await mount(<ContactsTab {...props} />);
  expect(correspondence).toHaveBeenCalledWith(expect.objectContaining({ cursor: "200" }));
  expect(view.textContent).toContain("ada-later@example.test");
});

it("lists the role's CRM contacts with stage and saved email status", async () => {
  crmData.mockResolvedValue(candidatesPage);
  correspondence.mockResolvedValue({
    ...savedCorrespondence,
    contacts: [
      {
        candidateKey: "ada-key",
        linkedinUrl: "https://linkedin.com/in/ada",
        emails: [{ address: "ada@work.example.com", status: "valid" }],
        phones: [],
        source: "Lookup",
        checkedAt,
      },
    ],
  });
  const view = await mount(<ContactsTab {...props} />);
  expect(crmData).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: "group-1",
      operation: "candidates",
      serverId: "crm-source",
      organizationId: ORG,
      crmRoleId: ROLE,
    }),
    { signal: expect.any(AbortSignal) },
  );
  const ada = [...view.querySelectorAll("tbody tr")].find((row) =>
    row.textContent?.includes("Ada"),
  );
  expect(ada?.textContent).toContain("Screening");
  // The row shows the saved address in its own Contact column (user 12-15); lookups stay in the panel.
  expect(ada?.textContent).toContain("ada@example.com");
  expect(view.textContent).not.toContain("crm-source");
  expect(view.textContent).not.toContain(ADA);
});

it("shows only exact role campaign associations and withholds unscoped messages", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "roleCampaigns"
      ? {
          operation: "roleCampaigns",
          source,
          checkedAt,
          scope: "stored_role_campaigns",
          crmRoleId: ROLE,
          items: [{ id: "c1", name: "Staff outreach", status: 1, syncedAt: checkedAt }],
          offset: 0,
          nextOffset: null,
        }
      : input.operation === "candidates"
        ? candidatesPage
        : {
            operation: "candidateDetails",
            source,
            checkedAt,
            scope: "stored_candidate_details",
            candidateId: ADA,
            review: null,
            roleTracking: [],
            roleInterests: [],
            campaignAssociations: {
              leadCampaigns: [
                {
                  leadId: "exact",
                  campaignId: "exact",
                  campaign: {
                    id: "exact",
                    name: "Exact role association",
                    crmRoleId: ROLE,
                    clientId: CLIENT,
                    status: 1,
                    syncedAt: checkedAt,
                  },
                },
                {
                  leadId: "other-role",
                  campaignId: "other-role",
                  campaign: {
                    id: "other-role",
                    name: "Other role association",
                    crmRoleId: BEN,
                    clientId: CLIENT,
                    status: 1,
                    syncedAt: checkedAt,
                  },
                },
                {
                  leadId: "other-client",
                  campaignId: "other-client",
                  campaign: {
                    id: "other-client",
                    name: "Other client association",
                    crmRoleId: ROLE,
                    clientId: BEN,
                    status: 1,
                    syncedAt: checkedAt,
                  },
                },
                { leadId: "unknown", campaignId: null, campaign: null },
              ],
              pipelineCampaign: null,
              offset: 0,
              nextOffset: null,
            },
            outbox: [
              {
                id: "00000000-0000-4000-8000-0000000000f1",
                body: "Hi Ada",
                status: "sent",
                polishedBody: null,
                providerMessageId: null,
                error: null,
                createdAt: checkedAt,
                sentAt: checkedAt,
              },
            ],
          },
  );
  const view = await mount(<SequenceTab {...props} />);
  expect(view.textContent).toContain("Replied · 1");
  const ada = [...view.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Ada"),
  )!;
  await act(async () => ada.click());
  await settle();
  expect(view.textContent).toContain("Exact role association");
  expect(view.textContent).not.toContain("Other role association");
  expect(view.textContent).not.toContain("Other client association");
  expect(view.textContent).not.toContain("Sequence not synced");
  expect(view.textContent).not.toContain("Hi Ada");
  expect(view.textContent).toContain("No emails sent yet.");
  const sendActivity = view.querySelector('[aria-label="Recorded send activity"]')!;
  expect(sendActivity.querySelector("ol")).toBeNull();
  expect(sendActivity.querySelector('select[aria-label="Schedule period"]')).toBeNull();
  expect(sendActivity.querySelector('[role="img"]')).toBeNull();
  expect([...view.querySelectorAll("button")].some((b) => /send/i.test(b.textContent ?? ""))).toBe(
    false,
  );
});

it.each([
  { complete: true, leads: [], active: "0", interested: "0" },
  {
    complete: true,
    leads: [{ email: "ada@example.com", status: 1, interestStatus: 2 }],
    active: "1",
    interested: "1",
  },
  {
    complete: false,
    leads: [{ email: "ada@example.com", status: 1, interestStatus: 2 }],
    active: "≥ 1",
    interested: "≥ 1",
  },
  { complete: false, leads: [], active: "—Not reported", interested: "—Not reported" },
])(
  "renders Sequence lead counts with honest coverage: $complete $active",
  async ({ complete, leads, active, interested }) => {
    roleCampaign.mockResolvedValue({
      status: "ready",
      serverId: "source",
      leadsComplete: complete,
      campaign: { id: "c", name: "Campaign", status: 1 },
      leads,
    });
    crmData.mockImplementation(async ({ operation }: { operation: string }) =>
      operation === "candidates"
        ? candidatesPage
        : { operation, source, checkedAt, items: [], offset: 0, nextOffset: null },
    );
    const view = await mount(<SequenceTab {...props} />);
    const values = new Map(
      [...view.querySelectorAll("dl > div")].map((metric) => [
        metric.querySelector("dt")?.textContent,
        metric.querySelector("dd")?.textContent,
      ]),
    );
    expect(values.get("Active")).toBe(active);
    expect(values.get("Interested")).toBe(interested);
    expect(values.get("Contacted")).toBe("—Not reported");
  },
);

it("keeps loaded sequence contacts through a live refresh and revalidates them in place", async () => {
  roleCampaign.mockImplementation(async (input: { leadCursor?: string }) => ({
    status: "ready",
    serverId: "source",
    leadsComplete: true,
    campaign: { id: "c", name: "Campaign", status: 1 },
    leads: [
      input.leadCursor
        ? { email: "ben@example.com", status: 1, interestStatus: null }
        : { email: "ada@example.com", status: 1, interestStatus: null },
    ],
    nextLeadCursor: input.leadCursor ? null : "next-leads",
  }));
  crmData.mockImplementation(async ({ operation }: { operation: string }) =>
    operation === "candidates"
      ? candidatesPage
      : { operation, source, checkedAt, items: [], offset: 0, nextOffset: null },
  );
  const tab = (refreshSignal: number) => (
    <SequenceTab
      {...props}
      refreshSignal={refreshSignal}
      requestedCampaign={{ id: "c", serverId: "source" }}
    />
  );
  const view = await mount(tab(0));
  const more = () =>
    [...view.querySelectorAll("button")].find(
      (button) => button.textContent === "Load more people",
    );
  await act(async () => more()!.click());
  await settle();
  expect(view.textContent).toContain("2 people emailed");
  await view.rerender(tab(1));
  await settle();
  expect(view.textContent).toContain("2 people emailed");
  expect(more()).toBeUndefined();
  expect(roleCampaign.mock.calls.filter(([input]) => input.leadCursor)).toHaveLength(2);
});

const roleMailPage = (supported: boolean, items: unknown[] = []) => ({
  operation: "roleMail",
  source,
  checkedAt,
  scope: "stored_role_correspondence",
  crmRoleId: ROLE,
  supported,
  items,
  offset: 0,
  nextOffset: null,
});
const stored = (id: string, candidateId: string, subject: string, body: string, date: string) => ({
  id,
  providerMessageId: id,
  threadId: null,
  eaccount: "recruiter@example.com",
  campaignId: null,
  direction: "received",
  sender: "someone@example.com",
  recipients: ["recruiter@example.com"],
  subject,
  body,
  date,
  partial: false,
  candidateId,
});

it("shows every candidate's stored mail for the role by default in one read", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? candidatesPage
      : input.operation === "roleMail"
        ? roleMailPage(true, [
            stored("b1", BEN, "From Ben", "Ben body", "2026-10-22T10:00:00Z"),
            stored("a1", ADA, "From Ada", "Ada body", "2026-10-21T10:00:00Z"),
          ])
        : Promise.reject(new Error("unexpected read")),
  );
  const onSelectEmail = vi.fn();
  const view = await mount(<InboxTab {...props} onSelectEmail={onSelectEmail} />);
  await settle();
  expect(crmData).toHaveBeenCalledWith(
    expect.objectContaining({ operation: "roleMail", crmRoleId: ROLE, organizationId: ORG }),
    { signal: expect.any(AbortSignal) },
  );
  expect(crmData.mock.calls.some(([input]) => input.operation === "mail")).toBe(false);
  expect(view.querySelectorAll('ul[aria-label="Candidates"] > li')).toHaveLength(2);
  expect(view.querySelector('section[aria-label="Emails"]')).toBeNull();
  expect(view.textContent).toContain("From Ada");
  expect(view.textContent).toContain("Ben body");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      candidateId: BEN,
      candidateName: "Ben",
      crmRoleId: ROLE,
      email: expect.objectContaining({ subject: "From Ben" }),
    }),
  );
  const ada = view.querySelector('button[aria-label="Ada"]') as HTMLButtonElement;
  await act(async () => ada.click());
  expect(view.textContent).toContain("Ada body");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({ candidateId: ADA, candidateName: "Ada" }),
  );
});

it("retries a transient CRM failure behind the loading state and reports a denial at once", async () => {
  readRetries.real = true;
  crmData.mockRejectedValueOnce(new ORPCError("SERVICE_UNAVAILABLE", { status: 503 }));
  crmData.mockResolvedValue(candidatesPage);
  const view = await mount(<ContactsTab {...props} />);
  expect(view.textContent).not.toContain("Could not load candidate records");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 1_100)));
  expect(view.textContent).toContain("Ada");
  expect(view.textContent).not.toContain("Could not load candidate records");
  await cleanup?.();
  crmData.mockReset();
  crmData.mockRejectedValue(new ORPCError("FORBIDDEN"));
  const denied = await mount(<ContactsTab {...props} />);
  await settle();
  expect(denied.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not load candidate records",
  );
  expect(crmData).toHaveBeenCalledTimes(1);
});

it("shows an error instead of falling back when the role-wide mail read fails", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates" ? candidatesPage : Promise.reject(new Error("denied")),
  );
  const view = await mount(<InboxTab {...props} />);
  await settle();
  expect(view.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not load candidate records",
  );
  expect(crmData.mock.calls.some(([input]) => input.operation === "mail")).toBe(false);
});

it("reads full stored email bodies and exposes the selected email to chat", async () => {
  // A CRM without the role-wide read falls back to one candidate's thread.
  crmData.mockImplementation(async (input: { operation: string; candidateId?: string }) =>
    input.operation === "candidates"
      ? candidatesPage
      : input.operation === "roleMail"
        ? roleMailPage(false)
        : {
            operation: "mail",
            source,
            checkedAt,
            scope: "stored_candidate_correspondence",
            outbox: [],
            candidateId: input.candidateId,
            nativeCorrespondence: [
              {
                status: "sent_recorded",
                email: {
                  id: "receipt-1",
                  sourceId: "native-source",
                  eaccount: "other@example.com",
                  campaignId: null,
                  providerMessageId: "p1",
                  sender: "recruiter@example.com",
                  recipients: ["ada@example.com"],
                  subject: "Staff role",
                  body: "Would you like to talk?",
                  date: "2026-10-20T10:00:00Z",
                  snippet: false,
                },
              },
            ],
            items: [
              {
                id: "m1",
                providerMessageId: "p1",
                threadId: "source-thread",
                eaccount: "recruiter@example.com",
                campaignId: null,
                direction: "sent",
                sender: "recruiter@example.com",
                recipients: ["ada@example.com"],
                subject: "Staff role",
                body: "Would you like to talk?",
                date: "2026-10-20T10:00:00Z",
                partial: false,
              },
              {
                id: "m2",
                providerMessageId: "p2",
                threadId: "source-thread",
                eaccount: "recruiter@example.com",
                campaignId: null,
                direction: "received",
                sender: "ada@example.com",
                recipients: ["recruiter@example.com"],
                subject: "Re: Staff role",
                body: "Yes, next week works.\nThanks",
                date: "2026-10-21T10:00:00Z",
                partial: false,
              },
            ],
            nextCursor: null,
          },
  );
  const onSelectEmail = vi.fn();
  const view = await mount(<InboxTab {...props} onSelectEmail={onSelectEmail} />);
  await settle();
  expect(view.textContent).not.toContain("All candidates");
  expect(view.textContent).toContain("Replied");
  expect(view.textContent).toContain("Yes, next week works.");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      candidateId: ADA,
      candidateName: "Ada",
      crmRoleId: ROLE,
      source: { serverId: "crm-source", serverRevision: 3, organizationId: ORG },
      email: expect.objectContaining({
        subject: "Re: Staff role",
        body: "Yes, next week works.\nThanks",
      }),
    }),
  );
  // Equal provider IDs across sources are distinct; no thread is borrowed from CRM.
  expect(
    view.querySelector<HTMLSelectElement>('select[aria-label="Email thread or message"]')?.options,
  ).toHaveLength(2);
  const first = view.querySelector("details")!;
  await act(async () => {
    first.open = true;
    first.dispatchEvent(new Event("toggle"));
  });
  expect(view.textContent).toContain("Would you like to talk?");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      email: expect.objectContaining({
        id: "crm:m1",
        subject: "Staff role",
        threadId: "source-thread",
        eaccount: "recruiter@example.com",
        campaignId: null,
      }),
    }),
  );
  const selector = view.querySelector<HTMLSelectElement>(
    'select[aria-label="Email thread or message"]',
  )!;
  await act(async () => {
    selector.value = selector.options[1]!.value;
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      email: expect.objectContaining({
        id: JSON.stringify([
          "native",
          "receipt-1",
          "native-source",
          "other@example.com",
          null,
          null,
        ]),
        sourceId: "native-source",
        eaccount: "other@example.com",
        threadId: undefined,
      }),
    }),
  );
});

it("keeps the role inbox conversation scoped to one candidate and drafts the exact older selected message", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? candidatesPage
      : roleMailPage(true, [
          {
            ...stored(
              "b-new",
              BEN,
              "Latest Ben message",
              "Ben current body",
              "2026-10-22T10:00:00Z",
            ),
            threadId: "ben-thread",
          },
          stored("a-new", ADA, "Latest Ada message", "Ada private body", "2026-10-21T10:00:00Z"),
          {
            ...stored(
              "b-old",
              BEN,
              "Original Ben message",
              "Ben original body",
              "2026-10-20T10:00:00Z",
            ),
            direction: "sent",
            threadId: "ben-thread",
          },
        ]),
  );
  const open = vi.fn();
  const onDraftReply = vi.fn();
  const setSelectedContact = vi.fn();
  const controller = { open } as unknown as RecruitingDetailController;
  const view = await mount(
    <RecruitingDetailProvider value={controller}>
      <RecruitingChatContextProvider value={{ setSelectedContact, setSelectedEmail: vi.fn() }}>
        <InboxWithReply {...props} onDraftReply={onDraftReply} />
      </RecruitingChatContextProvider>
    </RecruitingDetailProvider>,
  );
  await settle();
  const conversation = () => view.querySelector('[data-testid="email-conversation"]')!;
  expect(conversation().textContent).toContain("Ben current body");
  expect(conversation().textContent).not.toContain("Ada private body");
  const older = conversation().querySelector("details")!;
  expect(older.open).toBe(false);
  await act(async () => {
    older.open = true;
    older.dispatchEvent(new Event("toggle"));
  });
  expect(conversation().querySelector("article")?.textContent).toContain("Ben original body");
  const draft = [...view.querySelectorAll("button")].filter(
    (button) => button.textContent === "Draft reply",
  );
  expect(draft).toHaveLength(1);
  await act(async () => draft[0]!.click());
  expect(onDraftReply).toHaveBeenLastCalledWith(
    expect.objectContaining({
      candidateId: BEN,
      crmRoleId: ROLE,
      source: { serverId: "crm-source", serverRevision: 3, organizationId: ORG },
      email: expect.objectContaining({
        id: "crm:b-old",
        body: "Ben original body",
        direction: "sent",
        threadId: "ben-thread",
      }),
    }),
  );
  await act(async () =>
    [...conversation().querySelectorAll("button")]
      .find((button) => button.textContent === "Profile")!
      .click(),
  );
  expect(open).toHaveBeenLastCalledWith(
    expect.objectContaining({
      view: "contact",
      person: expect.objectContaining({ candidateId: BEN }),
    }),
  );
  await act(async () => view.querySelector<HTMLButtonElement>('button[aria-label="Ada"]')!.click());
  expect(conversation().textContent).toContain("Ada private body");
  expect(conversation().textContent).not.toContain("Ben original body");
  expect(setSelectedContact).toHaveBeenLastCalledWith({ name: "Ada", reference: ADA });
});

it("uses one rich candidate rail with local search and exact recorded-status filtering", async () => {
  const rich = {
    ...candidatesPage,
    items: [
      person(ADA, "Ada", {
        company: "Example Labs",
        location: "London",
        lastReplyAt: "2026-10-22T10:00:00Z",
        profile: {
          history: [
            { title: "Staff engineer", company: "Earlier Labs", start: "2019", end: "2022" },
          ],
          summary: "Saved summary",
          skills: ["Go"],
          sources: [],
        },
      }),
      person(BEN, "Ben", { outreachStatus: "not_contacted", location: "Remote" }),
    ],
  };
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? rich
      : roleMailPage(true, [
          stored("a-1", ADA, "Latest Ada subject", "Ada body", "2026-10-22T10:00:00Z"),
          stored("a-2", ADA, "Older Ada subject", "Ada history", "2026-10-21T10:00:00Z"),
          stored("a-3", ADA, "Oldest Ada subject", "Ada earlier history", "2026-10-20T10:00:00Z"),
        ]),
  );
  const view = await mount(<InboxTab {...props} />);
  await settle();
  const rail = view.querySelector('section[aria-label="Candidate conversations"]')!;
  expect(rail.querySelectorAll('ul[aria-label="Candidates"] > li')).toHaveLength(2);
  expect(rail.querySelectorAll('button[aria-label="Ada"]')).toHaveLength(1);
  expect(rail.textContent).toContain("Engineer · Example Labs");
  expect(rail.textContent).toContain("London");
  expect(rail.textContent).toContain("Staff engineer · Earlier Labs · 2019 – 2022");
  expect(rail.textContent).toContain("Last reply");
  expect(rail.textContent).not.toContain("Unread");
  expect(rail.textContent).not.toContain("Older Ada subject");
  expect(rail.querySelectorAll("img")).toHaveLength(0);
  const input = rail.querySelector<HTMLInputElement>(
    'input[aria-label="Search loaded candidates"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "Earlier Labs",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(rail.querySelectorAll('ul[aria-label="Candidates"] > li')).toHaveLength(1);
  const filter = rail.querySelector<HTMLSelectElement>('select[aria-label="Outreach status"]')!;
  await act(async () => {
    filter.value = "status:not_contacted";
    filter.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(rail.textContent).toContain("No loaded candidates match these filters.");
  await act(async () => {
    filter.value = "all";
    filter.dispatchEvent(new Event("change", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => rail.querySelector<HTMLButtonElement>('button[aria-label="Ada"]')!.click());
  expect(rail.className).toContain("hidden lg:block");
  const back = [...view.querySelectorAll("button")].find(
    (button) => button.textContent === "Back to inbox",
  )!;
  await act(async () => back.click());
  expect(rail.className).not.toContain("hidden lg:block");
});

it("does not name an unloaded candidate after the recruiter who sent their latest email", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? { ...candidatesPage, items: [person(ADA, "Ada")] }
      : roleMailPage(true, [
          {
            ...stored("ben-sent", BEN, "Outreach subject", "Stored body", "2026-10-22T10:00:00Z"),
            direction: "sent",
            sender: "recruiter@example.test",
          },
        ]),
  );
  const view = await mount(<InboxTab {...props} />);
  await settle();
  const rail = view.querySelector('ul[aria-label="Candidates"]')!;
  expect(
    rail.querySelector('button[aria-label="Candidate details unavailable"]')?.textContent,
  ).toContain("Outreach subject");
  expect(rail.querySelector('button[aria-label="recruiter@example.test"]')).toBeNull();
});

it("keeps a late candidate mail response out of the newly selected conversation and draft", async () => {
  let resolveAda!: (page: unknown) => void;
  let resolveBen!: (page: unknown) => void;
  const mailPage = (id: string, body: string) => ({
    operation: "mail",
    source,
    checkedAt,
    scope: "stored_candidate_correspondence",
    outbox: [],
    candidateId: id,
    nativeCorrespondence: [],
    nextCursor: null,
    items: [stored("same-message-id", id, "Stored message", body, "2026-10-22T10:00:00Z")],
  });
  crmData.mockImplementation((input: { operation: string; candidateId?: string }) => {
    if (input.operation === "candidates") return Promise.resolve(candidatesPage);
    if (input.operation === "roleMail") return Promise.resolve(roleMailPage(false));
    return new Promise((resolve) => {
      if (input.candidateId === ADA) resolveAda = resolve;
      else resolveBen = resolve;
    });
  });
  const onSelectEmail = vi.fn();
  const onDraftReply = vi.fn();
  const view = await mount(
    <InboxTab {...props} onSelectEmail={onSelectEmail} onDraftReply={onDraftReply} />,
  );
  await settle();
  const ben = [
    ...view.querySelectorAll<HTMLButtonElement>('ul[aria-label="Candidates"] button'),
  ].find((button) => button.querySelector("strong")?.textContent === "Ben");
  await act(async () => ben!.click());
  await settle();
  await act(async () => resolveBen(mailPage(BEN, "Current Ben message")));
  await act(async () => resolveAda(mailPage(ADA, "Late Ada message")));
  expect(view.textContent).toContain("Current Ben message");
  expect(view.textContent).not.toContain("Late Ada message");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      candidateId: BEN,
      email: expect.objectContaining({ body: "Current Ben message" }),
    }),
  );
  await act(async () =>
    [...view.querySelectorAll("button")]
      .find((button) => button.textContent === "Draft reply")!
      .click(),
  );
  expect(onDraftReply).toHaveBeenLastCalledWith(
    expect.objectContaining({
      candidateId: BEN,
      email: expect.objectContaining({ body: "Current Ben message" }),
    }),
  );
});

it("does not borrow the first candidate's identity for a locked candidate outside the loaded page", async () => {
  crmData.mockImplementation(async (input: { operation: string }) => {
    if (input.operation === "candidates") return { ...candidatesPage, items: [person(ADA, "Ada")] };
    if (input.operation === "roleMail") return roleMailPage(false);
    return {
      operation: "mail",
      source,
      checkedAt,
      scope: "stored_candidate_correspondence",
      candidateId: BEN,
      nativeCorrespondence: [],
      outbox: [],
      nextCursor: null,
      items: [stored("ben-only", BEN, "Ben saved message", "Ben body", "2026-10-22T10:00:00Z")],
    };
  });
  const onSelectEmail = vi.fn();
  const view = await mount(<InboxTab {...props} candidateId={BEN} onSelectEmail={onSelectEmail} />);
  await settle();
  expect(view.querySelector('[data-testid="email-conversation"]')?.textContent).toContain(
    "Ben body",
  );
  expect(view.textContent).not.toContain("Ada");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      candidateId: BEN,
      candidateName: undefined,
      candidateEmail: undefined,
    }),
  );
});

it("refreshes selected email context when the saved body changes under the same message ID", async () => {
  let body = "Original saved body";
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? candidatesPage
      : roleMailPage(true, [stored("same-id", ADA, "Same subject", body, "2026-10-22T10:00:00Z")]),
  );
  const onSelectEmail = vi.fn();
  const view = await mount(<InboxTab {...props} onSelectEmail={onSelectEmail} />);
  await settle();
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({ email: expect.objectContaining({ body: "Original saved body" }) }),
  );
  body = "Updated saved body";
  await view.rerender(<InboxTab {...props} onSelectEmail={onSelectEmail} refreshSignal={1} />);
  expect(view.querySelector("article")?.textContent).toContain("Updated saved body");
  expect(onSelectEmail).toHaveBeenLastCalledWith(
    expect.objectContaining({ email: expect.objectContaining({ body: "Updated saved body" }) }),
  );
});

it("shows the role's Instantly campaign, its stop-on-reply risk and each lead's status", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? candidatesPage
      : {
          operation: "roleCampaigns",
          source,
          checkedAt,
          scope: "stored_role_campaigns",
          crmRoleId: ROLE,
          items: [],
          offset: 0,
          nextOffset: null,
          nextCursor: null,
        },
  );
  roleCampaign.mockResolvedValue({
    status: "ready",
    campaign: { name: "Staff Engineer outreach", status: 2, stopOnReply: false },
    leads: [
      { candidateKey: "ada-key", email: "ADA@example.com", status: -1, interestStatus: null },
    ],
  });
  const view = await mount(
    <>
      <RoleCampaignCard {...props} />
      <SequenceTab {...props} />
    </>,
  );
  await settle();
  expect(roleCampaign).toHaveBeenCalledWith({ groupId: "group-1" });
  expect(view.textContent).toContain("Staff Engineer outreach");
  expect(view.textContent).toContain("Paused");
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("Stop on reply is off");
  const status = view.querySelector('[aria-label="Outreach status"]')!;
  const ada = [...status.querySelectorAll("button")].find((b) => b.textContent?.includes("Ada"));
  expect(ada?.textContent).toContain("Replied · Bounced");
  const ben = [...status.querySelectorAll("button")].find((b) => b.textContent?.includes("Ben"));
  expect(ben?.textContent).not.toContain("·");
});

it("shows a live campaign's sent total and never says nothing was sent", async () => {
  crmData.mockResolvedValue(candidatesPage);
  roleCampaign.mockResolvedValue({
    status: "ready",
    campaign: { id: "c1", name: "Staff Engineer outreach", status: 3, stopOnReply: true },
    leads: [],
    stats: { sent: 2, opened: 0, replied: 0 },
  });
  const view = await mount(<SequenceTab {...props} />);
  await settle();
  expect(view.textContent).toContain("Sent (all time): 2");
  expect(view.textContent).toContain("Send times are not available yet.");
  expect(view.textContent).not.toContain("No emails sent yet.");
});

it("shows no campaign section when the role has no bound campaign", async () => {
  crmData.mockResolvedValue(candidatesPage);
  roleCampaign.mockResolvedValue({ status: "none", campaign: null, leads: [] });
  const view = await mount(<SequenceTab {...props} />);
  await settle();
  expect(view.textContent).not.toContain("Stop on reply");
  expect(view.textContent).not.toContain("Paused");
});

it("derives reply status only from stored message directions", () => {
  expect(replyStatus([])).toBeNull();
  expect(replyStatus([{ direction: "sent", date: "2026-10-20T10:00:00Z" }])).toBe("awaiting");
  expect(
    replyStatus([
      { direction: "sent", date: "2026-10-20T10:00:00Z" },
      { direction: "received", date: "2026-10-21T10:00:00Z" },
    ]),
  ).toBe("replied");
  expect(
    replyStatus([
      { direction: "received", date: "2026-10-19T10:00:00Z" },
      { direction: "sent", date: "2026-10-20T10:00:00Z" },
    ]),
  ).toBe("awaiting");
});

it("reads the role's Interview stage from the CRM", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? { ...candidatesPage, items: [person(ADA, "Ada", { stage: "Interview" })], total: 1 }
      : Promise.reject(new Error("unexpected read")),
  );
  const view = await mount(<InterviewTab {...props} />);
  await settle();
  expect(crmData).toHaveBeenCalledWith(
    expect.objectContaining({ operation: "candidates", crmRoleId: ROLE, stage: "Interview" }),
    { signal: expect.any(AbortSignal) },
  );
  expect(crmData.mock.calls.some(([input]) => input.operation === "important")).toBe(false);
  expect(view.textContent).toContain("Ada");
  expect(view.textContent).toContain("Interview");
  expect(view.querySelector('[role="alert"]')).toBeNull();
});

it("offers to reconnect an expired calendar from the Interview page", async () => {
  crmData.mockResolvedValue(candidatesPage);
  correspondence.mockResolvedValue({
    ...savedCorrespondence,
    connections: [
      { name: "Calendar", status: "needs_connection", reconnect: true, checkIssue: null },
    ],
  });
  const open = vi.fn();
  const view = await mount(
    <OpenConnectionsContext.Provider value={open}>
      <InterviewTab {...props} />
    </OpenConnectionsContext.Provider>,
  );
  await settle();
  expect(view.textContent).not.toContain("Needs connection");
  const reconnect = [...view.querySelectorAll("button")].find(
    (button) => button.textContent === "Reconnect",
  )!;
  await act(async () => reconnect.click());
  expect(open).toHaveBeenCalledOnce();
});

it("falls back to this role's interview workflow rows without the stage filter", async () => {
  crmData.mockImplementation(async (input: { operation: string; status: string }) =>
    input.operation === "candidates"
      ? Promise.reject(new Error("unsupported"))
      : {
          operation: "important",
          source,
          checkedAt,
          scope: "organization_candidate_roles",
          items:
            input.status === "scheduled"
              ? [
                  {
                    ...person(ADA, "Ada"),
                    roleKey: "Staff Engineer (Acme)",
                    clientLabel: "Acme",
                    roleLabel: "Staff Engineer",
                    highSignal: false,
                    workflowStatus: "scheduled",
                    highSignalAt: null,
                    statusChangedAt: checkedAt,
                    updatedAt: checkedAt,
                  },
                  {
                    ...person(BEN, "Ben"),
                    roleKey: "Designer (Other)",
                    clientLabel: "Other",
                    roleLabel: "Designer",
                    highSignal: false,
                    workflowStatus: "scheduled",
                    highSignalAt: null,
                    statusChangedAt: checkedAt,
                    updatedAt: checkedAt,
                  },
                ]
              : [],
          total: 0,
          offset: 0,
          nextOffset: null,
        },
  );
  const view = await mount(<InterviewTab {...props} />);
  await settle();
  expect(view.textContent).toContain("Ada");
  expect(view.textContent).toContain("Scheduled");
  expect(view.textContent).not.toContain("Ben");
});

it("totals Sequence statuses over every CRM page, not only the loaded rows", async () => {
  const people = [
    ...Array.from({ length: 32 }, (_, i) => ["replied", i] as const),
    ...Array.from({ length: 9 }, (_, i) => ["reached_out", i] as const),
    ...Array.from({ length: 9 }, (_, i) => ["not_contacted", i] as const),
  ].map(([status, i]) =>
    person(
      `00000000-0000-4000-8000-${status.length}${String(i).padStart(11, "0")}`,
      `P${status}${i}`,
      {
        outreachStatus: status,
      },
    ),
  );
  roleCampaign.mockResolvedValue({ status: "none", campaign: null, leads: [] });
  crmData.mockImplementation(
    async (input: { operation: string; limit?: number; offset?: number }) => {
      if (input.operation !== "candidates")
        return {
          operation: input.operation,
          source,
          checkedAt,
          items: [],
          total: 0,
          offset: 0,
          nextOffset: null,
        };
      const offset = input.offset ?? 0;
      const items = people.slice(offset, offset + (input.limit ?? 25));
      const end = offset + items.length;
      return {
        ...candidatesPage,
        items,
        total: people.length,
        offset,
        nextOffset: end < people.length ? end : null,
      };
    },
  );
  const view = await mount(<SequenceTab {...props} />);
  await settle();
  await settle();
  expect(view.textContent).toContain("Replied · 32");
  expect(view.textContent).toContain("Reached out · 9");
  expect(view.textContent).toContain("Not contacted · 9");
  // The list itself still shows only its first page.
  expect(view.querySelectorAll("button[aria-pressed]")).toHaveLength(25);
});

it("keeps Sequence status chips from the loaded rows when totalling fails", async () => {
  roleCampaign.mockResolvedValue({
    status: "ready",
    campaign: {
      id: "c1",
      name: "Staff Engineer outreach [role 00000000-0000-4000-8000-000000000002]",
      status: 0,
      stopOnReply: true,
    },
    leads: [],
  });
  crmData.mockImplementation(async (input: { operation: string; limit?: number }) => {
    if (input.operation === "candidates" && input.limit === 50) throw new Error("503");
    return input.operation === "candidates"
      ? candidatesPage
      : {
          operation: input.operation,
          source,
          checkedAt,
          items: [],
          total: 0,
          offset: 0,
          nextOffset: null,
        };
  });
  const view = await mount(
    <>
      <RoleCampaignCard {...props} />
      <SequenceTab {...props} />
    </>,
  );
  await settle();
  expect(view.textContent).toContain("Replied · 1");
  expect(view.textContent).toContain("Not contacted · 1");
  expect(view.textContent).toContain("Staff Engineer outreach");
  expect(view.textContent).not.toContain("[role");
});

function sourcedRead(overrides: Record<string, unknown> = {}) {
  return {
    items: [] as never[],
    loading: false,
    failed: false,
    retry: vi.fn(),
    total: null,
    hasMore: false,
    loadMore: vi.fn(),
    includeCrm: true,
    ready: true,
    shortlistFailedKey: null,
    setShortlist: vi.fn(),
    openEvidence: vi.fn(),
    ...overrides,
  };
}
const sourcedAda = {
  candidateKey: "sourced-ada",
  ranking: {
    source: "exa",
    state: "current",
    roleRevisionId: "sourced-revision",
    sourceEffectId: "exa-result",
    grade: "Strong",
    score: 92,
    group: "strong_match",
  },
  name: "Ada",
  title: "Staff Engineer",
  company: "Acme",
  location: "Remote",
  linkedinUrl: "https://linkedin.com/in/ada",
  shortlisted: false,
  latestSource: {
    report: {
      fields: [
        { label: "Match score", value: "92", sourceUrls: [] },
        { label: "Rust", value: "match", providerStatus: "match", sourceUrls: [] },
      ],
      sourceUrls: [],
    },
  },
};

it("renders each source as it loads, with skeleton rows only while one is still loading", async () => {
  let finishCrm!: (value: unknown) => void;
  crmData.mockReturnValue(new Promise((resolve) => (finishCrm = resolve)));
  const view = await mount(
    <ContactsTab
      {...props}
      crmTarget={target}
      sourced={sourcedRead({ items: [sourcedAda], total: 1 })}
    />,
  );
  // the search's row is already on screen while the CRM read is still pending.
  expect(view.querySelector("tbody")?.textContent).toContain("Ada");
  expect(view.querySelector("tbody")?.textContent).toContain("92");
  expect(view.querySelector('[role="status"]')).not.toBeNull();
  expect(view.querySelector('[role="alert"]')).toBeNull();
  await act(async () => finishCrm(candidatesPage));
  // Ada is one person in both sources; Ben is a CRM-only row below her.
  const rows = [...view.querySelectorAll("tbody tr")].map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain("Ada");
  expect(rows[0]).toContain("Screening");
  expect(rows[1]).toContain("Ben");
  expect(view.querySelector('[role="status"]')).toBeNull();
  expect(view.textContent).toContain("2 people");
});

it("retries the initial CRM binding read while keeping sourced candidates visible", async () => {
  listCandidates.mockRejectedValueOnce(new Error("Binding unavailable"));
  crmData.mockResolvedValue(candidatesPage);
  const sourced = sourcedRead({ items: [sourcedAda], total: 1 });
  const view = await mount(<ContactsTab {...props} sourced={sourced} />);
  expect(view.querySelector("tbody")?.textContent).toContain("Ada");
  expect(view.querySelector('[data-count="people"]')).toBeNull();
  expect(crmData).not.toHaveBeenCalled();
  await act(async () => view.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  await settle();
  expect(listCandidates).toHaveBeenCalledTimes(2);
  expect(crmData).toHaveBeenCalledTimes(1);
  expect(sourced.retry).not.toHaveBeenCalled();
  expect(view.querySelector('[role="alert"]')).toBeNull();
  expect(view.querySelector("tbody")?.textContent).toContain("Ben");
});

it("skips the CRM binding read for a sourced-only filter", async () => {
  const sourced = sourcedRead({ items: [sourcedAda], total: 1, includeCrm: false });
  const view = await mount(<ContactsTab {...props} sourced={sourced} />);
  expect(view.querySelector("tbody")?.textContent).toContain("Ada");
  expect(listCandidates).not.toHaveBeenCalled();
  expect(crmData).not.toHaveBeenCalled();
});

function cachedContacts() {
  return {
    ...props,
    crmTarget: target,
    readCache: createRecruitingReadCache(),
    readCacheScope: "current",
  };
}

it.each(["FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND", "SERVICE_UNAVAILABLE", "CONFLICT"])(
  "handles %s on a CRM refresh without dropping independent search results",
  async (code) => {
    const cached = cachedContacts();
    const tab = (refreshSignal: number) => (
      <ContactsTab
        {...cached}
        refreshSignal={refreshSignal}
        sourced={sourcedRead({ items: [sourcedAda], total: 1 })}
      />
    );
    crmData.mockResolvedValueOnce(candidatesPage).mockRejectedValue(new ORPCError(code));
    const view = await mount(tab(0));
    expect(view.textContent).toContain("Ben");
    await view.rerender(tab(1));
    expect(view.textContent).toContain("Could not load candidate records");
    expect(view.textContent).toContain("Ada");
    const retained = code === "SERVICE_UNAVAILABLE" || code === "CONFLICT";
    expect(view.textContent?.includes("Ben")).toBe(retained);
    expect(JSON.stringify(cached.readCache.client.getQueriesData({})).includes("Ben")).toBe(
      retained,
    );
    crmData.mockResolvedValue(candidatesPage);
    await act(async () => view.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    await settle();
    expect(view.textContent).toContain("Ben");
    expect(view.querySelector('[role="alert"]')).toBeNull();
  },
);

it.each(["FORBIDDEN", "SERVICE_UNAVAILABLE"])("handles %s on CRM append", async (code) => {
  crmData
    .mockResolvedValueOnce({ ...candidatesPage, nextOffset: 2, total: 3 })
    .mockRejectedValueOnce(new ORPCError(code))
    .mockResolvedValue(candidatesPage);
  const view = await mount(<ContactsTab {...props} crmTarget={target} />);
  await settle();
  const denied = code === "FORBIDDEN";
  expect(view.textContent?.includes("Ben")).toBe(!denied);
  await act(async () => view.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  await settle();
  expect(crmData.mock.calls[2]?.[0].offset).toBe(denied ? undefined : 2);
  expect(view.textContent).toContain("Ben");
});

const fullPage = Array.from({ length: 50 }, (_, i) => person(String(i), `Person${i}`));

it("retries a failed CRM append from a restored page beyond the first 50 rows", async () => {
  crmData
    .mockResolvedValueOnce({ ...candidatesPage, items: fullPage, nextOffset: 50, total: 51 })
    .mockRejectedValueOnce(new ORPCError("SERVICE_UNAVAILABLE"))
    .mockResolvedValueOnce({
      ...candidatesPage,
      items: [person(BEN, "Ben")],
      offset: 50,
      total: 51,
    });
  const view = await mount(
    <ContactsTab
      {...props}
      crmTarget={target}
      directory={{ page: 1, onPage: vi.fn(), layout: undefined }}
    />,
  );
  await settle();
  expect(view.textContent).toContain("Person0");
  expect(view.textContent).toContain("Could not load candidate records");
  await act(async () => view.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  await settle();
  expect(crmData.mock.calls[2]?.[0].offset).toBe(50);
  expect(view.textContent).toContain("Ben");
});

it.each([0, 1, 2])(
  "rejects an old sibling page arriving %i microtasks after denial",
  async (gap) => {
    const { client } = createRecruitingReadCache();
    const filters = ["Ada", "Ben"].map((filter) => {
      const queryKey = ["recruiting", "binding", filter, "pages"];
      let resolve!: (value: string) => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<string>((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(filter);
      const observer = new InfiniteQueryObserver(client, {
        queryKey,
        meta: { candidateScope: "binding" },
        queryFn: read,
        initialPageParam: 0,
        getNextPageParam: () => undefined,
      });
      const stop = observer.subscribe(() => {});
      return { queryKey, observer, resolve, reject, read, stop };
    });
    filters[0]!.reject(new ORPCError("NOT_FOUND"));
    for (let i = 0; i < gap; i++) await Promise.resolve();
    filters[1]!.resolve("old");
    await settle();
    for (const { queryKey, observer, read } of filters) {
      expect(client.getQueryData(queryKey)).toMatchObject({ pages: [] });
      expect(observer.getCurrentResult().data?.pages).toEqual([]);
      expect(read).toHaveBeenCalledTimes(1);
    }
    for (const { queryKey, observer, stop } of filters) {
      await observer.refetch();
      expect(client.getQueryData(queryKey)).toMatchObject({ pages: [queryKey[2]] });
      stop();
    }
  },
);

it("ignores a settled denial from an already cleared query instance", async () => {
  const cache = createRecruitingReadCache();
  const queryKey = ["recruiting", "binding", "Ada", "pages"];
  const read = cache.client.fetchQuery({
    queryKey,
    meta: { candidateScope: "binding" },
    queryFn: () => Promise.reject(new ORPCError("NOT_FOUND")),
  });
  await Promise.resolve();
  await Promise.resolve();
  clearRecruitingReads(cache);
  const fresh = { pages: ["fresh"], pageParams: [0] };
  cache.client.setQueryData(queryKey, fresh);
  await expect(read).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(cache.client.getQueryData(queryKey)).toEqual(fresh);
});

it("evicts the ordinary filter after an unscored denial without a shell cache", async () => {
  const tab = (unscoredThreadId?: string) => (
    <ContactsTab
      {...props}
      crmTarget={target}
      sourced={sourcedRead({ unscoredThreadId, total: 0 })}
    />
  );
  crmData.mockResolvedValueOnce(candidatesPage).mockReturnValue(new Promise(() => {}));
  roleCandidates.mockResolvedValue({ crmStatus: "unavailable", crmErrorCode: "NOT_FOUND" });
  const view = await mount(tab());
  expect(view.textContent).toContain("Ben");
  await view.rerender(tab("thread"));
  expect(view.textContent).toContain("Could not load candidate records");
  await view.rerender(tab());
  expect(view.textContent).not.toContain("Ben");
});

it("clears all filters of the denied binding only, including unscored results", async () => {
  const binding = cachedContacts();
  const tab = (scope: string, query?: string, unscoredThreadId?: string) => (
    <ContactsTab
      {...binding}
      readCacheScope={scope}
      sourced={sourcedRead({ query, unscoredThreadId, total: 0 })}
    />
  );
  crmData
    .mockResolvedValueOnce({ ...candidatesPage, items: [person(ADA, "Other")] })
    .mockResolvedValueOnce(candidatesPage);
  roleCandidates
    .mockResolvedValueOnce({
      items: [{ key: "crm:ben", name: "Ben", crm: person(BEN, "Ben"), sourced: null }],
      crmStatus: "ok",
      nextCursor: null,
      total: 1,
    })
    .mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
  const view = await mount(tab("other"));
  await view.rerender(tab("current"));
  await view.rerender(tab("current", "Ben", "thread"));
  expect(view.textContent).toContain("Ben");
  await view.rerender(tab("current", "B", "thread"));
  expect(view.textContent).toContain("Could not load candidate records");
  const cached = JSON.stringify(
    binding.readCache.client.getQueriesData({}).map(([, data]) => data),
  );
  expect(cached).not.toContain("Ben");
  expect(cached).toContain("Other");
});

it("shows the last available page on CRM failure without overwriting the restored page", async () => {
  crmData.mockRejectedValue(new ORPCError("CONFLICT"));
  const onPage = vi.fn();
  const view = await mount(
    <ContactsTab
      {...props}
      crmTarget={target}
      directory={{ page: 1, onPage, layout: undefined }}
      sourced={sourcedRead({ items: [sourcedAda], total: 1 })}
    />,
  );
  expect(view.textContent).toContain("1 loaded");
  expect(view.textContent).toContain("Ada");
  expect(onPage).not.toHaveBeenCalled();
});

it.each(["denial", "cursor"])("shares a refresh across observers on %s", async (scenario) => {
  const cached = cachedContacts();
  const pair = (refreshSignal: number) => {
    const directory =
      scenario === "cursor"
        ? { page: refreshSignal, onPage: vi.fn(), layout: undefined }
        : undefined;
    const tab = <ContactsTab {...cached} refreshSignal={refreshSignal} directory={directory} />;
    return (
      <>
        {tab}
        {tab}
      </>
    );
  };
  let finish!: () => void;
  const first = { ...candidatesPage, items: fullPage, nextOffset: 50, total: 52 };
  if (scenario === "cursor") {
    crmData
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = () => resolve({ ...first, nextOffset: 51 });
        }),
      )
      .mockResolvedValue(candidatesPage);
  } else
    crmData.mockResolvedValueOnce(candidatesPage).mockRejectedValue(new ORPCError("FORBIDDEN"));
  const view = await mount(pair(0));
  await view.rerender(pair(1));
  expect(crmData).toHaveBeenCalledTimes(2);
  if (scenario === "cursor") {
    await act(async () => finish());
    await settle();
    expect(crmData.mock.calls.map(([input]) => input.offset)).toEqual([undefined, undefined, 51]);
  } else {
    await view.rerender(pair(1));
    expect(view.textContent).not.toContain("Ben");
    expect(view.querySelectorAll('[role="alert"]')).toHaveLength(2);
    expect(crmData).toHaveBeenCalledTimes(2);
  }
});

it.each(["clear", "unmount"])("does not restart a queued CRM read after %s", async (end) => {
  const cached = cachedContacts();
  let reject!: (error: unknown) => void;
  crmData
    .mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    )
    .mockResolvedValue(candidatesPage);
  const tab = (refreshSignal: number) => (
    <ContactsTab key="old" {...cached} refreshSignal={refreshSignal} />
  );
  const view = await mount(tab(0));
  await view.rerender(tab(1));
  if (end === "clear") await act(async () => clearRecruitingReads(cached.readCache, "current"));
  else await view.rerender(null);
  expect(crmData.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
  expect(crmData).toHaveBeenCalledTimes(1);
  await view.rerender(
    <>
      <ContactsTab {...cached} />
      <ContactsTab {...cached} />
    </>,
  );
  expect(view.textContent?.match(/Ben/g)).toHaveLength(2);
  await act(async () => reject(new ORPCError("NOT_FOUND")));
  expect(view.textContent?.match(/Ben/g)).toHaveLength(2);
});

it("evicts an earlier filter before a denied first read starts its queued refresh", async () => {
  const cached = cachedContacts();
  const tab = (query: string, refreshSignal = 0) => (
    <ContactsTab
      {...cached}
      refreshSignal={refreshSignal}
      sourced={sourcedRead({ query, total: 0 })}
    />
  );
  let reject!: (error: unknown) => void;
  crmData
    .mockResolvedValueOnce(candidatesPage)
    .mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    )
    .mockReturnValue(new Promise(() => {}));
  const view = await mount(tab("Ben"));
  expect(view.textContent).toContain("Ben");
  await view.rerender(tab("Ada"));
  await view.rerender(tab("Ada", 1));
  await act(async () => reject(new ORPCError("NOT_FOUND")));
  await view.rerender(tab("Ben", 1));
  expect(view.textContent).not.toContain("Ben");
});

it("disables Load more while another list is refreshing", async () => {
  const load = vi
    .fn()
    .mockResolvedValueOnce({ next: 1 })
    .mockReturnValue(new Promise(() => {}));
  function List({ refresh }: { refresh: number }) {
    const pages = useKeyedPages("list", load, (page: { next: number }) => page.next, {}, refresh);
    return <LoadMore pages={pages} />;
  }
  const view = await mount(<List refresh={0} />);
  expect(view.querySelector("button")?.disabled).toBe(false);
  await view.rerender(<List refresh={1} />);
  expect(view.querySelector("button")?.disabled).toBe(true);
});

it("retries the unscored cursor, keeps pages on refresh failure and clears them on denial", async () => {
  const [first, second] = candidatesPage.items.map((crm, index) => ({
    items: [{ key: `crm:${crm.candidateId}`, name: crm.name, crm, sourced: null }],
    crmStatus: "ok",
    nextCursor: index ? null : "second",
    total: null,
  }));
  const unavailable = { items: [], crmStatus: "unavailable", nextCursor: null, total: null };
  let resume!: () => void;
  roleCandidates
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(unavailable)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resume = () => resolve(second);
      }),
    )
    .mockResolvedValueOnce(unavailable)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...unavailable, crmErrorCode: "NOT_FOUND" });
  const sourced = sourcedRead({ total: 0, unscoredThreadId: "thread" });
  const tab = (refreshSignal: number) => (
    <ContactsTab {...props} crmTarget={target} refreshSignal={refreshSignal} sourced={sourced} />
  );
  const view = await mount(tab(0));
  await settle();
  expect(view.textContent).toContain("Could not load candidate records");
  await act(async () => view.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(view.textContent).toContain("Ada");
  await act(async () => resume());
  await settle();
  expect(roleCandidates.mock.calls[2]?.[0].cursor).toBe("second");
  expect(view.querySelector('[role="alert"]')).toBeNull();
  expect(view.textContent).toContain("Ben");
  await view.rerender(tab(1));
  expect(view.textContent).toContain("Ben");
  expect(view.textContent).toContain("Ada");
  await view.rerender(tab(2));
  expect(view.textContent).not.toContain("Ben");
  expect(view.textContent).not.toContain("Ada");
  expect(view.textContent).toContain("Could not load candidate records");
});

it("shows a failed source as a compact Retry that re-reads only that source", async () => {
  crmData.mockRejectedValueOnce(new Error("CRM unavailable")).mockResolvedValue(candidatesPage);
  const view = await mount(
    <ContactsTab
      {...props}
      crmTarget={target}
      sourced={sourcedRead({ items: [sourcedAda], total: 1 })}
    />,
  );
  const alert = view.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Could not load candidate records");
  // Never an error and a loading state at once.
  expect(view.querySelector('[role="status"]')).toBeNull();
  expect(view.querySelector("tbody")?.textContent).toContain("Ada");
  const retry = [...alert!.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
  const reads = correspondence.mock.calls.length;
  await act(async () => retry.click());
  await settle();
  expect(view.querySelector('[role="alert"]')).toBeNull();
  expect(view.querySelector("tbody")?.textContent).toContain("Ben");
  expect(crmData).toHaveBeenCalledTimes(2);
  expect(correspondence.mock.calls.length).toBe(reads);
});

it.each([
  ["ada@example.com", true],
  [" ADA@EXAMPLE.COM ", true],
  ["Ada Lovelace <ADA@example.com>", true],
  ["notada@example.com", false],
  ["ada@example.com.attacker.test", false],
  ["ada@example.com <other@example.com>", false],
  ["Ada <ada@example.com>, Other <other@example.com>", false],
  ["other@example.com", false],
])("matches candidate calendar attendee %s by exact address", async (attendee, matches) => {
  crmData.mockResolvedValue(candidatesPage);
  correspondence.mockResolvedValue({
    ...savedCorrespondence,
    events: [
      {
        id: "exact-event",
        title: "Candidate-specific appointment",
        kind: "event",
        status: "booked",
        // Upcoming and in the current week whenever the test runs (tomorrow is next week on Sundays).
        start: new Date(Date.now() + 60_000).toISOString(),
        end: null,
        timeZone: "UTC",
        attendees: [attendee],
        location: null,
        url: null,
      },
    ],
  });
  const view = await mount(
    <InterviewTab {...props} candidateId={ADA} candidateEmail="ada@example.com" />,
  );
  await settle();
  expect(view.textContent?.includes("Candidate-specific appointment")).toBe(matches);
});
