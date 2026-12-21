// @vitest-environment jsdom

import type { AgentSkillCatalogEntry, MemoryDocument } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
const roleList = vi.hoisted(() => vi.fn());
const memory = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<MemoryDocument[]> => []),
  history: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../../shared/rpc", () => ({
  rpc: { agentSkills: api, memory, recruiting: { accountView: roleList } },
}));
vi.mock("../../shared/artifact-open", () => ({ downloadArtifactBytes: vi.fn() }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray) => parts.join("");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
      <button {...props} />
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    Skeleton: Container,
    Tabs: Container,
    TabsList: Container,
    TabsTrigger: Container,
    TabsContent: Container,
    Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  };
});

import { AgentSkills, KnowledgeSection, SpaceMemorySection } from "./KnowledgeSection";

const memoryDocument: MemoryDocument = {
  id: "memory-1",
  path: "MEMORY.md",
  content: "Old fact",
  revision: 2,
  scope: "user",
  botId: null,
  updatedAt: "2026-10-15T00:00:00Z",
};

it("shows saved account content, reads previous versions on demand and only clears on save", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  memory.list.mockResolvedValueOnce([
    memoryDocument,
    { ...memoryDocument, id: "memory-2", path: "Notes.md", content: "Other fact", revision: 1 },
  ]);
  memory.history.mockResolvedValueOnce([
    {
      id: "current",
      documentId: memoryDocument.id,
      revision: 2,
      content: memoryDocument.content,
      sourceRunId: null,
      sourceThreadId: null,
      createdAt: memoryDocument.updatedAt,
    },
    {
      id: "previous",
      documentId: memoryDocument.id,
      revision: 1,
      content: "Earlier fact",
      sourceRunId: null,
      sourceThreadId: null,
      createdAt: "2026-10-14T00:00:00Z",
    },
  ]);
  memory.update.mockReset().mockResolvedValueOnce({ ...memoryDocument, content: "", revision: 3 });
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (text: string) =>
    act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!.click(),
    );
  try {
    await act(async () => root.render(<SpaceMemorySection />));
    expect(container.textContent).toContain("Old fact");
    expect(memory.history).not.toHaveBeenCalled();
    await click("History");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Earlier fact");
    });
    expect(container.querySelectorAll("details")).toHaveLength(1);
    expect(container.querySelector("textarea")).toBeNull();
    await click("Edit");
    await click("Clear");
    await click("Notes.md");
    expect(container.querySelector("textarea")?.value).toBe("");
    await click("Cancel");
    expect(container.textContent).toContain("Old fact");
    expect(memory.update).not.toHaveBeenCalled();
    await click("Edit");
    await click("Clear");
    await click("Save");
    expect(memory.update).toHaveBeenCalledWith({
      documentId: "memory-1",
      expectedRevision: 2,
      content: "",
    });
    expect(container.textContent).not.toContain("Old fact");
    expect(container.querySelector("textarea")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("saves the editor's loaded revision and preserves its draft on conflict", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const newer = { ...memoryDocument, content: "Concurrent fact", revision: 3 };
  memory.list
    .mockResolvedValueOnce([memoryDocument])
    .mockResolvedValueOnce([newer])
    .mockResolvedValueOnce([newer]);
  memory.update.mockReset().mockRejectedValueOnce({ code: "CONFLICT", data: { currentRevision: 3 } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SpaceMemorySection />));
    await act(async () => container.querySelector("button")!.click());
    const editor = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        editor,
        "Prepared fact",
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Export refreshes the list while the draft is still based on revision 2.
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Download as markdown")!
        .click(),
    );
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Save")!
        .click(),
    );
    expect(memory.update).toHaveBeenCalledWith({
      documentId: "memory-1",
      content: "Prepared fact",
      expectedRevision: 2,
    });
    expect(container.querySelector("textarea")?.value).toBe("Prepared fact");
    expect(container.textContent).toContain(
      "Memory changed. Close and reopen it before saving again.",
    );
    expect(memory.update).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("disables skill rows while a completed save is refreshing the catalog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const skill = {
    id: "skill-fixture",
    name: "greeting",
    description: "Greet politely",
    content: "Hello",
    enabled: true,
    roleScope: { kind: "all" },
    revision: 1,
    source: "user",
    readOnly: false,
  };
  let finishRefresh!: (value: (typeof skill)[]) => void;
  const refresh = new Promise<(typeof skill)[]>((resolve) => {
    finishRefresh = resolve;
  });
  api.list.mockResolvedValueOnce([skill]).mockReturnValueOnce(refresh);
  api.create.mockResolvedValue(skill);
  api.get.mockResolvedValue(skill);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    await act(async () => button("New skill").click());
    await act(async () => button("Save").click());
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(button("greeting").disabled).toBe(true);
    await act(async () => button("greeting").click());
    expect(api.get).not.toHaveBeenCalled();
    await act(async () => finishRefresh([skill]));
    expect(button("greeting").disabled).toBe(false);
    await act(async () => button("greeting").click());
    expect(container.querySelector("textarea")?.value).toBe("Hello");
  } finally {
    await act(async () => {
      finishRefresh([skill]);
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("labels the skills tab as shared and badges built-in and plugin skills", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const catalog: AgentSkillCatalogEntry[] = [
    {
      id: "builtin:interrogate",
      name: "Interrogate",
      description: "Review a change",
      source: "builtin",
      readOnly: true,
      enabled: true,
      roleScope: { kind: "all" },
      revision: 1,
    },
    {
      id: "plugin:mail",
      name: "Triage mail",
      description: "Sort the inbox",
      source: "plugin",
      readOnly: true,
      enabled: true,
      roleScope: { kind: "all" },
      revision: 1,
    },
    {
      id: "user-1",
      name: "greeting",
      description: "Greet politely",
      source: "user",
      readOnly: false,
      enabled: true,
      roleScope: { kind: "all" },
      revision: 1,
    },
  ];
  api.list.mockReset();
  api.get.mockReset();
  api.list.mockResolvedValueOnce(catalog);
  api.get.mockImplementation(async ({ skillId }: { skillId: string }) => {
    const entry = catalog.find((skill) => skill.id === skillId);
    if (!entry) throw new Error(`Missing skill: ${skillId}`);
    return { ...entry, content: "Steps", createdAt: "", updatedAt: "" };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    expect(container.textContent).toContain("Shared skills");
    expect(button("Interrogate").textContent).toContain("Built-in");
    expect(button("Triage mail").textContent).toContain("Plugin");
    expect(button("greeting").textContent).not.toContain("Built-in");
    expect(button("greeting").textContent).toContain("Personal");
    const search = container.querySelector('input[type="search"]')!;
    for (const value of ["POLITELY", ""]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(button("greeting")).toBeTruthy();
      expect(container.textContent?.includes("Interrogate")).toBe(!value);
    }
    await act(async () => button("Interrogate").click());
    expect(container.querySelector("textarea")?.readOnly).toBe(true);
    expect(container.textContent).toContain("Built-in");
    expect(button("Close")).toBeTruthy();
    expect(container.textContent).not.toContain("Delete");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("creates with selected roles from the full account catalog, disables, updates, and withdraws the saved skill", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const skill = {
    id: "mine",
    name: "Outline",
    content: "My instructions",
    description: "Prepare a role outline",
    source: "user",
    readOnly: false,
    enabled: true,
    roleScope: { kind: "selected", roleIds: ["role-two"] },
    revision: 4,
  };
  api.list.mockReset().mockResolvedValue([skill]);
  api.get.mockReset().mockResolvedValue(skill);
  roleList.mockReset().mockResolvedValue({
    roles: [
      { id: "role-one", title: "Design" },
      { id: "role-two", title: "Engineering" },
    ],
    nextCursor: "next-status-page",
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find((e) => e.textContent?.includes(name))!;
  const control = (name: string) =>
    [...container.querySelectorAll("label")]
      .find((e) => e.textContent?.trim() === name)
      ?.querySelector("input");
  try {
    await act(async () => root.render(<KnowledgeSection botId="b" onSkillsChange={() => {}} />));
    await act(async () => button("New skill").click());
    expect(control("All current and future roles")?.checked).toBe(true);
    await act(async () => control("Selected roles")!.click());
    // The role catalog arrives through the shared keyed read, a tick after the render.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(button("Save").disabled).toBe(true);
    await act(async () => control("Engineering")!.click());
    await act(async () => button("Save").click());
    expect(api.create).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        roleScope: { kind: "selected", roleIds: ["role-two"] },
      }),
    );
    await act(async () => button("Outline").click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(control("Engineering")?.checked).toBe(true);
    await act(async () => control("Enabled")!.click());
    await act(async () => button("Save").click());
    expect(api.update).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: "mine",
        enabled: false,
        expectedRevision: 4,
        roleScope: { kind: "selected", roleIds: ["role-two"] },
      }),
    );
    await act(async () => button("Outline").click());
    await act(async () => button("Delete").click());
    expect(api.remove).not.toHaveBeenCalled();
    await act(async () => button("Confirm delete").click());
    expect(api.remove).toHaveBeenCalledWith({ skillId: "mine", expectedRevision: 4 });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("restoring a past version preserves the current assignment and enabled state", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const current = {
    id: "versioned",
    name: "Outline",
    content: "Current",
    enabled: false,
    roleScope: { kind: "all" },
    revision: 3,
    source: "user",
    readOnly: false,
  };
  api.list.mockReset().mockResolvedValue([current]);
  api.get.mockReset().mockImplementation(async ({ revision }) =>
    revision
      ? {
          ...current,
          revision,
          content: "Original",
          enabled: true,
          roleScope: { kind: "selected", roleIds: ["past-role"] },
        }
      : current,
  );
  api.update.mockReset().mockResolvedValue(current);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find((e) => e.textContent?.includes(name))!;
  try {
    await act(async () => root.render(<KnowledgeSection botId="b" onSkillsChange={() => {}} />));
    await act(async () => button("Outline").click());
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector("textarea")?.value).toBe("Original");
    expect(container.querySelector("textarea")?.readOnly).toBe(true);
    await act(async () => button("Restore version").click());
    expect(api.update).toHaveBeenCalledWith({
      skillId: "versioned",
      restoreRevision: 1,
      expectedRevision: 3,
      enabled: false,
      roleScope: { kind: "all" },
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows personal skills after a full first page of built-in skills without reading their bodies", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shared = Array.from({ length: 200 }, (_, n) => ({
    id: `builtin-${n}`,
    source: "builtin",
    name: `Shared skill ${n}`,
    description: "Shared",
  }));
  const personal = { id: "personal", source: "user", name: "My own skill", description: "Mine" };
  api.list.mockReset().mockResolvedValueOnce(shared).mockResolvedValueOnce([personal]);
  api.get.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<AgentSkills personalOnly />));
    expect(container.textContent).toContain("My own skill");
    expect(container.textContent).not.toContain("Shared skill");
    expect(api.list.mock.calls.map(([input]) => input)).toEqual([{ offset: 0 }, { offset: 200 }]);
    expect(api.get).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
