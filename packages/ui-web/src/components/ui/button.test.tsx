// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Button } from "./button.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("runs an async action once until it settles", async () => {
  let calls = 0;
  let finish: () => void = () => undefined;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <Button
        onClick={() => {
          calls += 1;
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        }}
      >
        Send
      </Button>,
    );
  });
  const button = host.querySelector("button")!;
  await act(async () => {
    button.click();
    button.click();
  });
  expect(calls).toBe(1);
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  await act(async () => finish());
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(calls).toBe(2);
  act(() => root.unmount());
  host.remove();
});
