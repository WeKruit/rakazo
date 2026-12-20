// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const artifacts = vi.hoisted(() => ({ create: vi.fn(), getById: vi.fn() }));
vi.mock("../../shared/pending-attachments", () => ({
  readFileAsBase64: vi.fn(async () => "dGVzdA=="),
}));
const notes = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));
vi.mock("../../shared/read-retry", () => ({
  retryTransientRead: <T,>(read: () => Promise<T>) => read(),
}));
vi.mock("../../shared/rpc", () => ({
  rpc: {
    artifacts,
    recruiting: {
      notes,
      candidateContact: vi.fn(async () => ({ addresses: [], stopped: false })),
      reminders: { list: vi.fn(async () => ({ items: [], overdueCount: 0 })) },
    },
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import type { RecruitingCandidateNote } from "@rakazo/contracts";
import { RecruitingChatContextProvider } from "../chat/recruiting-chat-context";
import { RecruitingDetailPanel } from "./DetailPanel";
import type { RecruitingDetailController, RecruitingDetailTarget } from "./detail";
import { NotesTab, noteCandidateKeys } from "./NotesTab";
import { clearStoredDrafts } from "../../shared/composer-draft";

const ADA = "00000000-0000-4000-8000-00000000000a";
const day = 24 * 3600 * 1000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
const role = { roleId: "role-1", spaceId: "space-1", conversation: { groupId: "group-1" } };
const person = { candidateId: ADA, name: "Ada" };

function note(id: string, extra: Partial<RecruitingCandidateNote> = {}): RecruitingCandidateNote {
  return {
    id,
    roleId: "role-1",
    candidateKey: `crm:${ADA}`,
    body: id,
    attachments: [],
    createdBy: "user",
    authorName: "Riley",
    createdAt: ago(1),
    updatedAt: ago(1),
    ...extra,
  };
}
function notesMock(items: RecruitingCandidateNote[]) {
  notes.list.mockImplementation(async () => ({ items }));
  notes.create.mockImplementation(async () => note("new"));
  notes.update.mockImplementation(async () => note("x"));
  notes.delete.mockImplementation(async () => ({ ok: true }));
  return notes;
}

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  await settle();
  await settle();
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return container;
}
const button = (view: HTMLElement, name: string) =>
  [...view.querySelectorAll("button")].find((item) => item.textContent === name);
async function type(input: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const keys = ["sourced:k1", `crm:${ADA}`];
const tab = () => <NotesTab roleId="role-1" candidateKeys={keys} createKey="sourced:k1" />;

it("lists notes newest first with author and relative time", async () => {
  const api = notesMock([
    note("Older", { createdAt: ago(3), roleId: null }),
    note("Other role only", { roleId: "other-role" }),
    note("From the agent", { createdBy: "agent", authorName: "Sourcer", createdAt: ago(0.5) }),
    note("Newer", { createdAt: ago(1) }),
  ]);
  const view = await mount(tab());
  expect(api.list).toHaveBeenCalledWith({ candidateKeys: keys });
  const items = [...view.querySelectorAll("li")].map((item) => item.textContent);
  expect(items).toHaveLength(3);
  expect(items.join(" ")).not.toContain("Other role only");
  expect(items[0]).toContain("Assistant");
  expect(items[0]).not.toContain("Sourcer");
  expect(items[1]).toMatch(/Riley.*yesterday.*Newer/);
  expect(items[2]).toContain("3 days ago");
});

it("focuses the requested role note after it loads, even alongside newer notes", async () => {
  const original = window.location.href;
  window.history.replaceState(null, "", "?note=saved");
  try {
    notesMock([note("newer"), note("saved", { body: "Private interview preparation" })]);
    await mount(tab());
    expect(document.activeElement?.id).toBe("candidate-note-saved");
    expect(document.activeElement?.textContent).toContain("Private interview preparation");
  } finally { window.history.replaceState(null, "", original); }
});
it("adds a note once it has text and clears the box", async () => {
  const api = notesMock([]);
  const view = await mount(tab());
  expect(view.textContent).toContain("No notes yet.");
  expect(button(view, "Add note")?.disabled).toBe(true);
  const box = view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
  expect(box.placeholder).toBe("Type your note here");
  await type(box, "   ");
  expect(button(view, "Add note")?.disabled).toBe(true);
  await type(box, " Prefers remote ");
  await act(async () => button(view, "Add note")!.click());
  await settle();
  expect(api.create).toHaveBeenCalledWith({
    candidateKey: "sourced:k1",
    roleId: "role-1",
    body: "Prefers remote",
  });
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!.value).toBe("");
});

it("keeps an unsent note after leaving the tab, and only for that person", async () => {
  // Regression (PM 12-15 E01): typing a note, switching to Activity and back emptied the box.
  clearStoredDrafts();
  const api = notesMock([]);
  let view = await mount(tab());
  await type(view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!, "Ask who owned launch");
  await cleanup?.();
  view = await mount(tab());
  expect(view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!.value).toBe(
    "Ask who owned launch",
  );
  expect(api.create).not.toHaveBeenCalled();
  await cleanup?.();
  view = await mount(<NotesTab roleId="role-1" candidateKeys={["sourced:k2"]} createKey="sourced:k2" />);
  expect(view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!.value).toBe("");
  clearStoredDrafts();
});

it("edits and deletes a note", async () => {
  const api = notesMock([note("n1", { body: "Call Tuesday" })]);
  const view = await mount(tab());
  await act(async () => button(view, "Edit")!.click());
  const boxes = view.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Note"]');
  expect(boxes[1]!.value).toBe("Call Tuesday");
  await type(boxes[1]!, "Call Wednesday");
  await act(async () => button(view, "Save")!.click());
  await settle();
  expect(api.update).toHaveBeenCalledWith({ id: "n1", body: "Call Wednesday" });
  await act(async () => button(view, "Delete")!.click());
  await settle();
  expect(api.delete).toHaveBeenCalledWith({ id: "n1" });
});

it("shows loading, a retry when notes fail to load and an alert when a change fails", async () => {
  const api = notesMock([note("n1")]);
  let release: () => void = () => undefined;
  api.list.mockImplementationOnce(
    () => new Promise((_, reject) => (release = () => reject(new Error("down")))),
  );
  const view = await mount(tab());
  expect(view.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => release());
  await settle();
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("Could not load notes.");
  await act(async () => button(view, "Retry")!.click());
  await settle();
  expect(view.querySelector('[role="alert"]')).toBeNull();
  api.delete.mockRejectedValueOnce(new Error("down"));
  await act(async () => button(view, "Delete")!.click());
  await settle();
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("Could not save the note.");
});

it("keys notes by every key the person has and mounts in the detail panel", async () => {
  expect(noteCandidateKeys("k1", ADA)).toEqual(["sourced:k1", `crm:${ADA}`]);
  expect(noteCandidateKeys(undefined, ADA)).toEqual([`crm:${ADA}`]);
  expect(noteCandidateKeys("k1", false)).toEqual(["sourced:k1"]);
  expect(noteCandidateKeys("has space", false)).toEqual([]);
  const api = notesMock([]);
  const current: RecruitingDetailTarget = { view: "notes", person, role };
  const controller: RecruitingDetailController = {
    stack: [current],
    current,
    open: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    close: vi.fn(),
    pending: null,
    restore: vi.fn(),
  };
  const view = await mount(
    <RecruitingChatContextProvider
      value={{ setSelectedContact: () => undefined, setSelectedEmail: () => undefined }}
    >
      <RecruitingDetailPanel controller={controller} />
    </RecruitingChatContextProvider>,
  );
  expect(button(view, "Notes")?.getAttribute("aria-pressed")).toBe("true");
  expect(api.list).toHaveBeenCalledWith({ candidateKeys: [`crm:${ADA}`] });
  expect(view.querySelector('section[aria-label="Notes"]')).not.toBeNull();
});

it("locks the submitted draft while saving so later typing cannot be discarded", async () => {
  const api = notesMock([]);
  let resolveSave!: (value: RecruitingCandidateNote) => void;
  api.create.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
  );
  const view = await mount(tab());
  const box = view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
  await type(box, "Submitted note");
  await act(async () => button(view, "Add note")!.click());
  expect(box.disabled).toBe(true);
  expect(button(view, "Add note")!.disabled).toBe(true);
  await act(async () => resolveSave(note("saved")));
  await settle();
  expect(box.disabled).toBe(false);
  expect(box.value).toBe("");
  expect(api.create).toHaveBeenCalledTimes(1);
});

it("uploads a native attachment only with a nonempty note and keeps the draft on upload failure", async () => {
  notesMock([]);
  artifacts.create
    .mockRejectedValueOnce(new Error("Upload failed"))
    .mockResolvedValue({ id: "native-artifact" });
  const view = await mount(
    <NotesTab
      roleId="role-1"
      candidateKeys={keys}
      createKey="sourced:k1"
      conversation={{ groupId: "group-1" }}
    />,
  );
  const input = view.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(["test"], "evidence.txt", { type: "text/plain" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(button(view, "Add note")?.disabled).toBe(true);
  expect(artifacts.create).not.toHaveBeenCalled();
  await type(view.querySelector("textarea")!, "Saved evidence");
  await act(async () => button(view, "Add note")!.click());
  expect(view.textContent).toContain("evidence.txt");
  expect(view.querySelector("textarea")!.value).toBe("Saved evidence");
  expect(notes.create).not.toHaveBeenCalled();
  await act(async () => button(view, "Add note")!.click());
  expect(artifacts.create.mock.calls[0]?.[0]).toMatchObject({
    groupId: "group-1",
    name: "evidence.txt",
    mimeType: "text/plain",
    contentBase64: "dGVzdA==",
  });
  expect(artifacts.create.mock.calls[1]?.[0].clientNonce).toBe(
    artifacts.create.mock.calls[0]?.[0].clientNonce,
  );
  expect(notes.create).toHaveBeenCalledWith({
    roleId: "role-1",
    candidateKey: "sourced:k1",
    body: "Saved evidence",
    artifactIds: ["native-artifact"],
  });
});
