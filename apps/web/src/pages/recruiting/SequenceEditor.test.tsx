// @vitest-environment jsdom
import type { RecruitingSequenceOutput } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate, useParams } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SequenceEditor } from "./SequenceEditor";

const session = vi.hoisted(() => ({ userId: "sequence-user" }));
vi.mock("../../lib/auth", () => ({
  authClient: {
    useSession: () => ({ data: { user: { id: session.userId } } }),
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
const campaign: RecruitingSequenceOutput = {
  roleId: "role",
  roleTitle: "Engineer",
  mailboxes: ["team@example.test"],
  campaign: {
    id,
    name: "Engineer",
    status: 0,
    editable: true,
    revision: "a".repeat(64),
    eaccount: "team@example.test",
    timezone: "America/Chicago",
    send_hours: "any_time",
    steps: [
      { subject: "Hi {{first_name}}", body: "Hello", delay_days: 0 },
      { subject: "Follow up", body: "Any thoughts?", delay_days: 3 },
    ],
  },
};

it("reopens actual steps and save never activates; sending goes through the agent", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const execute = vi.fn(async () => campaign);
  const ask = vi.fn();
  await act(async () =>
    root.render(
      <SequenceEditor roleId="role" serverId="server" execute={execute} onAskAgent={ask} />,
    ),
  );
  expect(
    [...container.querySelectorAll<HTMLTextAreaElement>('textarea[name^="body-"]')].map(
      (el) => el.value,
    ),
  ).toEqual(["Hello", "Any thoughts?"]);
  expect(
    [...container.querySelectorAll('input[type="number"]')].map(
      (el) => (el as HTMLInputElement).value,
    ),
  ).toEqual(["0", "3"]);
  await act(async () =>
    container
      .querySelector('form[id$="-form"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(execute).toHaveBeenLastCalledWith({
    operation: "save",
    roleId: "role",
    serverId: "server",
    campaignId: id,
    expectedRevision: "a".repeat(64),
    draft: {
      name: "Engineer",
      eaccount: "team@example.test",
      timezone: "America/Chicago",
      send_hours: "any_time",
      steps: campaign.campaign!.steps,
    },
  });
  const calls = execute.mock.calls.length;
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Review and send")!
      .click(),
  );
  expect(ask).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledTimes(calls);
  await act(async () => root.unmount());
});

it("changes emails that are already sending only after the page's confirm", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const sending = { ...campaign, campaign: { ...campaign.campaign!, status: 1 } };
  const execute = vi.fn(async () => sending);
  await act(async () =>
    root.render(<SequenceEditor roleId="role" serverId="server" execute={execute} />),
  );
  const reads = execute.mock.calls.length;
  await act(async () =>
    container
      .querySelector('form[id$="-form"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(execute).toHaveBeenCalledTimes(reads);
  await act(async () =>
    [...document.body.querySelectorAll("button")]
      .find((button) => button.textContent === "Change emails")!
      .click(),
  );
  expect(execute).toHaveBeenLastCalledWith(
    expect.objectContaining({ operation: "save", campaignId: id, confirmChange: true }),
  );
  await act(async () => root.unmount());
});

it("ignores an earlier role read that resolves after changing role", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resolve!: (value: RecruitingSequenceOutput) => void;
  const old = new Promise<RecruitingSequenceOutput>((done) => {
    resolve = done;
  });
  const execute = vi.fn(({ roleId }: { roleId: string }) =>
    roleId === "old" ? old : Promise.resolve({ ...campaign, roleId: "new", campaign: null }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(<SequenceEditor roleId="old" serverId="server" execute={execute} />),
  );
  await act(async () =>
    root.render(<SequenceEditor roleId="new" serverId="server" execute={execute} />),
  );
  await act(async () => resolve(campaign));
  expect(container.textContent).toContain("Create draft");
  expect(container.querySelector("textarea")!.value).toBe("");
  await act(async () => root.unmount());
});

it("starts a new draft from the role's email saved before a mailbox existed", async () => {
  // Staging 11-14: the email was saved three times and the page still showed nothing.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const savedEmail = [{ subject: "Staff Frontend role", body: "Saved body", delay_days: 0 }];
  await act(async () =>
    root.render(
      <SequenceEditor
        roleId="role"
        serverId="server"
        execute={async () => ({ ...campaign, campaign: null, savedEmail })}
      />,
    ),
  );
  expect(
    [...host.querySelectorAll("input, textarea")].some(
      (field) => (field as HTMLInputElement).value === "Staff Frontend role",
    ),
  ).toBe(true);
  await act(async () => root.unmount());
});

it("uses the browser timezone for a new draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const resolved = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
  const options = new Intl.DateTimeFormat().resolvedOptions();
  resolved.mockReturnValue({ ...options, timeZone: "Asia/Tokyo" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <SequenceEditor
          roleId="role"
          serverId="server"
          execute={async () => ({ ...campaign, campaign: null })}
        />,
      ),
    );
    expect((host.querySelector('input[name="timezone"]') as HTMLInputElement).value).toBe(
      "Asia/Tokyo",
    );
  } finally {
    await act(async () => root.unmount());
    resolved.mockRestore();
  }
});

it("navigates saved email steps, previews without sending, and Done only exits", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const execute = vi.fn(async () => campaign);
  const done = vi.fn();
  await act(async () =>
    root.render(<SequenceEditor roleId="role" serverId="server" execute={execute} onDone={done} />),
  );
  expect(host.querySelector('nav[aria-label="Email steps"]')).not.toBeNull();
  const step = host.querySelector<HTMLButtonElement>('button[aria-label="Go to email 2"]')!;
  await act(async () => step.click());
  expect(step.getAttribute("aria-current")).toBe("step");
  const before = execute.mock.calls.length;
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "Preview email 2")!
      .click(),
  );
  expect(host.querySelector('[aria-label="Email preview"]')?.textContent).toContain(
    "Any thoughts?",
  );
  expect(execute).toHaveBeenCalledTimes(before);
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Done")!.click(),
  );
  expect(done).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledTimes(before);
  await act(async () => root.unmount());
});

it("preserves dirty edits through SPA navigation and isolates role, user, and Space", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let revision = "a".repeat(64);
  const execute = vi.fn(async () => ({
    ...campaign,
    campaign: { ...campaign.campaign!, revision },
  }));
  const navigate: { current?: ReturnType<typeof useNavigate> } = {};
  let spaceId = "draft-space";
  function Nav() {
    navigate.current = useNavigate();
    return null;
  }
  function Editor() {
    const { roleId } = useParams();
    return (
      <SequenceEditor
        roleId={roleId!}
        serverId="server"
        spaceId={spaceId}
        execute={execute}
        onDone={() => navigate.current!("/inbox")}
      />
    );
  }
  const go = (path: string | number) =>
    act(async () => {
      if (typeof path === "number") navigate.current!(path);
      else navigate.current!(path);
    });
  const body = () => host.querySelector<HTMLTextAreaElement>('textarea[name="body-0"]')!;
  const app = () => (
    <MemoryRouter initialEntries={["/draft-role/sequence"]}>
      <Nav />
      <Routes>
        <Route path="/:roleId/sequence" element={<Editor />} />
        <Route path="/inbox" element={<p>Inbox</p>} />
      </Routes>
    </MemoryRouter>
  );
  try {
    await act(async () => root.render(app()));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        body(),
        "Unsaved edit",
      );
      body().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await go("/inbox");
    revision = "b".repeat(64);
    await go(-1);
    expect(body().value).toBe("Unsaved edit");
    expect(host.textContent).toContain("Unsaved changes");
    await go("/other-role/sequence");
    expect(body().value).toBe("Hello");
    await go(-1);
    expect(body().value).toBe("Unsaved edit");
    session.userId = "other-user";
    await go("/inbox");
    await go(-1);
    expect(body().value).toBe("Hello");
    session.userId = "sequence-user";
    spaceId = "other-space";
    await go("/inbox");
    await go(-1);
    expect(body().value).toBe("Hello");
    spaceId = "draft-space";
    await go("/inbox");
    await go(-1);
    expect(body().value).toBe("Unsaved edit");
    execute.mockRejectedValueOnce(new Error("offline"));
    await act(async () =>
      host
        .querySelector('form[id$="-form"]')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await go("/inbox");
    await go(-1);
    expect(body().value).toBe("Unsaved edit");
    await act(async () =>
      host
        .querySelector('form[id$="-form"]')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "save",
        expectedRevision: "a".repeat(64),
      }),
    );
    await go("/inbox");
    await go(-1);
    expect(body().value).toBe("Hello");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        body(),
        "Discard this",
      );
      body().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...host.querySelectorAll("button")].find((node) => node.textContent === "Done")!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((node) => node.textContent === "Discard changes")!
        .click(),
    );
    await go(-1);
    expect(body().value).toBe("Hello");
  } finally {
    session.userId = "sequence-user";
    await act(async () => root.unmount());
  }
});

it("clears a successfully saved draft even when navigation unmounts the editor while saving", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let finish!: (result: RecruitingSequenceOutput) => void;
  const execute = vi.fn(async () => campaign);
  const editor = () => (
    <SequenceEditor
      roleId="saving-role"
      serverId="server"
      spaceId="saving-space"
      execute={execute}
    />
  );
  try {
    await act(async () => root.render(editor()));
    const body = host.querySelector<HTMLTextAreaElement>('textarea[name="body-0"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        body,
        "Saving edits",
      );
      body.dispatchEvent(new Event("input", { bubbles: true }));
    });
    execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () =>
      host
        .querySelector('form[id$="-form"]')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await act(async () => root.render(<p>Inbox</p>));
    await act(async () => finish(campaign));
    await act(async () => root.render(editor()));
    expect(host.querySelector<HTMLTextAreaElement>('textarea[name="body-0"]')!.value).toBe("Hello");
    expect(host.textContent).not.toContain("Unsaved changes");
  } finally {
    await act(async () => root.unmount());
  }
});
