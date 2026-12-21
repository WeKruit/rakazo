// @vitest-environment jsdom
import type { RecruitingCandidate } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listCandidates = vi.hoisted(() => vi.fn());
const crmData = vi.hoisted(() => vi.fn());
const correspondence = vi.hoisted(() => vi.fn());
const roleCampaign = vi.hoisted(() => vi.fn());
const candidateContact = vi.hoisted(() => vi.fn());
const recordView = vi.hoisted(() => vi.fn());
const followUp = vi.hoisted(() => vi.fn());
const materials = vi.hoisted(() => vi.fn());
const resumeHolders = vi.hoisted(() => vi.fn());
vi.mock("./LazyViews", () => import("./lazy-views-eager"));
vi.mock("../../shared/rpc", () => ({
  rpc: {
    threads: { followUp },
    recruiting: {
      listCandidates,
      crmData,
      correspondence,
      roleCampaign,
      candidateContact,
      profileActivity: { recordView },
      notes: { materials, resumeHolders },
    },
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, _1, other }: { value: number; _1: string; other: string }) =>
    (value === 1 ? _1 : other).replace("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { RecruitingChatContextProvider } from "../chat/recruiting-chat-context";
import type { RecruitingDetailController } from "./detail";
import {
  ContactsTab,
  RecruitingDetailPanel,
  RecruitingDetailProvider,
  SequenceTab,
  useRecruitingDetailController,
} from "./index";

const ORG = "00000000-0000-4000-8000-000000000001";
const ROLE = "00000000-0000-4000-8000-000000000002";
const ADA = "00000000-0000-4000-8000-00000000000a";
const target = {
  mcpServerId: "crm-source",
  serverRevision: 3,
  organizationId: ORG,
  crmRoleId: ROLE,
  crmClientId: "00000000-0000-4000-8000-000000000003",
  clientLabel: "Acme",
  roleLabel: "Staff Engineer",
};
const source = { serverId: "crm-source", serverRevision: 3, name: "CRM", organizationId: ORG };
const checkedAt = "2026-10-22T10:00:00Z";
const ada = {
  candidateId: ADA,
  name: "Ada",
  email: "ada@example.com",
  phone: null,
  linkedinUrl: null,
  location: "Remote",
  title: "Engineer",
  stage: "screening",
  contactStatus: "email_found",
  outreachStatus: "replied",
  roleSpecId: ROLE,
  legacyClientLabel: "Acme",
  legacyRoleLabel: "Staff Engineer",
};
const page = (operation: string, items: unknown[], extra: Record<string, unknown> = {}) => ({
  operation,
  source,
  checkedAt,
  items,
  total: items.length,
  offset: 0,
  nextOffset: null,
  ...extra,
});

let cleanup: (() => Promise<void>) | undefined;
let location = "";
let goBack: () => void = () => undefined;
const setSelectedContact = vi.fn();
beforeEach(() => {
  let stopped = false;
  candidateContact.mockImplementation(async ({ command }) => {
    if (command.action !== "read") stopped = command.action === "stop";
    return { candidateKey: command.candidateKey, addresses: ["ada@example.test"], stoppedAddresses: stopped ? ["ada@example.test"] : [], stopped };
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  roleCampaign.mockResolvedValue({ status: "none" });
  recordView.mockResolvedValue({ recorded: true });
  materials.mockResolvedValue({ status: "no_archived_materials", items: [] });
  resumeHolders.mockResolvedValue({ candidateKeys: [] });
  listCandidates.mockResolvedValue({ crmTarget: { bindingEffectId: "binding", target } });
  correspondence.mockResolvedValue({
    roleId: "role-1",
    status: "ready",
    checkedAt,
    connectionChanged: false,
    connections: [],
    emails: [],
    events: [],
    contacts: [],
    partial: false,
  });
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidates"
      ? page("candidates", [ada], { scope: "organization", selectedRole: null })
      : input.operation === "mail"
        ? {
            ...page("mail", [
              {
                id: "m1",
                providerMessageId: "p1",
                sender: "ada@example.com",
                recipients: ["me@example.com"],
                subject: "Re: Staff role",
                body: "Happy to talk",
                date: checkedAt,
                direction: "received",
                partial: false,
              },
            ]),
            candidateId: ADA,
            nativeCorrespondence: [],
            nextCursor: null,
          }
        : page(input.operation, [], { supported: true, crmRoleId: ROLE }),
  );
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function Probe() {
  const current = useLocation();
  const navigate = useNavigate();
  location = `${current.pathname}${current.search}`;
  goBack = () => navigate(-1);
  return null;
}

function Workbench({
  onAskChat,
  tab = "contacts",
}: {
  onAskChat?: (text: string) => void;
  tab?: "contacts" | "sequence";
}) {
  const detail = useRecruitingDetailController("thread-1");
  return (
    <RecruitingChatContextProvider
      value={{ setSelectedContact, setSelectedEmail: () => undefined }}
    >
      <RecruitingDetailProvider value={detail}>
        <main>
          {tab === "sequence" ? (
            <SequenceTab roleId="role-1" spaceId="space-1" conversation={{ groupId: "group-1" }} />
          ) : (
            <ContactsTab roleId="role-1" spaceId="space-1" conversation={{ groupId: "group-1" }} />
          )}
        </main>
        <aside>
          <RecruitingDetailPanel controller={detail} onAskChat={onAskChat} />
        </aside>
        <Probe />
      </RecruitingDetailProvider>
    </RecruitingChatContextProvider>
  );
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

async function mount(node: ReactNode, path = "/app/g/group-1?view=contacts") {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>));
  await settle();
  await settle();
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return container;
}

const button = (view: HTMLElement, name: string) =>
  [...view.querySelectorAll("button")].find(
    (item) => item.textContent === name || item.getAttribute("aria-label") === name,
  );
const panel = (view: HTMLElement) =>
  view.querySelector<HTMLElement>('[data-testid="recruiting-detail-panel"]');
const openResume = async (view: HTMLElement) => {
  await act(async () => button(panel(view)!, "Résumé")!.click());
  await settle();
};

it("opens a person beside the current view and tells the chat who is open", async () => {
  const view = await mount(<Workbench />);
  const opener = button(view, "Ada")!;
  opener.focus();
  await act(async () => opener.click());
  await settle();
  expect(panel(view)?.querySelector("h2")?.textContent).toBe("Ada");
  expect(panel(view)?.textContent).toContain("Email found");
  // The page underneath stays mounted on the same view; only a detail entry was pushed.
  expect(view.querySelector('section[aria-label="Contacts"]')).not.toBeNull();
  expect(location).toBe(`/app/g/group-1?view=contacts&detail=contact.${ADA}`);
  expect(setSelectedContact).toHaveBeenLastCalledWith({ name: "Ada", reference: ADA });
});

it.each(["+1 202 555 0123", null])("shows all email contacts and observed link access with directory phone %s", async directoryPhone => {
  const items = [
    { category: "contact", channel: "phone", preferredContact: true, inboxUrl:"/app?view=inbox&role=role-1&mailThread=thread&mailMessage=phone-original", source: { kind: "text", text: "You can call my work number +1 202 555 0101." } },
    { category: "contact", channel: "email", preferredContact:false, source: { kind: "text", text: "Email me at ada@example.test for scheduling." } },
    { category: "resume", currentResume: true, source: { kind: "url", url: "https://resume.example.test/ada" } },
    { category: "portfolio", source: { kind: "url", url: "https://drive.google.com/example", driveAccess: { status: "access_denied" } } },
    { category: "other", source: { kind: "url", url: "https://drive.google.com/unknown", driveAccess: { status: "unverified" } } },
  ].map(item => ({ ...item, receivedAt: checkedAt, subject: "My application", inboxId: "ada-inbound", sourceId: "ada-mailbox", providerMessageId: "phone-original" }));
  materials.mockResolvedValue({ status: "available", items });
  crmData.mockImplementation(async input => page(input.operation, input.operation === "candidates"
    ? [{ ...ada, phone: directoryPhone }] : [], { scope: "organization", selectedRole: null }));
  const view = await mount(<Workbench />);
  await act(async () => button(view, "Ada")!.click());
  await settle();
  await openResume(view);
  const drawer = panel(view)!;
  const details = drawer.querySelector("details")!;
  if (directoryPhone) {
    expect(details.textContent).toContain("Directory phone");
    expect(details.textContent).toContain(directoryPhone);
  } else {
    expect(details.textContent).not.toContain("—");
  }
  expect(details.textContent).toContain("From this role’s emails");
  expect(details.textContent).toContain("Preferred contact · phone");
  expect(details.textContent).toContain("You can call my work number +1 202 555 0101.");
  expect(details.textContent).toContain("Reported contact · email");
  expect(details.textContent).toContain("Email me at ada@example.test for scheduling.");
  expect(details.textContent).toContain("My application");
  expect(details.querySelector('a[href*="mailMessage=phone-original"]')?.textContent).toBe(
    `My application · Ada · ${new Date(checkedAt).toLocaleString()}`,
  );
  expect(materials).toHaveBeenCalledWith({ roleId: "role-1", candidateKeys: [`crm:${ADA}`] });
  const link = (url: string) => drawer.querySelector(`a[href="${url}"]`)!.parentElement!;
  expect(link("https://resume.example.test/ada").textContent).toContain("Current résumé");
  expect(link("https://resume.example.test/ada").textContent).not.toMatch(/verified|Drive/i);
  expect(link("https://drive.google.com/example").textContent).toContain("Opening it needs permission.");
  expect(link("https://drive.google.com/unknown").textContent).toContain("Link access has not been verified.");
  expect(drawer.textContent?.split("You can call my work number")).toHaveLength(2);
});

it.each([undefined, {identity:"unconfirmed",education:["Legacy school"],experience:[]}])("reviews the exact unreviewed or legacy résumé from the role drawer (%j)", async resumeProfile => {
  materials.mockResolvedValue({ status: "available", items: [{
    category: "resume", currentResume: true, receivedAt: checkedAt, subject: "Background",
    sourceId: "mailbox", providerMessageId: "resume-original", materialReceiptId: "receipt-1", resumeProfile,
    candidateKey: `crm:${ADA}`, inboxId: "inbox",
    inboxUrl: "/app?view=inbox&mailMessage=resume-original",
    source: { kind: "attachment", target: {groupId:"group-1"}, artifactId:"artifact-1", name:"Résumé.pdf", mimeType:"application/pdf", size:123 },
  }] });
  followUp.mockResolvedValue({ok:true});
  const view = await mount(<Workbench />);
  await act(async () => button(view, "Ada")!.click());
  await settle();
  await openResume(view);
  await act(async () => button(panel(view)!, "Read résumé")!.click());
  expect(followUp).toHaveBeenCalledWith(expect.objectContaining({
    groupId:"group-1", artifactIds:["artifact-1"],
    text:expect.stringContaining("/app?view=inbox&mailMessage=resume-original"),
    recruitingContext:{contact:{name:"Ada",reference:`crm:${ADA}`}, materialReview:{action:"review_resume",roleId:"role-1",candidateKey:`crm:${ADA}`,materialReceiptId:"receipt-1"}},
  }));
  expect(panel(view)?.textContent).toContain("Requested in role chat");
});

it.each(["matched", "unconfirmed"])("keeps résumé evidence with its original and shows ownership %s", async (identity) => {
  materials.mockResolvedValue({ status: "available", items: [{
    category: "resume", currentResume: true, receivedAt: checkedAt, subject: "Background",
    sourceId: "mailbox", providerMessageId: "resume", inboxId: "inbox",
    inboxUrl: "/app?view=inbox&mailMessage=resume", source: { kind: "url", url: "https://example.test/resume" },
    resumeProfile: { identity, sections: [
      {kind:"education",quotes:["MSc, Example University"]}, {kind:"experience",quotes:["Engineer at Example Studio"]},
      {kind:"skills",quotes:["Rust"]}, {kind:"projects",quotes:["Atlas"]}, {kind:"languages",quotes:["German C1"]},
      {kind:"certifications",quotes:["CompTIA Network+"]}, {kind:"other",heading:"Publications",quotes:["Atlas Almanac"]},
    ] },
  }] });
  const view = await mount(<Workbench />);
  await act(async () => button(view, "Ada")!.click());
  await settle();
  await openResume(view);
  const source = panel(view)!.querySelector('a[href*="mailMessage=resume"]')!.closest("li")!;
  expect(source.textContent).toContain("MSc, Example University");
  expect(source.textContent).toContain("Engineer at Example Studio");
  for (const quote of ["Rust", "Atlas", "German C1", "CompTIA Network+", "Publications", "Atlas Almanac"])
    expect(source.textContent).toContain(quote);
  expect(source.textContent?.includes("Résumé owner unconfirmed")).toBe(identity === "unconfirmed");
});

it("opens a listed person straight on the résumé they sent", async () => {
  resumeHolders.mockResolvedValue({ candidateKeys: [`crm:${ADA}`] });
  materials.mockResolvedValue({ status: "available", items: [{
    category: "resume", currentResume: true, receivedAt: checkedAt, subject: "Background",
    sourceId: "mailbox", providerMessageId: "resume", inboxId: "inbox",
    inboxUrl: "/app?view=inbox&mailMessage=resume", source: { kind: "url", url: "https://example.test/cv" },
  }] });
  const view = await mount(<Workbench />);
  expect(resumeHolders).toHaveBeenCalledWith({ roleId: "role-1" });
  await act(async () => button(view, "Read Ada's résumé")!.click());
  await settle();
  expect(location).toContain(`detail=resume.${ADA}`);
  expect(panel(view)?.querySelector('a[href="https://example.test/cv"]')?.parentElement?.textContent)
    .toContain("Current résumé");
});

it("shows a completed review with no supported résumé facts", async () => {
  materials.mockResolvedValue({status:"available",items:[{
    category:"resume",currentResume:true,receivedAt:checkedAt,subject:"Background",
    sourceId:"mailbox",providerMessageId:"resume",inboxId:"inbox",candidateKey:`crm:${ADA}`,
    inboxUrl:"/app?view=inbox&mailMessage=resume",materialReceiptId:"receipt",
    source:{kind:"text",text:"Available on request."},resumeProfile:{identity:"unconfirmed",sections:[]},
  }]});
  const view = await mount(<Workbench />);
  await act(async () => button(view, "Ada")!.click());
  await settle();
  await openResume(view);
  expect(panel(view)?.textContent).toContain("No profile details were recorded from this résumé.");
  expect(button(panel(view)!, "Read résumé")).toBeUndefined();
});

it("stops and reallows outreach from the open contact without altering their role consideration", async () => {
  const view = await mount(<Workbench />);
  const openPermissions = async () => {
    await act(async () => button(view, "Email contact permissions for Ada")!.click());
    await settle();
  };
  await openPermissions();
  const click = async (label: string) => {
    const button = [...panel(view)!.querySelectorAll("button")].find(b => b.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
    await settle();
  };
  await click("Don't contact again");
  expect(panel(view)?.textContent).toContain("New email from this account is blocked.");
  await click("Allow contact again");
  await act(async () => button(panel(view)!, "Close")!.click());
  await settle();
  await openPermissions();
  expect(panel(view)?.textContent).toContain("ada@example.test · Email contact allowed");
  expect(candidateContact.mock.calls.map(([input]) => input.command)).toEqual(
    ["read", "stop", "allow_again", "read"].map(action => ({ roleId: "role-1", candidateKey: ADA, action })),
  );
});

it("reopens the person a shared link names once the list shows them", async () => {
  const view = await mount(
    <Workbench />,
    `/app/g/group-1?view=contacts&detail=${encodeURIComponent(`contact.${ADA}`)}`,
  );
  await settle();
  expect(panel(view)?.querySelector("h2")?.textContent).toBe("Ada");
  expect(location).toBe(
    `/app/g/group-1?view=contacts&detail=${encodeURIComponent(`contact.${ADA}`)}`,
  );
});

it("opens a Sequence person's emails beside the tab", async () => {
  const base = crmData.getMockImplementation()!;
  crmData.mockImplementation(async (input: { operation: string }) =>
    input.operation === "candidateDetails"
      ? { ...page("candidateDetails", []), campaignAssociations: { leadCampaigns: [] }, outbox: [] }
      : base(input),
  );
  const view = await mount(<Workbench tab="sequence" />);
  const row = [...view.querySelectorAll("button[aria-pressed]")].find((item) =>
    item.textContent?.startsWith("Ada"),
  ) as HTMLButtonElement;
  await act(async () => row.click());
  await settle();
  const heading = view.querySelector('section[aria-label="Messages"] h4 button') as HTMLElement;
  await act(async () => heading.click());
  await settle();
  await settle();
  expect(panel(view)?.querySelector("h2")?.textContent).toBe("Ada");
  expect(location).toContain(`detail=thread.${ADA}`);
});

it("keeps a back stack and returns focus to the opener on Escape", async () => {
  const view = await mount(<Workbench />);
  const opener = button(view, "Ada")!;
  opener.focus();
  await act(async () => opener.click());
  await settle();
  expect(button(view, "Back")).toBeDefined();
  await act(async () => button(panel(view)!, "Emails")!.click());
  await settle();
  await settle();
  expect(panel(view)?.textContent).toContain("Happy to talk");
  expect(location).toContain(`detail=thread.${ADA}`);
  await act(async () => button(view, "Back")!.click());
  await settle();
  expect(panel(view)?.textContent).toContain("Email found");
  expect(location).toContain(`detail=contact.${ADA}`);
  await act(async () => button(panel(view)!, "Interview")!.click());
  await settle();
  await act(async () => {
    panel(view)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
  expect(panel(view)).toBeNull();
  expect(location).toBe("/app/g/group-1?view=contacts");
  expect(document.activeElement).toBe(opener);
  expect(setSelectedContact).toHaveBeenLastCalledWith(null);
});

it("returns from the first detail pane to its list", async () => {
  const view = await mount(<Workbench />);
  const opener = button(view, "Ada")!;
  opener.focus();
  await act(async () => opener.click());
  await settle();
  await act(async () => button(panel(view)!, "Back")!.click());
  await settle();
  expect(panel(view)).toBeNull();
  expect(location).toBe("/app/g/group-1?view=contacts");
  expect(document.activeElement).toBe(opener);
});

it("closes on browser Back instead of leaving the conversation", async () => {
  const view = await mount(<Workbench />);
  await act(async () => button(view, "Ada")!.click());
  await settle();
  await act(async () => goBack());
  await settle();
  expect(panel(view)).toBeNull();
  expect(location).toBe("/app/g/group-1?view=contacts");
});

it("asks the chat to schedule without sending anything", async () => {
  const onAskChat = vi.fn();
  const view = await mount(<Workbench onAskChat={onAskChat} />);
  await act(async () => button(view, "Ada")!.click());
  await settle();
  await act(async () => button(panel(view)!, "Interview")!.click());
  await settle();
  await act(async () => button(panel(view)!, "Schedule interview")!.click());
  expect(onAskChat).toHaveBeenCalledWith(expect.stringContaining("do not send it yet"));
  expect(crmData).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "send" }));
});

it("opens stored company and profile history without inventing education or assessment", async () => {
  crmData.mockImplementation(async (input: { operation: string }) =>
    page(
      input.operation,
      [
        {
          ...ada,
          company: "Stored Company",
          profile: {
            history: [
              { title: "Engineer", company: "Previous Company", start: "2020", end: "2022" },
              "Independent consulting",
              { unknown: "unstructured data" },
            ],
            summary: "Builds distributed systems",
            skills: ["Go", "PostgreSQL"],
            sources: [],
          },
        },
      ],
      { scope: "organization", selectedRole: null },
    ),
  );
  const view = await mount(<Workbench />);
  expect(view.textContent).toContain("Stored Company");
  await act(async () => button(view, "Ada")!.click());
  const panel = view.querySelector('[data-testid="recruiting-detail-panel"]')!;
  expect(panel.textContent).toContain("Engineer at Stored Company");
  expect(panel.textContent).toContain("Previous Company");
  expect(panel.textContent).toContain("Independent consulting");
  expect(panel.textContent).toContain("Builds distributed systems");
  expect(panel.textContent).toContain("PostgreSQL");
  expect(panel.textContent).not.toContain("Education");
  expect(panel.textContent).not.toContain("Agent assessment");
  expect([...panel.querySelectorAll("li")].map((row) => row.textContent).join(" ")).not.toContain(
    "unstructured data",
  );
  const original = [...panel.querySelectorAll("details")].find(
    (details) => details.querySelector("summary")?.textContent === "Source text",
  );
  expect(original?.open).toBe(false);
  expect(original?.textContent).toContain("unstructured data");
});

it("shows an owned contact-only profile without fabricating a role or reading role history", async () => {
  const current = {
    view: "contact" as const,
    role: null,
    crm: false,
    person: {
      candidateId: "contact-only",
      name: "Taylor Example",
      title: "Engineer",
      company: "Example Labs",
      email: "taylor@example.test",
      profileImageUrl: "https://assets.example.test/person.png",
      roles: [],
    },
  };
  const controller = {
    current,
    stack: [current],
    open: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    close: vi.fn(),
    pending: null,
    restore: vi.fn(),
  };
  crmData.mockClear();
  recordView.mockClear();
  const view = await mount(
    <RecruitingChatContextProvider
      value={{ setSelectedContact, setSelectedEmail: () => undefined }}
    >
      <RecruitingDetailPanel controller={controller} />
    </RecruitingChatContextProvider>,
  );
  expect(view.textContent).toContain("Taylor Example");
  expect(view.textContent).toContain("taylor@example.test");
  expect(view.querySelector('img[src="https://assets.example.test/person.png"]')).not.toBeNull();
  expect(button(view, "Activity")).toBeUndefined();
  expect(button(view, "Notes")).toBeUndefined();
  expect(crmData).not.toHaveBeenCalled();
  expect(recordView).not.toHaveBeenCalled();
});

it("shows shortlist success only after persistence and lets a failed change retry", async () => {
  let finish!: (saved: boolean) => void;
  const set = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const target = {
    view: "contact" as const,
    role: null,
    crm: false,
    person: ada,
    actions: { shortlist: { shortlisted: false, set } },
  };
  const controller: RecruitingDetailController = {
    stack: [target],
    current: target,
    open: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    close: vi.fn(),
    pending: null,
    restore: vi.fn(),
  };
  const view = await mount(
    <RecruitingChatContextProvider value={{ setSelectedContact, setSelectedEmail: vi.fn() }}>
      <RecruitingDetailPanel controller={controller} />
    </RecruitingChatContextProvider>,
  );
  await act(async () => button(view, "Shortlist")!.click());
  expect(button(view, "Shortlist")!.disabled).toBe(true);
  expect(button(view, "Shortlisted")).toBeUndefined();
  await act(async () => finish(false));
  expect(button(view, "Shortlist")!.getAttribute("aria-pressed")).toBe("false");
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("Could not update shortlist");
  set.mockRejectedValueOnce(new Error("offline"));
  await act(async () => button(view, "Shortlist")!.click());
  expect(button(view, "Shortlist")!.getAttribute("aria-pressed")).toBe("false");
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("Could not update shortlist");
  await act(async () => button(view, "Shortlist")!.click());
  await act(async () => finish(true));
  expect(button(view, "Shortlisted")!.getAttribute("aria-pressed")).toBe("true");
  expect(view.querySelector('[role="alert"]')).toBeNull();
});

function AllContactsDrawer() {
  const detail = useRecruitingDetailController("thread-1");
  return (
    <RecruitingChatContextProvider value={{ setSelectedContact, setSelectedEmail: () => undefined }}>
      <RecruitingDetailProvider value={detail}>
        <button
          type="button"
          onClick={() =>
            detail.open({
              view: "contact",
              crm: false,
              role: { roleId: "role-1", spaceId: "space-1", conversation: { groupId: "group-1" } },
              person: {
                candidateId: "ada-key",
                searchCandidateKey: "ada-key",
                name: "Ada",
                roles: [
                  { id: "role-1", title: "First role", groupId: "group-1", candidateKey: "ada-key" },
                  { id: "role-2", title: "Second role", groupId: "group-2", candidateKey: "ada-key-2" },
                ],
              },
            })
          }
        >
          Open Ada
        </button>
        <RecruitingDetailPanel controller={detail} />
      </RecruitingDetailProvider>
    </RecruitingChatContextProvider>
  );
}

it("shows a person's filed résumé from every role when opened outside one role", async () => {
  // Regression (12-13 new-account walk): the all-contacts drawer read only the first role, so a
  // résumé filed in the person's other role showed as "No email materials are filed".
  materials.mockImplementation(async ({ roleId }: { roleId: string }) =>
    roleId === "role-2"
      ? { status: "available", items: [{
          category: "resume", currentResume: true, receivedAt: checkedAt, subject: "My resume",
          inboxId: "in-2", sourceId: "box-2", providerMessageId: "p-2",
          source: { kind: "url", url: "https://resume.example.test/ada" },
        }] }
      : { status: "no_archived_materials", items: [] },
  );
  const view = await mount(<AllContactsDrawer />);
  await act(async () => button(view, "Open Ada")!.click());
  await settle();
  await openResume(view);
  const drawer = panel(view)!;
  expect(materials).toHaveBeenCalledWith({ roleId: "role-2", candidateKeys: ["sourced:ada-key-2"] });
  expect(drawer.textContent).toContain("Second role");
  expect(drawer.querySelector('a[href="https://resume.example.test/ada"]')).not.toBeNull();
  expect(drawer.textContent).not.toContain("No email materials are filed");
});

it("updates the shortlist action when a linked contact's cached row is revalidated", async () => {
  let refresh!: (roleId: string) => void;
  function LinkedContact() {
    const detail = useRecruitingDetailController("thread-1");
    const [updatedRole, update] = useState<string>();
    refresh = update;
    const candidate: RecruitingCandidate = {
      ...ada, roleId: updatedRole ?? "role-1", candidateKey: ADA,
      revision: updatedRole ? 2 : 1, shortlisted: !updatedRole, shortlistedAt: updatedRole ? null : checkedAt,
      company: null, resumeUrl: null, evidenceUrls: null, issues: [], crm: null,
      decision: null, decisionReason: null, decisionAt: null, discoveryCount: 1,
      firstDiscoveredAt: checkedAt, lastDiscoveredAt: checkedAt,
    };
    return (
      <RecruitingChatContextProvider value={{ setSelectedContact, setSelectedEmail: vi.fn() }}>
        <RecruitingDetailProvider value={detail}>
          <ContactsTab roleId="role-1" spaceId="space-1" sourced={{
            items: [candidate], loading: false, failed: false, retry: vi.fn(), total: 1,
            hasMore: false, loadMore: vi.fn(), includeCrm: false, ready: true,
            shortlistFailedKey: null, setShortlist: vi.fn(), openEvidence: vi.fn(),
          }} />
          <RecruitingDetailPanel controller={detail} />
        </RecruitingDetailProvider>
      </RecruitingChatContextProvider>
    );
  }
  const view = await mount(<LinkedContact />, `/role?view=contacts&detail=notes.sourced:${ADA}&note=saved-note`);
  const drawer = panel(view)!;
  expect(button(drawer, "Shortlisted")?.getAttribute("aria-pressed")).toBe("true");
  const note = drawer.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Draft");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => refresh("role-2"));
  expect(button(drawer, "Shortlisted")?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => refresh("role-1"));
  expect(panel(view)).toBe(drawer);
  expect(drawer.querySelector("textarea")?.value).toBe("Draft");
  expect(button(drawer, "Shortlist")?.getAttribute("aria-pressed")).toBe("false");
});

it("shows a pending email lookup when reopening a candidate from a link", async () => {
  const key = "contact:pending";
  listCandidates.mockResolvedValue({
    items: [{ candidateKey: key, roleId: "role-1", name: "Bo", contactLookup: "still_looking" }],
    nextCursor: null,
  });
  const view = await mount(<Workbench />, `/app/g/group-1?view=contacts&detail=contact.${key}`);
  expect(panel(view)?.querySelector("h2")?.textContent).toBe("Bo");
  expect(panel(view)?.textContent).toContain("Still looking");
});

it("resolves a mail profile outside the visible search by exact role and key", async () => {
  const key = "contact:off.page@example.test";
  const controller: RecruitingDetailController = {
    stack: [],
    open: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    close: vi.fn(),
    pending: `contact.${key}`,
    restore: vi.fn(),
  };
  listCandidates.mockResolvedValue({
    items: [
      { candidateKey: key, roleId: "other", name: "Wrong role" },
      { candidateKey: "another", roleId: "role-1", name: "Wrong person" },
      { candidateKey: key, roleId: "role-1", name: "Off page" },
    ],
    nextCursor: null,
  });
  await mount(
    <RecruitingDetailProvider value={controller}>
      <ContactsTab roleId="role-1" spaceId="space-1" crmTarget={null} />
    </RecruitingDetailProvider>,
  );
  await vi.waitFor(() =>
    expect(controller.restore).toHaveBeenCalledWith(
      expect.objectContaining({
        view: "contact",
        person: expect.objectContaining({ candidateId: key, name: "Off page" }),
      }),
    ),
  );
  expect(listCandidates).toHaveBeenCalledWith(
    expect.objectContaining({ query: key, roleId: "role-1", search: "all" }),
    expect.anything(),
  );
});
