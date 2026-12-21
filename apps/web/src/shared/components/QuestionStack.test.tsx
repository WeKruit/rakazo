// @vitest-environment jsdom

import type { ThreadMessage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShellMessages } from "../../features/chat/useShellMessages";
import { MessageView } from "../../features/chat/ShellMessage";
import { AskPanelContext, type AskPanel } from "./ask-panel";
import { QuestionStack } from "./QuestionStack";

vi.mock("../rpc", () => ({ rpc: { threads: { answer: vi.fn() } } }));

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + (values[index] ?? ""), "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const question = (id: string, status: "pending" | "answered"): ThreadMessage => ({
  id,
  threadId: "thread-1",
  seq: 1,
  role: "bot",
  runId: "run-1",
  createdAt: "2026-12-16T00:00:00.000Z",
  blocks: [{ kind: "ask", text: `Question ${id}?`, status, heldOpen: true, actions: [{ id: "yes", label: "yes" }, { id: "no", label: "no" }] }],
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

  it("rejects an answer if the original card lost its validated snapshot while approval was pending", async () => {
    const page = question("a", "pending");
    const historyEpoch = { current: 1 };
    const activeGroupId = { current: "group" as string | undefined };
    let answer!: ReturnType<typeof useShellMessages>["answerMessage"];
    function Card() {
      answer = useShellMessages({
        activeGroupId, activeBotId: { current: undefined },
        snapshotRef: { current: { threadId: page.threadId, groupId: "group", messages: [page] } },
        validatedThreadEpoch: { current: 1 }, historyEpoch,
      } as Parameters<typeof useShellMessages>[0]).answerMessage;
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Card />));
    historyEpoch.current++;
    await expect(answer(page, "feedback")).rejects.toThrow();
    historyEpoch.current--;
    activeGroupId.current = undefined;
    await expect(answer(page, "feedback")).rejects.toThrow();
  });

  it.each([0, 1, 2, "skip"] as const)("waits for review %s and keeps other picks together", async (reviewCase) => {
    const skip = reviewCase === "skip";
    const index = skip ? 0 : reviewCase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const pages = ["a", "b", "c"].map(id => question(id, "pending"));
    const submit = vi.fn().mockRejectedValueOnce(new Error("refused")).mockResolvedValue(undefined);
    const selection = skip ? undefined : { roleId: "role", candidateKeys: ["second", "first"] };
    let review!: Parameters<AskPanel>[2];
    await act(async () => root!.render(
      <AskPanelContext.Provider value={(_message, _block, answer) => {
        review = answer;
        return null;
      }}>
        <QuestionStack messages={pages} onAnswer={submit} renderPage={(message, answer) =>
          message === pages[index] ? (
            <MessageView
              message={message} onAnswer={answer} canAnswer artifactTarget={{ groupId: "group" }}
              onOpenBot={vi.fn()} onOpenPeerMessages={vi.fn()} peerBot={vi.fn()}
              onRefresh={vi.fn()} onBotChanged={vi.fn()} onAddRoutine={vi.fn()}
              voiceReady={false} speaking={false} onSpeak={vi.fn()} onOpenComputer={vi.fn()}
              showToolActivity={false}
            />
          ) : <button type="button" onClick={() => void answer(message, "yes")}>{message.id}</button>
        } />
      </AskPanelContext.Provider>,
    ));
    for (const page of pages.slice(0, index)) await press(page.id);
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => {
      expect(await review("review", selection)).toBe(false);
    });
    expect(container.textContent).toContain(`Question ${index + 1} of 3`);
    await act(async () => {
      expect(await review("review", selection)).toBe(true);
    });
    expect(submit).toHaveBeenLastCalledWith(pages[index], "review", undefined, undefined, selection);
    expect(submit).toHaveBeenCalledTimes(2);
    if (index === 2) expect(container.textContent).toContain("Your pick: yes");
    const others = pages.filter(page => page !== pages[index]);
    for (const page of index === 2 ? others.slice(0, 1) : pages.slice(index + 1)) await press(page.id);
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit).toHaveBeenLastCalledWith(others[1], "yes", undefined, [
      { message: others[0], answer: "yes" },
    ]);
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
