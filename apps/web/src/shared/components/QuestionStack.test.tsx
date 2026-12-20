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

  const answered: string[] = [];
  const render = (messages: ThreadMessage[]) =>
    act(() =>
      root!.render(
        <QuestionStack
          messages={messages}
          onAnswer={async (message, answer, _username, together = []) => {
            answered.push(
              [...together, { message, answer }]
                .map((pick) => `${pick.message.id}:${String(pick.answer)}`)
                .join(" "),
            );
          }}
          renderPage={(message, answer) => (
            <button type="button" onClick={() => void answer(message, "yes")}>
              {(message.blocks[0] as { text: string }).text}
            </button>
          )}
        />,
      ),
    );
  const press = (label: string) =>
    act(async () => {
      [...container!.querySelectorAll("button")]
        .find(
          (button) => button.textContent === label || button.getAttribute("aria-label") === label,
        )!
        .click();
    });

  it("shows one question at a time, turns the page on a pick and sends the picks together", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const pages = [question("a", "pending"), question("b", "pending")];

    render(pages);
    expect(container.textContent).toContain("Question 1 of 2");
    expect(container.textContent).not.toContain("Question b?");

    await press("Question a?");
    expect(container.textContent).toContain("Question 2 of 2");
    expect(answered).toEqual([]);

    await press("Previous question");
    expect(container.textContent).toContain("Your pick: yes");

    await press("Next question");
    await press("Question b?");
    expect(answered).toEqual(["a:yes b:yes"]);
  });
});
