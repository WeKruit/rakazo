// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act, createContext, Suspense, useContext } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => {
  const OpenChange = createContext<(open: boolean) => void>(() => {});
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AlertDialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) =>
      open ? (
        <OpenChange.Provider value={onOpenChange ?? (() => {})}>{children}</OpenChange.Provider>
      ) : null,
    AlertDialogCancel: ({ children }: { children?: ReactNode }) => {
      const onOpenChange = useContext(OpenChange);
      return (
        <button type="button" onClick={() => onOpenChange(false)}>
          {children}
        </button>
      );
    },
    Skeleton: Pass,
    AlertDialogContent: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    Button: ({ children, onClick }: ComponentProps<"button">) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
  };
});

import { lazyPanel } from "./ErrorBoundary";
import { lazyOverlay } from "./LazyOverlay";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // React reports every caught render error to the console.
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Integrations({ onClose: _onClose }: { onClose: () => void }) {
  return <h2>Integrations</h2>;
}

function button(name: string) {
  const match = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === name,
  );
  if (!match) throw new Error(`missing button ${name}`);
  return match;
}

async function renderInShell(overlay: ReactNode) {
  await act(async () => {
    root.render(
      <>
        <p>Composer draft</p>
        <Suspense fallback={null}>{overlay}</Suspense>
      </>,
    );
  });
}

it("renders the overlay once its chunk loads", async () => {
  const PluginsOverlay = lazyOverlay(async () => Integrations);

  await renderInShell(<PluginsOverlay onClose={vi.fn()} />);

  expect(container.textContent).toContain("Integrations");
  expect(container.textContent).not.toContain("Could not load");
});

it("keeps the shell when an overlay chunk fails to load", async () => {
  const PluginsOverlay = lazyOverlay(() =>
    Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
  );

  await renderInShell(<PluginsOverlay onClose={vi.fn()} />);

  expect(container.textContent).toContain("Composer draft");
  expect(container.textContent).toContain("Could not load");
  expect(button("Refresh")).toBeTruthy();
});

it("closes an overlay that failed to load", async () => {
  const onClose = vi.fn();
  const PluginsOverlay = lazyOverlay(() => Promise.reject(new TypeError("Load failed")));

  await renderInShell(<PluginsOverlay onClose={onClose} />);
  await act(async () => button("Close").click());

  expect(onClose).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("Composer draft");
});

it("contains a render error thrown by a loaded overlay", async () => {
  function Broken(_props: { onClose: () => void }): ReactNode {
    throw new Error("render failed");
  }
  const SettingsOverlay = lazyOverlay(async () => Broken);

  await renderInShell(<SettingsOverlay onClose={vi.fn()} />);

  expect(container.textContent).toContain("Composer draft");
  expect(container.textContent).toContain("Could not load");
});

it("shows a scoped skeleton then mounts a deferred panel without removing the shell", async () => {
  let finish!: (panel: () => ReactNode) => void;
  const Panel = lazyPanel(
    () =>
      new Promise<() => ReactNode>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => {
    root.render(
      <>
        <input defaultValue="draft" />
        <Panel />
      </>,
    );
  });
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(container.querySelector("input")?.value).toBe("draft");
  await act(async () => {
    finish(() => <div>Loaded panel</div>);
  });
  expect(container.textContent).toContain("Loaded panel");
  expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  expect(container.querySelector("input")?.value).toBe("draft");
});

it("keeps the current localized progress visible while a panel chunk is still pending", async () => {
  type Props = { label: string };
  let loaded!: (component: (props: Props) => ReactNode) => void;
  const Progress = lazyPanel<Props>(
    () =>
      new Promise((resolve) => {
        loaded = resolve;
      }),
    ({ label }) => <p role="status">{label}</p>,
  );
  await renderInShell(<Progress label="正在启动…" />);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("正在启动…");
  await renderInShell(<Progress label="正在重试…" />);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("正在重试…");
  await act(async () => loaded(({ label }) => <p data-testid="loaded-progress">{label}</p>));
  expect(container.querySelector('[data-testid="loaded-progress"]')?.textContent).toBe("正在重试…");
});

it("offers a refresh when a deferred panel fails, instead of a dead end", async () => {
  // Browsers keep a failed module import for the page's lifetime, so only a refresh loads it again.
  const Panel = lazyPanel(() => Promise.reject(new TypeError("Load failed")));
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, reload });

  await renderInShell(<Panel />);
  expect(container.textContent).toContain("Composer draft");
  expect(container.textContent).toContain("Could not load");
  await act(async () => button("Refresh").click());

  expect(reload).toHaveBeenCalledOnce();
});
