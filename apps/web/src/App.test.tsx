// @vitest-environment jsdom
import type { AppBootstrap } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type * as BootstrapApi from "./shared/bootstrap";
import type * as RpcApi from "./shared/rpc";

const capability = vi.hoisted(() => {
  window.history.replaceState({}, "", "/app/g/group-a");
  return {
    userId: "user-1" as string | null,
    sessionPending: false,
    resetBootstrap: vi.fn(),
    discardCall: vi.fn(),
    bootstrap: vi.fn(async () => ({
      me: { userId: "user-a", spaceId: "space-a", ticketBoardEnabled: false },
    })),
    shellOwners: [] as Array<{ current: string; owner: string }>,
  };
});
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));
vi.mock("./shared/bootstrap", async (importOriginal) => {
  const actual = await importOriginal<typeof BootstrapApi>();
  return {
    ...actual,
    invalidateInitialBootstrap: () => {
      capability.resetBootstrap();
      actual.invalidateInitialBootstrap();
    },
  };
});
vi.mock("./shared/auth", () => ({
  authClient: {
    useSession: () => ({
      isPending: capability.sessionPending,
      data: capability.userId ? { user: { id: capability.userId } } : null,
      refetch: vi.fn(),
    }),
  },
}));
vi.mock("./shared/call-session", () => ({ discardCall: capability.discardCall }));
vi.mock("./shared/remote-images-preference", () => ({
  getRemoteImagesEnabled: () => false,
  subscribeRemoteImages: () => () => {},
}));
vi.mock("./shared/performance", () => ({ markOnce: () => {}, markAfterPaint: () => {} }));
vi.mock("./shared/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof RpcApi>()),
  rpc: { bootstrap: capability.bootstrap },
}));
vi.mock("./shared/components/SubscriptionGate", () => ({
  SubscriptionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./features/chat/Shell", () => ({
  ShellPage: () => {
    const current = `${capability.userId}:${window.localStorage.getItem("rakazo:space-id") ?? "primary"}`;
    const [owner] = useState(current);
    capability.shellOwners.push({ current, owner });
    return <div data-owner={owner}>Shell</div>;
  },
}));

it("uses the existing cold preload once when the first session resolves", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  capability.userId = null;
  capability.sessionPending = true;
  capability.resetBootstrap.mockClear();
  window.localStorage.setItem("rakazo:space-id", "space-a");
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => (
    <MemoryRouter initialEntries={["/app/g/group-a"]}>
      <App />
    </MemoryRouter>
  );
  try {
    await act(async () => root.render(render()));
    capability.userId = "user-a";
    capability.sessionPending = false;
    await act(async () => root.render(render()));
    const bootstrap = await vi.importActual<typeof BootstrapApi>("./shared/bootstrap");
    expect((await bootstrap.takeInitialBootstrap(undefined, "group-a")).me.userId).toBe("user-a");
    expect(capability.bootstrap).toHaveBeenCalledOnce();
    expect(capability.resetBootstrap).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    window.localStorage.clear();
    capability.userId = "user-1";
    capability.sessionPending = false;
    vi.unstubAllGlobals();
  }
});

it("recreates authenticated state during render when the account or selected space changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  capability.userId = "user-a";
  capability.shellOwners = [];
  capability.resetBootstrap.mockClear();
  capability.discardCall.mockClear();
  window.localStorage.setItem("rakazo:space-id", "space-a");
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => (
    <MemoryRouter initialEntries={["/app/g/group-a"]}>
      <App />
    </MemoryRouter>
  );
  let resolveStale!: (bootstrap: AppBootstrap) => void;
  const staleResponse = new Promise<AppBootstrap>((resolve) => {
    resolveStale = resolve;
  });
  const oldBootstrap = { me: { ticketBoardEnabled: true } } as AppBootstrap;
  capability.bootstrap.mockImplementation(() => staleResponse);
  const actualBootstrap = await vi.importActual<typeof BootstrapApi>("./shared/bootstrap");
  let staleRequest: Promise<AppBootstrap> | undefined;
  try {
    await act(async () => root.render(render()));
    expect(
      container.firstElementChild?.querySelector("[data-owner]")?.getAttribute("data-owner"),
    ).toBe("user-a:space-a");
    expect(capability.discardCall).not.toHaveBeenCalled();
    staleRequest = actualBootstrap.takeInitialBootstrap(undefined, "group-a");
    capability.userId = "user-b";
    await act(async () => root.render(render()));
    expect(container.querySelector("[data-owner]")?.getAttribute("data-owner")).toBe(
      "user-b:space-a",
    );
    expect(capability.discardCall).toHaveBeenCalledTimes(1);
    resolveStale(oldBootstrap);
    await staleRequest;
    await act(async () => {
      window.localStorage.setItem("rakazo:space-id", "space-b");
      window.dispatchEvent(new StorageEvent("storage", { key: "rakazo:space-id" }));
    });
    expect(container.querySelector("[data-owner]")?.getAttribute("data-owner")).toBe(
      "user-b:space-b",
    );
    await act(async () => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(container.querySelector("[data-owner]")?.getAttribute("data-owner")).toBe(
      "user-b:primary",
    );
    expect(capability.shellOwners.every(({ current, owner }) => current === owner)).toBe(true);
    expect(capability.resetBootstrap).toHaveBeenCalledTimes(3);
    expect(capability.discardCall).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    resolveStale(oldBootstrap);
    await staleRequest;
    window.localStorage.clear();
    capability.userId = "user-1";
    vi.unstubAllGlobals();
  }
});
vi.mock("./features/chat/IntegrationSetup", () => ({ IntegrationSetupPage: () => null }));
vi.mock("./features/settings/LocalSettings", () => ({ LocalSettingsPage: () => null }));
vi.mock("./features/auth/McpOAuthCallback", () => ({ McpOAuthCallbackPage: () => null }));

import { App, preloadFirstPage, usesSession } from "./App";

it("preloads a cold chat or sign-in page, and knows which pages read the session", () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  for (const path of ["/app", "/app/bot-a", "/app/g/group-a"])
    expect(preloadFirstPage(path)).toBe(true);
  for (const path of ["/", "/app/artifacts", "/app/board", "/onboarding", "/sign-in/extra"])
    expect(preloadFirstPage(path)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(preloadFirstPage("/sign-in")).toBe(true);
  expect(fetch).toHaveBeenCalledWith("/api/auth/capabilities", expect.anything());
  fetch.mockRestore();
  expect(usesSession("/app")).toBe(true);
  expect(usesSession("/sign-in")).toBe(true);
  expect(usesSession("/sso/callback")).toBe(false);
  expect(usesSession("/desktop-settings")).toBe(false);
});
