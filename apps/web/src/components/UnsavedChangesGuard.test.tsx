// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="alertdialog">{children}</div> : null,
  AlertDialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  AlertDialogCancel: ({ children }: { children?: ReactNode }) => (
    <button type="button" data-cancel>
      {children}
    </button>
  ),
  AlertDialogAction: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

import { useUnsavedChangesWarning } from "../lib/unsaved-changes";
import { UnsavedChangesGuard } from "./UnsavedChangesGuard";

let container: HTMLDivElement;
let root: Root;
let navigate: ReturnType<typeof useNavigate>;

function Editor({ dirty }: { dirty: boolean }) {
  useUnsavedChangesWarning(dirty);
  navigate = useNavigate();
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function open(dirty: boolean) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <>
            <UnsavedChangesGuard />
            <Editor dirty={dirty} />
          </>
        ),
      },
    ],
    { initialEntries: ["/app?view=notes"] },
  );
  await act(async () => root.render(<RouterProvider router={router} />));
  return router;
}

it("asks before an in-app move to another view would drop unsaved text, and stays on Back", async () => {
  const router = await open(true);
  await act(async () => navigate("/app?view=inbox"));
  expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
    "Your unsaved changes will be lost.",
  );
  expect(router.state.location.search).toBe("?view=notes");
  await act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Exit")
      ?.click(),
  );
  expect(router.state.location.search).toBe("?view=inbox");
});

it("lets filters within the same view and moves without unsaved text through", async () => {
  const dirtyRouter = await open(true);
  await act(async () => navigate("/app?view=notes&q=alex"));
  expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  expect(dirtyRouter.state.location.search).toBe("?view=notes&q=alex");

  const cleanRouter = await open(false);
  await act(async () => navigate("/app?view=inbox"));
  expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  expect(cleanRouter.state.location.search).toBe("?view=inbox");
});

it("asks the browser to confirm a reload only while text is unsaved", async () => {
  await open(true);
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);

  await open(false);
  const clean = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(clean);
  expect(clean.defaultPrevented).toBe(false);
});
