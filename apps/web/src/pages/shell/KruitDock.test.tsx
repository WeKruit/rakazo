// @vitest-environment jsdom
import type { Group } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  Plural: ({ value, other }: { value: number; other: string }) => other.replace("#", String(value)),
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", async (original) => ({
  ...(await original<typeof import("@rakazo/ui-web")>()),
  toast: toastMock,
  Toaster: () => null,
}));

import { KruitDock } from "./KruitDock";

const group = (id: string, extra: Partial<Group> = {}) =>
  ({ id, name: id, updatedAt: "2026-11-01T00:00:00.000Z", ...extra }) as Group;
const KRUIT = "recruiting-global-a";
let host: HTMLDivElement | undefined;
afterEach(() => host?.remove());

async function render(groups: Group[], props: { groupId?: string; chatting?: boolean } = {}) {
  host = document.createElement("div");
  document.body.append(host);
  const onOpen = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () =>
    createRoot(host!).render(<KruitDock groups={groups} onOpen={onOpen} {...props} />),
  );
  return { host: host!, onOpen };
}
const find = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") ?? b.textContent)?.startsWith(text),
  )!;

it("opens Kruit from the button when nothing waits", async () => {
  const { host, onOpen } = await render([group(KRUIT), group("Quiet")]);
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => find(host, "Kruit").click());
  expect(onOpen).toHaveBeenCalledWith(KRUIT);
});

it("shows a small reminder and lists what waits only when asked", async () => {
  const { host, onOpen } = await render([
    group(KRUIT),
    group("Designer", { attention: "approval" }),
    group("Open role", { attention: "question" }),
    group("Quiet"),
  ]);
  const reminder = host.querySelector('[role="status"]')!;
  expect(reminder.textContent).toContain("2 items need your attention");
  expect(host.textContent).not.toContain("Designer");
  await act(async () => find(host, "2 items").click());
  expect(host.textContent).toContain("Needs approval");
  expect(host.textContent).toContain("Needs your response");
  expect(host.textContent).not.toContain("Quiet");
  await act(async () => find(host, "Designer").click());
  expect(onOpen).toHaveBeenCalledWith("Designer");
  expect(host.textContent).not.toContain("Open role");
  expect(host.querySelector('[role="status"]')).not.toBeNull();
});

it("on a phone starts as the small button so the reminder doesn't cover the page", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
  const { host } = await render([group(KRUIT), group("Designer", { attention: "approval" })]);
  vi.unstubAllGlobals();
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(find(host, "Kruit")).toBeTruthy();
});

it("opens a single wait from the reminder and only Kruit from its own button", async () => {
  const { host, onOpen } = await render([
    group(KRUIT),
    group("Designer", { attention: "approval" }),
  ]);
  await act(async () => find(host, "1 items").click());
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenLastCalledWith("Designer");
  await act(async () => find(host, "Minimize").click());
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(find(host, "Kruit").getAttribute("aria-label")).toBe("Kruit");
  await act(async () => find(host, "Kruit").click());
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(onOpen).toHaveBeenLastCalledWith(KRUIT);
});

it("opens the list from the separate attention button when several wait", async () => {
  const { host } = await render([
    group(KRUIT),
    group("Designer", { attention: "approval" }),
    group("Open role", { attention: "question" }),
  ]);
  await act(async () => find(host, "Minimize").click());
  await act(async () => find(host, "Needs your attention").click());
  expect(host.textContent).toContain("Needs approval");
  expect(host.textContent).toContain("Open role");
});

it("floats bottom right and remembers where it was dragged", async () => {
  localStorage.clear();
  const { host } = await render([group(KRUIT)]);
  const dock = host.firstElementChild as HTMLElement;
  expect(dock.style.right).toBe("16px");
  expect(dock.style.bottom).toBe("16px");
  const logo = find(host, "Kruit");
  const fire = (type: string, x: number, y: number, target: EventTarget = window) =>
    act(async () => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
    });
  Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  await fire("pointerdown", 900, 700, logo);
  await fire("pointermove", 700, 500);
  await fire("pointerup", 700, 500);
  expect(JSON.parse(localStorage.getItem("kruit-dock-position")!)).toMatchObject({
    right: expect.any(Number),
    bottom: expect.any(Number),
  });
  expect(dock.style.right).not.toBe("16px");
  // The dropped spot is final at once: no leftover drag transform adds the offset a second time.
  expect(dock.style.transform).toBe("");
  localStorage.clear();
});

it("returns to the dragged spot after a wider reminder had to fit the window", async () => {
  localStorage.setItem("kruit-dock-position", JSON.stringify({ right: 900, bottom: 100 }));
  Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  // The reminder is wider than the logo, so near the left edge it is pulled in to stay visible.
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.querySelector('[role="status"]') ? 200 : 48;
  });
  const { host } = await render([group(KRUIT), group("Designer", { attention: "approval" })]);
  const dock = host.firstElementChild as HTMLElement;
  expect(dock.style.right).toBe("792px");
  await act(async () => find(host, "Minimize").click());
  expect(dock.style.right).toBe("900px");
  expect(JSON.parse(localStorage.getItem("kruit-dock-position")!)).toEqual({
    right: 900,
    bottom: 100,
  });
  width.mockRestore();
  localStorage.clear();
});

it("in a conversation starts minimized and shows only waits from other conversations", async () => {
  const own = await render([group(KRUIT), group("Designer", { attention: "approval" })], {
    groupId: "Designer",
    chatting: true,
  });
  expect(find(own.host, "Kruit")).toBeTruthy();
  expect(find(own.host, "Needs your attention")).toBeUndefined();
  host?.remove();
  const other = await render(
    [group(KRUIT), group("Designer"), group("Open role", { attention: "question" })],
    { groupId: "Designer", chatting: true },
  );
  expect(other.host.querySelector('[role="status"]')).toBeNull();
  expect(find(other.host, "Kruit").getAttribute("aria-label")).toBe("Kruit");
  await act(async () => find(other.host, "Kruit").click());
  expect(other.onOpen).toHaveBeenLastCalledWith(KRUIT);
  await act(async () => find(other.host, "Needs your attention").click());
  expect(other.onOpen).toHaveBeenLastCalledWith("Open role");
});

it("pops a top-right toast when something newly waits, not for what already waited", async () => {
  toastMock.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpen = vi.fn();
  const root = createRoot(host);
  const show = (groups: Group[]) =>
    act(async () => root.render(<KruitDock groups={groups} onOpen={onOpen} />));
  await show([group(KRUIT), group("Designer", { attention: "approval" })]);
  expect(toastMock).not.toHaveBeenCalled();
  await show([
    group(KRUIT),
    group("Designer", { attention: "approval" }),
    group("Open role", { attention: "question" }),
  ]);
  expect(toastMock).toHaveBeenCalledTimes(1);
  const [title, options] = toastMock.mock.calls[0]!;
  expect(title).toBe("Open role");
  expect(options.description).toBe("Needs your response");
  options.action.onClick();
  expect(onOpen).toHaveBeenCalledWith("Open role");
});

it("pops no toast for what waited before a reload's saved sidebar was replaced", async () => {
  toastMock.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(host);
  const show = (groups: Group[], savedCopy: boolean) =>
    act(async () =>
      root.render(<KruitDock groups={groups} savedCopy={savedCopy} onOpen={vi.fn()} />),
    );
  await show([group(KRUIT), group("Designer")], true);
  // The server read shows what started waiting while the browser was closed.
  await show([group(KRUIT), group("Designer", { attention: "approval" })], false);
  expect(toastMock).not.toHaveBeenCalled();
  await show(
    [
      group(KRUIT),
      group("Designer", { attention: "approval" }),
      group("Open role", { attention: "question" }),
    ],
    false,
  );
  expect(toastMock).toHaveBeenCalledTimes(1);
  expect(toastMock.mock.calls[0]![0]).toBe("Open role");
});
