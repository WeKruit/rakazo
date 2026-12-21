// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  listSpace: vi.fn(),
  folders: vi.fn(async (): Promise<unknown[]> => []),
}));
const bootstrap = vi.hoisted(() => ({ take: vi.fn() }));
vi.mock("../../shared/rpc", () => ({ rpc: { artifacts: api } }));
vi.mock("../../shared/bootstrap", () => ({
  takeInitialBootstrap: bootstrap.take.mockResolvedValue({ bots: [] }),
}));
vi.mock("../../shared/artifact-open", () => ({
  decodeArtifactBase64: vi.fn(),
  downloadArtifactBytes: vi.fn(),
}));
vi.mock("../../shared/relative-time", () => ({ formatRelativeTime: () => "just now" }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray) => parts.join("");
  return {
    useLingui: () => ({ t }),
    Trans: ({ children }: { children: ReactNode }) => children,
    Plural: ({ value, other }: { value: number; other: string }) =>
      other.replace("#", String(value)),
  };
});
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AlertDialog: Container,
    AlertDialogAction: Container,
    AlertDialogCancel: Container,
    AlertDialogContent: Container,
    AlertDialogDescription: Container,
    AlertDialogFooter: Container,
    AlertDialogHeader: Container,
    AlertDialogTitle: Container,
    BotAvatar: () => <span />,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
    NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
    parseBotAvatar: () => ({ color: undefined }),
    resolvePersonaColorDef: () => ({ hex: "#000000" }),
  };
});

import { setToolActivityPreference } from "../../shared/tool-activity-preference";
import { ArtifactsPage } from "./Artifacts";

function artifact(name: string, id: string, createdAt = new Date().toISOString()) {
  return {
    id,
    botId: null,
    groupId: null,
    runId: null,
    name,
    description: null,
    mimeType: "text/markdown",
    size: 128,
    version: 1,
    createdAt,
    versionCount: 1,
  };
}

function typeSearch(container: HTMLElement, value: string) {
  const input = container.querySelector("input[type='search']");
  if (!(input instanceof HTMLInputElement)) throw new Error("missing search input");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function renderArtifacts(path = "/app/artifacts?folder=none") {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <ArtifactsPage />
      </MemoryRouter>,
    ),
  );
  return {
    container,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it("opens Files on one folder per role, files outside any role next, archived roles apart", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.listSpace.mockClear();
  api.folders.mockResolvedValueOnce([
    { groupId: null, name: null, archived: false, fileCount: 1, lastAt: new Date().toISOString() },
    {
      groupId: "role-old",
      name: "Closed Role",
      archived: true,
      fileCount: 2,
      lastAt: new Date().toISOString(),
    },
    {
      groupId: "role-1",
      name: "Backend Engineer",
      archived: false,
      fileCount: 3,
      lastAt: new Date().toISOString(),
    },
  ]);
  const page = await renderArtifacts("/app/artifacts");
  try {
    // A recruiter sees Files with a plain way back; agent names stay in the developer view.
    expect(page.container.querySelector("h1")?.textContent).toBe("Files");
    expect(page.container.querySelector("a[href='/app']")?.textContent).toContain("Back");
    expect(page.container.querySelector("[data-testid='app-rail']")).toBeNull();
    const folders = [...page.container.querySelectorAll("a[href^='/app/artifacts?folder=']")];
    expect(folders.map((link) => link.getAttribute("href"))).toEqual([
      "/app/artifacts?folder=role-1",
      "/app/artifacts?folder=none",
      "/app/artifacts?folder=role-old",
    ]);
    expect(page.container.querySelector("h2")?.textContent).toBe("Archived roles");
    expect(folders[0]?.textContent).toContain("Backend Engineer");
    expect(folders[1]?.textContent).toContain("Other files");
    expect(api.listSpace).not.toHaveBeenCalled();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("lists one role's files inside its folder, keeping the folder in file links", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.folders.mockResolvedValueOnce([
    {
      groupId: "role-1",
      name: "Backend Engineer",
      archived: false,
      fileCount: 1,
      lastAt: new Date().toISOString(),
    },
  ]);
  api.listSpace.mockClear().mockResolvedValue({
    items: [artifact("Q3 Content Calendar", "artifact-1")],
    nextCursor: null,
  });
  const page = await renderArtifacts("/app/artifacts?folder=role-1");
  try {
    expect(api.listSpace).toHaveBeenLastCalledWith(expect.objectContaining({ groupId: "role-1" }));
    expect(page.container.querySelector("h1")?.textContent).toBe("Backend Engineer");
    expect(page.container.querySelector("a[href='/app/artifacts']")?.textContent).toContain("Back");
    expect(page.container.textContent).toContain("Q3 Content Calendar");
    expect(
      page.container.querySelector("a[href='/app/artifacts/artifact-1?folder=role-1']"),
    ).not.toBeNull();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps loading later pages when search hides the current snapshot", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.listSpace.mockImplementation(async (input: { cursor?: string }) => {
    if (!input.cursor) {
      return { items: [artifact("Alpha notes", "artifact-1")], nextCursor: "artifact-1" };
    }
    return { items: [artifact("Beta report", "artifact-2")], nextCursor: null };
  });
  const page = await renderArtifacts();
  try {
    expect(page.container.textContent).toContain("Alpha notes");
    const filters = [...page.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Filters"),
    );
    expect(filters).toBeTruthy();
    await act(async () => {
      filters?.click();
    });
    await act(async () => {
      typeSearch(page.container, "Beta");
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(page.container.textContent).toContain("Beta report");
      });
    });
    expect(page.container.textContent).not.toContain("Alpha notes");
    expect(api.listSpace).toHaveBeenCalledWith(expect.objectContaining({ cursor: "artifact-1" }));
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("still offers Load more when filters match nothing on the loaded page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let releaseSecondPage: (() => void) | undefined;
  const secondPage = new Promise<{
    items: ReturnType<typeof artifact>[];
    nextCursor: string | null;
  }>((resolve) => {
    releaseSecondPage = () =>
      resolve({ items: [artifact("Beta report", "artifact-2")], nextCursor: null });
  });
  api.listSpace.mockImplementation(async (input: { cursor?: string }) => {
    if (!input.cursor) {
      return { items: [artifact("Alpha notes", "artifact-1")], nextCursor: "artifact-1" };
    }
    return secondPage;
  });
  const page = await renderArtifacts();
  try {
    const filters = [...page.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Filters"),
    );
    await act(async () => {
      filters?.click();
    });
    await act(async () => {
      typeSearch(page.container, "Beta");
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(page.container.textContent).toMatch(/Load more|Loading…/);
      });
    });
    expect(page.container.textContent).not.toContain("Beta report");
    await act(async () => {
      releaseSecondPage?.();
      await secondPage;
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(page.container.textContent).toContain("Beta report");
      });
    });
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("requests diagnostic files only after the deployment owner opts in", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  bootstrap.take.mockResolvedValue({ bots: [], me: { isDeploymentOwner: true } });
  api.listSpace.mockClear().mockResolvedValue({ items: [], nextCursor: null });
  setToolActivityPreference("off");
  const page = await renderArtifacts();
  try {
    expect(api.listSpace).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeDiagnostics: false }),
    );
    await act(async () => {
      setToolActivityPreference("on");
    });
    expect(api.listSpace).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeDiagnostics: true }),
    );
    await act(async () => {
      setToolActivityPreference("off");
    });
    expect(api.listSpace).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeDiagnostics: false }),
    );
  } finally {
    await page.cleanup();
    setToolActivityPreference("off");
    bootstrap.take.mockResolvedValue({ bots: [] });
    vi.unstubAllGlobals();
  }
});

it("keeps diagnostic file requests off for other users with a saved opt-in", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  bootstrap.take.mockResolvedValue({ bots: [], me: { isDeploymentOwner: false } });
  api.listSpace.mockClear().mockResolvedValue({ items: [], nextCursor: null });
  setToolActivityPreference("on");
  const page = await renderArtifacts();
  try {
    expect(api.listSpace).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeDiagnostics: false }),
    );
  } finally {
    await page.cleanup();
    setToolActivityPreference("off");
    bootstrap.take.mockResolvedValue({ bots: [] });
    vi.unstubAllGlobals();
  }
});
