// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce(
        (text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`,
        "",
      ),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

import { KruitWelcome } from "./KruitWelcome";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("tells a new recruiter what to send and fills in an example job", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onExample = vi.fn();
  act(() => root.render(<KruitWelcome onExample={onExample} />));
  expect(container.textContent).toContain("Paste a job description to start");
  act(() => container.querySelector("button")?.click());
  expect(onExample).toHaveBeenCalledWith(expect.stringContaining("Senior Backend Engineer"));
  act(() => root.unmount());
});

it("lets a new role start from a job description file", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onFiles = vi.fn();
  act(() => root.render(<KruitWelcome onExample={vi.fn()} onFiles={onFiles} />));
  expect(container.textContent).toContain("upload the PDF or Word file, or send a job post link");
  const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
  const file = new File(["JD"], "role.pdf", { type: "application/pdf" });
  Object.defineProperty(input, "files", { value: [file] });
  act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(onFiles).toHaveBeenCalledWith([file]);
  act(() => root.unmount());
});
