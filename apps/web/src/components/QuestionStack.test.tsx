// @vitest-environment jsdom

import type { ThreadMessage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuestionStack } from "./QuestionStack";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + (values[index] ?? ""), "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

const question = (id: string, status: "pending" | "answered"): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role: "bot",
  runId: "run-1",
  createdAt: "2026-12-16T00:00:00.000Z",
  blocks: [{ kind: "ask", text: `Question ${id}?`, status, heldOpen: true, actions: [] }],
});

describe("QuestionStack", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
  });

  const render = (messages: ThreadMessage[]) =>
    act(() =>
      root!.render(
        <QuestionStack
          messages={messages}
          renderPage={(message) => <p>{(message.blocks[0] as { text: string }).text}</p>}
        />,
      ),
    );

  it("shows one question at a time and turns to the next one waiting once it is answered", () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    render([question("a", "pending"), question("b", "pending"), question("c", "pending")]);
    expect(container.textContent).toContain("Question 1 of 3");
    expect(container.textContent).toContain("Question a?");
    expect(container.textContent).not.toContain("Question b?");

    render([question("a", "answered"), question("b", "pending"), question("c", "pending")]);
    expect(container.textContent).toContain("Question 2 of 3");
    expect(container.textContent).toContain("Question b?");

    act(() =>
      container!.querySelector<HTMLButtonElement>('[aria-label="Previous question"]')!.click(),
    );
    expect(container.textContent).toContain("Question a?");
  });
});
