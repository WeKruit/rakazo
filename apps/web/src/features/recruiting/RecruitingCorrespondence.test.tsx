import "../../shared/query.test-support";
// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { RecruitingOutreachSequenceSchema } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const preview = vi.hoisted(() => vi.fn());
const fetchArtifactBytes = vi.hoisted(() => vi.fn());
const readCorrespondence = vi.hoisted(() => vi.fn());
const getWorkspace = vi.hoisted(() => vi.fn());
const crmData = vi.hoisted(() => vi.fn());
const openDetail = vi.hoisted(() => vi.fn());
vi.mock("./detail", () => ({ useRecruitingDetail: () => ({ open: openDetail }) }));
vi.mock("../../shared/artifact-open", () => ({ fetchArtifactBytes }));
vi.mock("../../shared/auth", () => ({
  authClient: { useSession: () => ({ data: { user: { id: "reader" } } }) },
}));
vi.mock("../../shared/rpc", () => ({
  rpc: {
    recruiting: {
      correspondence: readCorrespondence,
      getWorkspace,
      crmData,
      inboxReadState: () => Promise.resolve({ initializedAt: "2026-11-01T00:00:00Z", items: [] }),
    },
  },
}));
vi.mock("../../shared/components/ArtifactFileCard", () => ({
  ArtifactFileCard: (props: { artifactId: string; name: string }) => {
    preview(props);
    return <article data-artifact-id={props.artifactId}>{props.name}</article>;
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { RecruitingCorrespondence } from "./RecruitingCorrespondence";

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  getWorkspace.mockResolvedValue(null);
  readCorrespondence.mockResolvedValue({
    status: "not_checked",
    checkedAt: null,
    connections: [],
    emails: [],
    events: [],
    partial: false,
  });
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
function file(
  artifactId: string,
  name: string,
): Extract<ThreadMessage["blocks"][number], { kind: "file" }> {
  return { kind: "file", artifactId, name, mimeType: "text/markdown", size: 120 };
}
function message(id: string, botId: string, blocks: ThreadMessage["blocks"]): ThreadMessage {
  return {
    id,
    botId,
    threadId: "role-thread",
    seq: 1,
    role: "bot",
    blocks,
    createdAt: "2026-10-21T20:00:00Z",
  };
}
async function mount(props: Partial<ComponentProps<typeof RecruitingCorrespondence>> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const conversation = vi.fn();
  const checkService = vi.fn().mockResolvedValue(true);
  const connections = vi.fn();
  let currentProps = props;
  async function render(next: typeof props = {}) {
    currentProps = { ...currentProps, ...next };
    await act(async () =>
      root.render(
        <RecruitingCorrespondence
          view="sequence"
          messages={[]}
          artifactTarget={{ groupId: "role-group" }}
          onConversation={conversation}
          onRequest={conversation}
          onCheckService={checkService}
          onOpenConnections={connections}
          {...currentProps}
        />,
      ),
    );
  }
  await render();
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  async function click(text: string) {
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === text || item.getAttribute("aria-label") === text,
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  }
  return { container, click, conversation, checkService, connections, render };
}

it("shows outbound work before the first sent email appears", async () => {
  readCorrespondence.mockResolvedValue({roleId:"role-1",status:"empty",checkedAt:null,connections:[],emails:[],events:[],partial:false,
    outboundWork:[{id:"1",recipient:"a@example.test",subject:"Intro",state:"approval",at:"2026-12-02T12:00:00Z"}]});
  const view=await mount({view:"inbox",threadId:"role-thread"});
  const list=view.container.querySelector('[aria-label="Outgoing emails"]');
  expect(list?.textContent).toContain("a@example.test");
  expect(list?.textContent).toContain("Awaiting your approval");
});

it("shows saved Outreach files by actual owner, deduplicates native attachments and preserves artifact scope", async () => {
  const draft = file("real-saved-draft", "Candidate correspondence.md");
  const second = file("another-saved-draft", "Follow-ups.md");
  const view = await mount({
    outreachBotIds: ["outreach"],
    messages: [
      message("source", "sourcer", [file("not-a-draft", "Email draft.md")]),
      message("draft", "outreach", [draft, second]),
      message("repeat", "outreach", [draft]),
    ],
  });
  expect(view.container.textContent).not.toContain("Email draft.md");
  expect(view.container.querySelectorAll(".hire-step-list > button")).toHaveLength(2);
  expect(preview).toHaveBeenLastCalledWith({ target: { groupId: "role-group" }, ...draft });
  await view.click("Follow-ups.md");
  expect(preview).toHaveBeenLastCalledWith({ target: { groupId: "role-group" }, ...second });
  expect(view.container.textContent).not.toMatch(/Sent|Recipients|Scheduled/);
  expect(view.conversation).not.toHaveBeenCalled();
});

it("does not infer draft ownership or sequence steps from filenames", async () => {
  const view = await mount({
    messages: [message("draft", "unassigned-bot", [file("any-file", "First email draft.md")])],
  });
  expect(preview).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain("No outreach files loaded");
  await view.click("Prepare drafts");
  expect(view.conversation).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Don't send"));
});

it.each(["inbox", "interview"] as const)(
  "reads saved %s results and distinguishes an unchecked service from an empty result",
  async (kind) => {
    const view = await mount({
      view: kind,
      outreachBotIds: ["outreach"],
      messages: [
        message("chat", "outreach", [{ kind: "text", text: "Sent and interview scheduled" }]),
      ],
    });
    expect(readCorrespondence).toHaveBeenCalledExactlyOnceWith({
      groupId: "role-group",
      view: kind,
    }, { signal: expect.any(AbortSignal) });
    expect(view.container.textContent).toContain("Not checked yet");
    expect(view.container.textContent).not.toContain("Sent and interview scheduled");
    expect(view.container.querySelector("textarea,input,select")).toBeNull();
    await view.click(kind === "inbox" ? "Check inbox" : "Check availability");
    expect(view.conversation).not.toHaveBeenCalled();
    expect(view.checkService).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Don't send"),
    );
    await view.click("Manage connections");
    expect(view.connections).toHaveBeenCalledExactlyOnceWith();
  },
);

it("renders only retained email fields, supports selection and never treats assistant narration as mail", async () => {
  const selection = vi.fn();
  const crm = {
    serverRevision: 2,
    organizationId: "11111111-1111-4111-8111-111111111111",
    crmRoleId: "22222222-2222-4222-8222-222222222222",
    candidateId: "33333333-3333-4333-8333-333333333333",
    threadId: "original-crm-thread",
    direction: "received" as const,
    eaccount: "recruiter@example.test",
  };
  readCorrespondence.mockResolvedValue({
    roleId: "role-1",
    status: "ready",
    checkedAt: "2026-10-22T01:00:00Z",
    connections: [{ name: "Mailbox", status: "configured" }],
    emails: [
      {
        id: "email-1",
        sourceName: "Selected mailbox",
        sourceId: "mailbox-1",
        providerMessageId: "provider-message-1",
        savedRead: null,
        crm,
        sender: "one@example.test",
        recipients: ["team@example.test"],
        subject: "Interview question",
        body: "Can we speak Thursday? <script>unsafe()</script>",
        snippet: false,
        date: "2026-10-22T00:00:00Z",
        url: null,
      },
      {
        id: "email-2",
        sourceName: "Other mailbox",
        sourceId: "mailbox-2",
        providerMessageId: "provider-message-2",
        savedRead: null,
        sender: "two@example.test",
        recipients: [],
        subject: "Another reply",
        body: "Please share the role.",
        snippet: true,
        date: null,
        url: null,
      },
    ],
    events: [],
    partial: true,
  });
  const view = await mount({ view: "inbox", threadId: "role-thread", onEmailSelection: selection });
  expect(selection).toHaveBeenLastCalledWith(
    expect.objectContaining({
      roleId: "role-1",
      emailId: "email-1",
      sourceName: "Selected mailbox",
      crm,
    }),
  );
  expect(view.container.textContent).toContain("Can we speak Thursday?");
  expect(view.container.querySelector("script")).toBeNull();
  expect(view.container.textContent).toContain("There may be more replies");
  const rails = view.container.querySelectorAll<HTMLButtonElement>(
    'section[aria-label="Candidate conversations"] button',
  );
  await act(async () => rails[1]!.click());
  expect(selection).toHaveBeenLastCalledWith(
    expect.objectContaining({ emailId: "email-2", sourceName: "Other mailbox", snippet: true }),
  );
  expect(view.container.textContent).toContain("Please share the role.");
  expect(view.container.textContent).toContain("Only the start of this email is shown.");
  expect(view.conversation).not.toHaveBeenCalled();
  await view.render({ view: "interview" });
  expect(selection).toHaveBeenLastCalledWith(undefined);
});

it("never supplies a previous principal's selected email while the same target is being reauthorized", async () => {
  const email = {
    id: "old-email",
    sourceName: "Mailbox",
    sourceId: "mailbox",
    providerMessageId: "original",
    savedRead: null,
    sender: null,
    recipients: [],
    subject: "Old private mail",
    body: "Private",
    date: null,
    snippet: true,
    url: null,
  };
  readCorrespondence.mockResolvedValueOnce({
    roleId: "role-1",
    status: "ready",
    checkedAt: null,
    connections: [],
    emails: [email],
    events: [],
    contacts: [],
    partial: false,
  });
  const view = await mount({
    view: "inbox",
    threadId: "role-thread",
    readCacheScope: "first-principal",
    onEmailSelection: vi.fn(),
  });
  readCorrespondence.mockReturnValueOnce(new Promise(() => {}));
  const nextSelection = vi.fn();
  await view.render({ readCacheScope: "second-principal", onEmailSelection: nextSelection });
  expect(nextSelection).not.toHaveBeenCalledWith(expect.objectContaining({ emailId: email.id }));
  expect(view.container.textContent).not.toContain(email.subject);
});

it("shows a credential-store outage without asking the user to reconnect or hiding saved mail", async () => {
  readCorrespondence.mockResolvedValue({
    status: "ready",
    checkedAt: null,
    connections: [{ name: "Recruiting CRM", status: "unavailable", checkIssue: null }],
    emails: [
      {
        id: "saved",
        sender: "person@example.test",
        recipients: [],
        subject: "Saved reply",
        body: "Original reply remains",
        snippet: false,
        date: null,
        url: null,
      },
    ],
    events: [],
    partial: false,
  });
  const view = await mount({ view: "inbox" });
  expect(view.container.textContent).toContain("Temporarily unavailable");
  expect(view.container.textContent).toContain("Original reply remains");
  expect(view.container.textContent).not.toContain("Connect account");
});

it.each([
  ["inbox", "failed", "A saved check failed.", false],
  ["interview", "unsupported", "A saved result cannot be displayed.", true],
] as const)(
  "shows a service's %s check issue without hiding other saved results",
  async (kind, status, text, diagnostics) => {
    readCorrespondence.mockResolvedValue({
      status: "ready",
      checkedAt: "2026-10-22T01:00:00Z",
      connections: [
        { name: "Available service", status: "configured", checkIssue: null },
        {
          name: "Affected service",
          status: "configured",
          checkIssue: { status, checkedAt: "2026-10-22T01:00:00Z" },
        },
      ],
      emails: [
        {
          id: "saved",
          sender: "person@example.test",
          recipients: [],
          subject: "Saved reply",
          body: "Original reply remains",
          snippet: false,
          date: null,
          url: null,
        },
      ],
      events: [
        {
          id: "saved",
          kind: "event",
          title: "Saved interview",
          start: "2026-10-23T10:00:00Z",
          end: "2026-10-23T10:30:00Z",
          timeZone: "UTC",
          attendees: [],
          status: "booked",
          location: null,
          url: null,
        },
      ],
      partial: true,
    });
    const view = await mount({
      view: kind,
      artifactTarget: { groupId: "role-group", includeDiagnostics: diagnostics },
    });
    const alert = view.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(text);
    expect(alert?.closest("li")?.textContent).toContain("Affected service");
    expect(view.container.textContent).toContain("Configured");
    expect(view.container.textContent).toContain(
      kind === "inbox" ? "Original reply remains" : "Saved interview",
    );
    expect(view.container.textContent).not.toMatch(/No saved results|Connect account/);
    await view.click(kind === "inbox" ? "Check inbox" : "Check availability");
    expect(view.conversation).not.toHaveBeenCalled();
    expect(view.checkService).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Don't send"),
    );
  },
);

it("keeps saved results the page cannot show out of the recruiter view", async () => {
  readCorrespondence.mockResolvedValue({
    roleId: "role-1",
    status: "ready",
    checkedAt: "2026-10-22T01:00:00Z",
    connectionChanged: true,
    connections: [
      {
        name: "Mailbox",
        status: "configured",
        checkIssue: { status: "unsupported", checkedAt: "2026-10-22T01:00:00Z" },
      },
    ],
    emails: [
      {
        id: "saved",
        sourceName: "Mailbox",
        sender: "person@example.test",
        recipients: [],
        subject: "Saved reply",
        body: "Original reply remains",
        snippet: false,
        date: null,
        url: null,
      },
    ],
    events: [],
    partial: false,
  });
  const view = await mount({ view: "inbox", threadId: "role-thread" });
  expect(view.container.textContent).toContain("Original reply remains");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(view.container.textContent).not.toMatch(
    /cannot be displayed|earlier connection|saved in this role conversation|Loaded observations|read status unknown/i,
  );
});

it("shows actual observed calendar events separately from available times and does not imply booking", async () => {
  readCorrespondence.mockResolvedValue({
    status: "ready",
    checkedAt: "2026-10-22T01:00:00Z",
    connections: [],
    emails: [],
    partial: false,
    events: [
      {
        id: "event-1",
        kind: "event",
        title: "Recruiting conversation",
        start: "2026-10-23T10:00:00-07:00",
        end: "2026-10-23T10:30:00-07:00",
        timeZone: "America/Los_Angeles",
        attendees: ["one@example.test"],
        status: "tentative",
        location: null,
        url: null,
      },
      {
        id: "slot-1",
        kind: "availability",
        title: null,
        start: "2026-10-23T11:00:00-07:00",
        end: "2026-10-23T11:30:00-07:00",
        timeZone: "America/Los_Angeles",
        attendees: [],
        status: null,
        location: null,
        url: null,
      },
    ],
  });
  const view = await mount({ view: "interview" });
  expect(view.container.textContent).toContain("Recruiting conversation");
  expect(view.container.textContent).toContain("tentative");
  expect(view.container.textContent).toContain("Available time");
  expect(view.container.textContent).toContain("No invitation is created by this view");
  expect(view.conversation).not.toHaveBeenCalled();
});

it.each(["empty", "failed", "unsupported"])(
  "shows the actual %s read outcome without inventing results",
  async (status) => {
    readCorrespondence.mockResolvedValue({
      status,
      checkedAt: "2026-10-22T01:00:00Z",
      connections: [{ name: "Calendar", status: "needs_access" }],
      emails: [],
      events: [],
      partial: false,
    });
    const view = await mount({ view: "interview" });
    expect(view.container.textContent).toContain(
      status === "empty"
        ? "No saved results"
        : status === "failed"
          ? "The last check failed"
          : "This result cannot be displayed yet",
    );
    expect(view.container.textContent).toContain("Enable for this role");
    await view.click("Refresh saved results");
    expect(readCorrespondence).toHaveBeenCalledTimes(2);
    expect(view.conversation).not.toHaveBeenCalled();
  },
);

it("refreshes a preloaded role inbox and confirms only the completed read", async () => {
  const saved = {
    roleId: "role-a", status: "empty" as const, checkedAt: null, connectionChanged: false,
    contacts: [], connections: [], emails: [], events: [], partial: false, nextCursor: null,
  };
  const view = await mount({ view: "inbox", page: { roleId: "role-a", correspondence: saved } });
  expect(readCorrespondence).not.toHaveBeenCalled();
  let finish!: (value: Omit<typeof saved, "checkedAt"> & { checkedAt: string | null }) => void;
  readCorrespondence.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await view.click("Refresh saved results");
  expect(readCorrespondence).toHaveBeenCalledOnce();
  expect(view.container.textContent).toContain("Refreshing…");
  expect(view.container.textContent).not.toContain("Updated");
  await act(async () => finish({ ...saved, checkedAt: "2026-12-03T12:00:00Z" }));
  expect(view.container.querySelector("time")?.dateTime).toBe("2026-12-03T12:00:00Z");
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe("Updated");
  await view.render({ artifactTarget: { groupId: "other-group" }, page: { roleId: "role-b", correspondence: { ...saved, roleId: "role-b" } } });
  expect(view.container.textContent).not.toContain("Updated");
  expect(readCorrespondence).toHaveBeenCalledOnce();
});

it("discards late mail from the previous role and refreshes after native completion, not streamed messages", async () => {
  const selection = vi.fn();
  let finish!: (value: unknown) => void;
  readCorrespondence.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = await mount({
    view: "inbox",
    threadId: "role-thread",
    onEmailSelection: selection,
    refreshSignal: 0,
  });
  await view.render({ artifactTarget: { groupId: "another-role" }, threadId: "another-thread" });
  await act(async () =>
    finish({
      roleId: "old-role",
      status: "ready",
      checkedAt: null,
      connections: [],
      emails: [
        {
          id: "old",
          sourceName: "Old mailbox",
          sender: "old@example.test",
          subject: "Old role email",
          date: null,
          snippet: true,
        },
      ],
      events: [],
      partial: false,
    }),
  );
  expect(view.container.textContent).not.toContain("Old role email");
  expect(selection).not.toHaveBeenCalledWith(expect.objectContaining({ emailId: "old" }));
  expect(readCorrespondence).toHaveBeenCalledTimes(2);
  await view.render({
    messages: [message("stream", "main", [{ kind: "text", text: "Still checking" }])],
  });
  expect(readCorrespondence).toHaveBeenCalledTimes(2);
  await view.render({ refreshSignal: 1 });
  expect(readCorrespondence).toHaveBeenCalledTimes(3);
  expect(readCorrespondence.mock.lastCall![0]).toEqual({ groupId: "another-role", view: "inbox" });
});

it("edits the real three-step sequence and saves an immutable companion through the native callback", async () => {
  const sequence = {
    kind: "wekruit.outreach-sequence",
    version: 1,
    roleTitle: "Robotics engineer",
    recipients: [
      {
        name: "Taylor Example",
        linkedinUrl: "https://example.test/taylor",
        email: null,
        steps: [
          { subject: "First subject", body: "First actual body", dayOffset: 0 },
          { subject: "Follow-up", body: "Second actual body", dayOffset: 4 },
          { subject: "Last follow-up", body: "Third actual body", dayOffset: null },
        ],
      },
    ],
  };
  fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode(JSON.stringify(sequence)));
  const save = vi.fn().mockResolvedValue(undefined);
  const view = await mount({
    outreachBotIds: ["outreach"],
    onSaveDraft: save,
    messages: [
      message("editable", "outreach", [
        { ...file("original-sequence", "Outreach.json"), mimeType: "application/json" },
      ]),
    ],
  });
  await vi.waitFor(() =>
    expect(view.container.querySelector('input[aria-label="Subject"]')).not.toBeNull(),
  );
  const setValue = async (label: string, value: string) =>
    act(async () => {
      const field = view.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[aria-label="${label}"]`,
      )!;
      Object.getOwnPropertyDescriptor(
        field instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  expect(fetchArtifactBytes).toHaveBeenCalledExactlyOnceWith(
    { groupId: "role-group" },
    "original-sequence",
  );
  expect(view.container.textContent).toContain("Taylor Example");
  expect(view.container.textContent).toContain("Email missing");
  expect(view.container.querySelectorAll(".hire-step-list > button")).toHaveLength(3);
  await setValue("Subject", "Revised actual subject");
  await setValue("Message", "Revised actual body");
  await setValue("Send on day", "2");
  await view.click("Save draft");
  const saved = save.mock.calls[0]?.[0];
  expect(saved).toMatchObject({
    sourceArtifactId: "original-sequence",
    name: "Outreach.json",
    clientNonce: expect.any(String),
    sequence: {
      ...sequence,
      revisesArtifactId: "original-sequence",
      recipients: [
        {
          ...sequence.recipients[0],
          steps: [
            { subject: "Revised actual subject", body: "Revised actual body", dayOffset: 2 },
            ...sequence.recipients[0]!.steps.slice(1),
          ],
        },
      ],
    },
  });
  expect(sequence.recipients[0]!.steps[0]!.subject).toBe("First subject");
  expect(view.container.textContent).toContain("Draft saved");
  expect(view.conversation).not.toHaveBeenCalled();
});

it("validates only the editable output contract, preserving missing facts and blank draft fields", () => {
  const sequence = {
    kind: "wekruit.outreach-sequence",
    version: 1,
    roleTitle: "Engineer",
    recipients: [
      {
        name: "Taylor",
        linkedinUrl: null,
        email: null,
        steps: [{ subject: "", body: "", dayOffset: null }],
      },
    ],
  };
  expect(RecruitingOutreachSequenceSchema.parse(sequence)).toEqual(sequence);
  for (const step of [
    { subject: "A", body: "B", dayOffset: -1 },
    { subject: "A", body: "B", dayOffset: 1.5 },
  ]) {
    expect(
      RecruitingOutreachSequenceSchema.safeParse({
        ...sequence,
        recipients: [{ ...sequence.recipients[0], steps: [step] }],
      }).success,
    ).toBe(false);
  }
  expect(
    RecruitingOutreachSequenceSchema.safeParse({
      ...sequence,
      recipients: [{ ...sequence.recipients[0], linkedinUrl: "javascript:alert(1)" }],
    }).success,
  ).toBe(false);
  expect(RecruitingOutreachSequenceSchema.safeParse({ ...sequence, sent: true }).success).toBe(
    false,
  );
});

it("reuses the save nonce after an uncertain result and renews it only after an edit", async () => {
  const sequence = {
    kind: "wekruit.outreach-sequence",
    version: 1,
    roleTitle: "Engineer",
    recipients: [
      {
        name: "Taylor",
        linkedinUrl: null,
        email: null,
        steps: [{ subject: "Subject", body: "Body", dayOffset: null }],
      },
    ],
  };
  fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode(JSON.stringify(sequence)));
  const save = vi
    .fn()
    .mockRejectedValueOnce(new Error("Lost acknowledgement"))
    .mockResolvedValue(undefined);
  const view = await mount({
    outreachBotIds: ["outreach"],
    onSaveDraft: save,
    messages: [
      message("editable", "outreach", [
        { ...file("sequence", "Outreach.json"), mimeType: "application/json" },
      ]),
    ],
  });
  await vi.waitFor(() =>
    expect(view.container.querySelector('input[aria-label="Subject"]')).not.toBeNull(),
  );
  await view.click("Save draft");
  expect(view.container.textContent).toContain("Could not save this draft");
  await view.click("Save draft");
  expect(save.mock.calls[1]?.[0]).toEqual(save.mock.calls[0]?.[0]);
  await act(async () => {
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Subject"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "Changed subject",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await view.click("Save draft");
  expect(save.mock.calls[2]?.[0].clientNonce).not.toBe(save.mock.calls[0]?.[0].clientNonce);
});

it("renders a provider start-only slot without a fabricated end or dangling separator", async () => {
  readCorrespondence.mockResolvedValue({
    status: "ready",
    checkedAt: null,
    connections: [],
    emails: [],
    partial: false,
    events: [
      {
        id: "start-only-slot",
        kind: "availability",
        title: null,
        start: "2026-10-23T13:00:00Z",
        end: null,
        timeZone: "UTC",
        attendees: [],
        status: null,
        location: null,
        url: null,
      },
    ],
  });
  const view = await mount({ view: "interview" });
  const card = view.container.querySelector('section[aria-label="Available time"]')!;
  expect(card.querySelectorAll("time")).toHaveLength(1);
  expect(card.textContent).not.toContain("–");
});

it("shows adjacent half-hour slots as one range per day with the time zone once", async () => {
  const slot = (id: string, start: string, end: string) => ({
    id,
    kind: "availability",
    title: null,
    start: `2026-10-23T${start}:00Z`,
    end: `2026-10-23T${end}:00Z`,
    timeZone: "UTC",
    attendees: [],
    status: null,
    location: null,
    url: null,
  });
  readCorrespondence.mockResolvedValue({
    status: "ready",
    checkedAt: null,
    connections: [],
    emails: [],
    partial: false,
    events: [slot("a", "08:00", "08:30"), slot("b", "08:30", "09:00"), slot("c", "09:00", "09:30")],
  });
  const view = await mount({ view: "interview" });
  const section = view.container.querySelector('section[aria-label="Available time"]')!;
  expect(section.querySelectorAll("time")).toHaveLength(2);
  expect(section.textContent?.match(/UTC/g)).toHaveLength(1);
  expect(view.container.querySelectorAll("article")).toHaveLength(0);
});

it("opens both sent originals in a campaign-free conversation without including another mailbox", async () => {
  const sender = "recruiter@example.test",
    person = "candidate@example.test";
  const emails = ["received", "sent", "received", "sent", "sent"].map((direction, index) => ({
    id: `message-${index}`,
    providerMessageId: `provider-${index}`,
    sourceId: "work-mail",
    sourceName: "Email",
    providerThreadId: "thread",
    eaccount: index === 4 ? "other@example.test" : sender,
    direction,
    sender: direction === "sent" ? sender : person,
    recipients: [direction === "sent" ? person : sender],
    subject: index === 3 ? "The opening" : "Re: The opening",
    body: `Exact original body ${index}`,
    ...(index === 3
      ? {
          attachments: [
            { id: "approved-v1", name: "Role.pdf", mimeType: "application/pdf", size: 794 },
          ],
        }
      : {}),
    savedRead: null,
    snippet: false,
    date: null,
    url: null,
  }));
  readCorrespondence.mockResolvedValue({
    roleId: "role-1",
    status: "ready",
    checkedAt: null,
    connections: [],
    emails,
    events: [],
    partial: false,
  });
  const view = await mount({ view: "inbox", threadId: "role-thread" });
  expect(
    view.container.querySelectorAll('section[aria-label="Candidate conversations"] button'),
  ).toHaveLength(2);
  const thread = view.container.querySelector('[data-testid="email-conversation"]')!;
  const selected = () => thread.querySelector("article")!;
  expect(selected().textContent).toContain(emails[0]!.body);
  for (const i of [1, 3]) {
    const history = [...thread.querySelectorAll("details")].find((element) =>
      element.textContent?.includes(emails[i]!.body),
    )!;
    await act(async () => {
      history.open = true;
      history.dispatchEvent(new Event("toggle"));
    });
    expect(selected().textContent).toContain(emails[i]!.body);
    const original = selected().querySelector("a[href*=mailMessage]") as HTMLAnchorElement;
    expect(new URL(original.href).searchParams.get("mailMessage")).toBe(emails[i]!.providerMessageId);
    expect(new URL(original.href).searchParams.get("role")).toBe("role-1");
    // The recruiter's own sending address reads as "You" (user 12-18: addresses stay hidden).
    expect(selected().textContent).not.toContain(sender);
    expect(selected().textContent).toContain("You");
    expect(selected().textContent).toContain(person);
    expect(selected().querySelector('[data-artifact-id="approved-v1"]')?.textContent ?? null).toBe(
      i === 3 ? "Role.pdf" : null,
    );
  }
  expect(preview).toHaveBeenCalledWith(
    expect.objectContaining({ artifactId: "approved-v1", target: { groupId: "role-group" } }),
  );
  expect(thread.textContent).not.toContain(emails[4]!.body);
});

it("keeps canonical mailbox, campaign and recorded thread selections exact in the shared conversation", async () => {
  const selection = vi.fn();
  const crm = {
    serverRevision: 1,
    organizationId: "11111111-1111-4111-8111-111111111111",
    crmRoleId: "22222222-2222-4222-8222-222222222222",
    candidateId: "33333333-3333-4333-8333-333333333333",
    threadId: "recorded-thread",
    direction: "received" as const,
  };
  getWorkspace.mockResolvedValue({
    role: { id: "role-1", spaceId: "space" },
    crmTarget: { target: { mcpServerId: "source", ...crm } },
  });
  crmData.mockResolvedValue({
    operation: "candidates",
    source: { serverId: "source", serverRevision: 1, organizationId: crm.organizationId },
    items: [{ candidateId: crm.candidateId, name: "Verified person" }],
    total: 1,
    nextOffset: null,
  });
  const email = (id: string, changes: Record<string, unknown> = {}) => ({
    id,
    crm,
    sourceId: "source",
    sourceName: "Connected mail",
    providerMessageId: `provider-${id}`,
    savedRead: null,
    sender: "person@example.test",
    recipients: ["recruiter@example.test"],
    subject: "Same subject",
    body: `Body ${id}`,
    snippet: false,
    date: "2026-10-22T00:00:00Z",
    url: null,
    eaccount: "first@example.test",
    campaignId: "campaign-one",
    providerThreadId: "recorded-thread",
    ...changes,
  });
  readCorrespondence.mockResolvedValue({
    roleId: "role-1",
    status: "ready",
    checkedAt: null,
    connections: [],
    events: [],
    partial: false,
    emails: [
      email("first"),
      email("second"),
      email("other-mailbox", { eaccount: "other@example.test" }),
      email("other-campaign", { campaignId: "campaign-two" }),
      email("unknown-thread-one", { providerThreadId: null }),
      email("unknown-thread-two", { providerThreadId: null }),
      email("unknown-mailbox-one", { eaccount: null }),
      email("unknown-mailbox-two", { eaccount: null }),
    ],
  });
  const view = await mount({ view: "inbox", threadId: "role-thread", onEmailSelection: selection });
  const conversation = () => view.container.querySelector('[data-testid="email-conversation"]')!;
  expect(conversation()).not.toBeNull();
  expect(view.container.querySelector('[aria-label="Verified person"]')).not.toBeNull();
  await view.click("Profile");
  expect(openDetail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      view: "contact",
      person: expect.objectContaining({ candidateId: crm.candidateId, name: "Verified person" }),
      role: { roleId: "role-1", spaceId: "space", conversation: { groupId: "role-group" } },
    }),
  );
  expect(conversation().textContent).toContain("Body first");
  expect(conversation().textContent).toContain("Body second");
  expect(conversation().textContent).not.toContain("Body other-mailbox");
  expect(conversation().textContent).not.toContain("Body other-campaign");
  expect(conversation().textContent).not.toContain("Body unknown-thread");
  const details = conversation().querySelector("details")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(selection).toHaveBeenLastCalledWith(
    expect.objectContaining({
      emailId: "second",
      providerThreadId: "recorded-thread",
      campaignId: "campaign-one",
      eaccount: "first@example.test",
    }),
  );
  await view.click("Draft reply");
  expect(view.conversation).toHaveBeenLastCalledWith(
    "Draft a reply to this email.",
  );
  const choose = async (label: string, index: number) => {
    const select = view.container.querySelector<HTMLSelectElement>(
      `select[aria-label="${label}"]`,
    )!;
    await act(async () => {
      select.value = select.options[index]!.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  // An email from another send is its own conversation; there is no batch to choose.
  expect(view.container.querySelector('select[aria-label="Email batch"]')).toBeNull();
  await choose("Conversation", 1);
  expect(selection).toHaveBeenLastCalledWith(
    expect.objectContaining({ emailId: "other-campaign", campaignId: "campaign-two" }),
  );
  await choose("Conversation", 2);
  expect(conversation().textContent).toContain("Body unknown-thread-one");
  expect(conversation().textContent).not.toContain("Body unknown-thread-two");
  await choose("Source", 1);
  expect(selection).toHaveBeenLastCalledWith(
    expect.objectContaining({ emailId: "other-mailbox", eaccount: "other@example.test" }),
  );
  expect(conversation().textContent).not.toContain("Body second");
  await choose("Source", 2);
  expect(conversation().textContent).toContain("Body unknown-mailbox-one");
  expect(conversation().textContent).not.toContain("Body unknown-mailbox-two");
  await choose("Conversation", 1);
  expect(conversation().textContent).toContain("Body unknown-mailbox-two");
  expect(conversation().textContent).not.toContain("Body unknown-mailbox-one");
});

it.each(["source", "revision", "organization", "role"])(
  "does not join a candidate from mismatched %s provenance",
  async (mismatch) => {
    const target = {
      mcpServerId: "source",
      serverRevision: 1,
      organizationId: "11111111-1111-4111-8111-111111111111",
      crmRoleId: "22222222-2222-4222-8222-222222222222",
    };
    const candidateId = "33333333-3333-4333-8333-333333333333";
    getWorkspace.mockResolvedValue({
      role: { id: "role-1", spaceId: "space" },
      crmTarget: { target },
    });
    crmData.mockResolvedValue({
      operation: "candidates",
      source: {
        serverId: target.mcpServerId,
        serverRevision: 1,
        organizationId: target.organizationId,
      },
      items: [{ candidateId, name: "Verified directory person" }],
      total: 1,
      nextOffset: null,
    });
    readCorrespondence.mockResolvedValue({
      roleId: "role-1",
      status: "ready",
      checkedAt: null,
      connections: [],
      events: [],
      partial: false,
      emails: [
        {
          id: "mail",
          sourceId: mismatch === "source" ? "other" : "source",
          sourceName: "CRM",
          providerMessageId: "original",
          savedRead: null,
          sender: "Do not infer <person@example.test>",
          recipients: [],
          subject: "Actual mail",
          body: "Original body",
          snippet: false,
          date: null,
          url: null,
          crm: {
            serverRevision: mismatch === "revision" ? 2 : 1,
            organizationId:
              mismatch === "organization"
                ? "44444444-4444-4444-8444-444444444444"
                : target.organizationId,
            crmRoleId:
              mismatch === "role" ? "55555555-5555-4555-8555-555555555555" : target.crmRoleId,
            candidateId,
            threadId: null,
            direction: "received",
          },
        },
      ],
    });
    const view = await mount({ view: "inbox", threadId: "role-thread" });
    const conversation = view.container.querySelector('[data-testid="email-conversation"]')!;
    expect(conversation.textContent).toContain("Original body");
    expect(conversation.textContent).not.toContain("Verified directory person");
    expect(
      [...conversation.querySelectorAll("button")].some(
        (button) => button.textContent === "Profile",
      ),
    ).toBe(false);
    // The row names the address the mail came from, never a guessed person.
    expect(
      [...view.container.querySelectorAll("button")].find((button) => button.textContent?.includes("Do not infer <person@example.test>")) ?? null,
    ).not.toBeNull();
    expect(openDetail).not.toHaveBeenCalled();
  },
);

it("filters only observed unread mail without treating unknown status as read or modifying messages", async () => {
  const selected = vi.fn();
  const emails = [true, false, null, undefined].map((unread, index) => ({
    id: `observed-${index}`,
    sourceName: "Mailbox",
    sourceId: "source",
    providerMessageId: `provider-${index}`,
    savedRead: null,
    sender: "candidate@example.test",
    recipients: ["owner@example.test"],
    subject: `Observed ${index}`,
    body: `Body ${index}`,
    snippet: false,
    date: "2026-10-23T12:00:00Z",
    url: null,
    unread,
    ...(index === 0
      ? {
          leadId: "11111111-1111-4111-8111-111111111111",
          step: "2",
          observedAt: "2026-10-23T13:00:00Z",
        }
      : {}),
  }));
  readCorrespondence.mockResolvedValue({
    roleId: "role",
    status: "ready",
    checkedAt: null,
    connections: [],
    emails,
    events: [],
    partial: true,
  });
  const view = await mount({ view: "inbox", threadId: "thread", onEmailSelection: selected });
  expect(
    view.container.querySelector('[aria-label="Observed email metadata"]')?.textContent,
  ).toContain("Unread");
  expect(view.container.textContent).not.toContain("11111111-1111-4111-8111-111111111111");
  await view.click("Unread");
  expect(view.container.querySelectorAll('[aria-label="Candidate conversations"] li')).toHaveLength(
    1,
  );
  expect(view.container.textContent).not.toContain("Observed 1");
  expect(selected).toHaveBeenLastCalledWith(
    expect.objectContaining({ emailId: "observed-0", providerMessageId: "provider-0" }),
  );
  await view.click("All");
  const rows = view.container.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Candidate conversations"] li button',
  );
  await act(async () => rows[2]!.click());
  expect(view.container.querySelector('[aria-label="Observed email metadata"]')?.textContent).toBe(
    "",
  );
  expect(readCorrespondence).toHaveBeenCalledTimes(1);
  expect(view.conversation).not.toHaveBeenCalled();
  expect(view.container.querySelector('a[href*="instantly"]')).toBeNull();
});

it.each([
  { count: 0, partial: true },
  { count: 1, partial: true },
  { count: 0, partial: false },
])("keeps native Inbox zero/history honest ($count/$partial)", async ({ count, partial }) => {
  const emails = Array.from({ length: count }, (_, index) => ({
    id: `saved-${index}`,
    sourceId: "mail-source",
    sourceName: "Mailbox",
    providerMessageId: `provider-${index}`,
    savedRead: null,
    direction: "received",
    sender: "candidate@example.test",
    recipients: [],
    subject: "Saved candidate reply",
    body: "Retained conversation history",
    snippet: false,
    date: null,
    url: null,
  }));
  readCorrespondence.mockResolvedValue({
    roleId: "role",
    status: count ? "ready" : "empty",
    checkedAt: null,
    connections: [],
    emails,
    events: [],
    contacts: [],
    partial,
    nextCursor: null,
  });
  const view = await mount({ view: "inbox", threadId: "thread" });
  expect(view.container.textContent?.includes("There may be more replies.")).toBe(partial);
  expect(view.container.textContent?.match(/No replies yet\./g)?.length ?? 0).toBe(
    !count && !partial ? 1 : 0,
  );
  expect(view.container.textContent).not.toContain("No stored emails");
  if (count) expect(view.container.textContent).toContain("Retained conversation history");
  expect(readCorrespondence).toHaveBeenCalledTimes(1);
});

it("opens imported email attachments through the existing scoped artifact card", async () => {
  readCorrespondence.mockResolvedValue({
    roleId: "role",
    status: "ready",
    checkedAt: "2026-10-23T00:00:00.000Z",
    connections: [],
    emails: [
      {
        id: "imported-mail",
        sourceName: "Email history",
        sourceId: "history",
        providerMessageId: "original-mail",
        savedRead: null,
        imported: true,
        direction: "received",
        sender: "candidate@example.test",
        recipients: ["recruiter@example.test"],
        subject: "Resume attached",
        body: "This is my complete original reply.",
        snippet: false,
        date: "2026-10-22T00:00:00.000Z",
        url: null,
        attachments: [
          { id: "original-resume", name: "Resume.pdf", mimeType: "application/pdf", size: 120 },
        ],
      },
    ],
    events: [],
    contacts: [],
    partial: false,
    nextCursor: null,
  });
  const view = await mount({ view: "inbox", threadId: "thread" });
  expect(view.container.textContent).toContain("This is my complete original reply.");
  expect(view.container.querySelector('[data-artifact-id="original-resume"]')).not.toBeNull();
  expect(preview).toHaveBeenCalledWith(
    expect.objectContaining({
      artifactId: "original-resume",
      target: { groupId: "role-group" },
    }),
  );
});

it("never names a platform-run mail provider; the recruiter's own mailbox keeps its name", async () => {
  readCorrespondence.mockResolvedValue({
    status: "ready",
    checkedAt: "2026-10-22T01:00:00Z",
    connections: [
      { name: "Instantly", status: "configured", checkIssue: null },
      { name: "Gmail", status: "configured", checkIssue: null },
    ],
    emails: [
      {
        id: "saved",
        sourceName: "Instantly",
        sender: "person@example.test",
        recipients: [],
        subject: "Saved reply",
        body: "Original reply remains",
        snippet: false,
        date: null,
        url: null,
      },
    ],
    events: [],
    partial: false,
  });
  const view = await mount({ view: "inbox" });
  expect(view.container.textContent).toContain("Gmail");
  expect(view.container.textContent).toContain("Original reply remains");
  expect(view.container.textContent).not.toContain("Instantly");
});
