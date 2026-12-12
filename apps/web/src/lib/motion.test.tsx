// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CountUp, transitionTo } from "./motion";

function motionAllowed(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: reduce })),
  );
}

function render(node: ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(node));
  return { container, rerender: (next: ReactNode) => act(() => root.render(next)) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("CountUp", () => {
  it("shows the number at once when motion is reduced", () => {
    motionAllowed(true);
    const view = render(<CountUp value={42} />);
    expect(view.container.textContent).toBe("42");
  });

  it("counts up once, then follows later values without replaying", async () => {
    motionAllowed(false);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const view = render(<CountUp value={40} prefix="≥" />);
    expect(view.container.textContent).toBe("≥0");
    await act(async () => vi.advanceTimersByTime(1000));
    expect(view.container.textContent).toBe("≥40");
    view.rerender(<CountUp value={41} prefix="≥" />);
    expect(view.container.textContent).toBe("≥41");
    view.rerender(<CountUp value={null} />);
    expect(view.container.textContent).toBe("—");
  });
});

describe("transitionTo", () => {
  it("names shared elements only on their own side of the change", async () => {
    motionAllowed(false);
    const before = document.createElement("span");
    const after = document.createElement("h1");
    const seen: string[] = [];
    let finish = () => {};
    vi.stubGlobal(
      "document",
      Object.assign(document, {
        startViewTransition: (update: () => void) => {
          seen.push(`old:${before.style.viewTransitionName}|${after.style.viewTransitionName}`);
          update();
          seen.push(`new:${before.style.viewTransitionName}|${after.style.viewTransitionName}`);
          return { finished: new Promise<void>((resolve) => (finish = resolve)) };
        },
      }),
    );
    transitionTo(() => {}, { from: [[before, "role-title"]], to: () => [[after, "role-title"]] });
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual(["old:role-title|", "new:|role-title"]);
    expect(after.style.viewTransitionName).toBe("");
  });
});
