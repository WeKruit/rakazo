// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  head: vi.fn(),
  subscribe: vi.fn(),
  send: vi.fn(),
  reportDraftFeedback: vi.fn(async (_event: unknown) => ({ ok: true })),
  answer: vi.fn(),
  messages: vi.fn(),
  prepare: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../shared/rpc", () => ({ rpc: { threads: api } }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));
vi.mock("./ShellMessage", () => ({
  MessageView: (props: {
    message: { id: string; runId: string; blocks?: { status?: string }[] };
    canAnswer: boolean;
    onAnswer: (message: unknown, answer: string) => Promise<void>;
  }) => (
    <button
      type="button"
      data-message={props.message.id}
      data-can-answer={props.canAnswer}
      data-status={props.message.blocks?.[0]?.status}
      onClick={() => void props.onAnswer(props.message, "allow")}
    >
      {props.message.id}
    </button>
  ),
}));

import { useComposerDraft } from "../../shared/composer-draft";
import { StackedConversation } from "./StackedConversation";
const files = {
  pendingAttachments: [], attachmentNotice: [], onAttachmentPick: () => false,
  removeAttachment: vi.fn(), removeSkippedAttachment: vi.fn(), uploadMessageAttachments: async () => [],
};

/** The conversation's live updates: each test pushes the events the server would send. */
let live: { push: (event: object) => void; end: () => void };
function openLiveStream() {
  const queue: object[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  live = {
    push: (event) => {
      queue.push(event);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
  };
  return (async function* () {
    while (true) {
      while (queue.length) yield queue.shift();
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  })();
}
let seq = 1;
function event(type: string, payload: object = {}, runId = "run") {
  seq += 1;
  return { id: `e${seq}`, spaceId: "s", threadId: "t", botId: "b", runId, seq, type, payload };
}
function messageEvent(type: string, messageId: string, blocks: object[]) {
  return event(type, { messageId, role: "bot", blocks });
}
async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}
beforeEach(() => {
  seq = 1;
  api.subscribe.mockImplementation(async () => openLiveStream());
  api.head.mockResolvedValue({ threadId: "t", cursor: 1 });
});

const snapshot = {
  threadId: "t",
  cursor: 1,
  olderCursor: null,
  run: { id: "run", status: "waiting_input" },
  activeRuns: [{ id: "run", status: "waiting_input" }],
  messages: [
    { id: "hello", runId: "old", blocks: [{ kind: "text" }] },
    { id: "continue", role: "system", internal: true, blocks: [{ kind: "text" }] },
    { id: "card", runId: "run", blocks: [{ kind: "ask", status: "pending" }] },
  ],
};
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("stacks the waiting conversation, answers its card there and goes back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.get.mockResolvedValue(snapshot);
  api.answer.mockResolvedValue({ ok: true });
  host = document.createElement("div");
  document.body.append(host);
  const onBack = vi.fn();
  root = createRoot(host!);
  await act(async () =>
    root!.render(
      <StackedConversation
        attachments={files}
        groupId="role"
        title="Designer"
        bots={[]}
        onBack={onBack}
        onOpenFull={vi.fn()}
      />,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(api.get).toHaveBeenCalledWith({ groupId: "role" });
  const card = host.querySelector<HTMLButtonElement>('[data-message="card"]')!;
  expect(card.dataset.canAnswer).toBe("true");
  // An automatic continuation is internal and never shown, as in the full conversation.
  expect(host.querySelector('[data-message="continue"]')).toBeNull();
  expect(host.querySelector<HTMLElement>('[data-message="hello"]')!.dataset.canAnswer).toBe(
    "false",
  );
  await act(async () => card.click());
  expect(api.answer).toHaveBeenCalledWith({
    groupId: "role",
    runId: "run",
    messageId: "card",
    answer: "allow",
  });
  const back = [...host.querySelectorAll("button")].find((b) => b.textContent === "Back")!;
  await act(async () => back.click());
  expect(onBack).toHaveBeenCalled();
});

it("shows the answer being worked on and clears a failed load on the next good one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.get.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(snapshot);
  api.answer.mockResolvedValue({ ok: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host!);
  await act(async () =>
    root!.render(
      <StackedConversation
        attachments={files}
        groupId="role"
        title="Designer"
        bots={[]}
        onBack={vi.fn()}
        onOpenFull={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not reach the server");
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Thinking");
  // The answer shows as taken at once, before its run's events arrive.
  await act(async () => host!.querySelector<HTMLButtonElement>('[data-message="card"]')!.click());
  expect(host.textContent).toContain("Thinking");
  live.push(event("run.started"));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(host.textContent).toContain("Thinking");
  expect(api.get).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

it("docks as a labelled pane with no Back, and Escape leaves it open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.get.mockResolvedValue(snapshot);
  host = document.createElement("div");
  document.body.append(host);
  const onBack = vi.fn();
  root = createRoot(host!);
  await act(async () =>
    root!.render(
      <StackedConversation
        attachments={files}
        docked
        groupId="global"
        title="Kruit"
        subtitle="All roles"
        bots={[]}
        onBack={onBack}
        onOpenFull={vi.fn()}
      />,
    ),
  );
  const pane = host.querySelector<HTMLElement>("section[data-docked-conversation]")!;
  expect(pane.getAttribute("aria-label")).toBe("Kruit");
  expect(pane.className).not.toContain("fixed");
  expect(pane.querySelector("h2")!.textContent).toBe("Kruit");
  expect(pane.textContent).toContain("All roles");
  expect([...pane.querySelectorAll("button")].some((b) => b.textContent === "Back")).toBe(false);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(onBack).not.toHaveBeenCalled();
});

it("lands on the request when a link targets a hidden handoff", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView = vi.fn();
  api.get.mockResolvedValue(snapshot);
  api.messages.mockResolvedValue({
    messages: [
      { id: "ask", seq: 1, role: "user", blocks: [{ kind: "text" }] },
      { id: "echo", seq: 2, runId: "r", blocks: [{ kind: "bot_message_sent" }] },
      { id: "later", seq: 3, role: "user", blocks: [{ kind: "text" }] },
    ],
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host!);
  await act(async () =>
    root!.render(
      <StackedConversation
        attachments={files}
        groupId="kruit"
        messageId="echo"
        title="Kruit"
        bots={[]}
        onBack={vi.fn()}
        onOpenFull={vi.fn()}
      />,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(api.messages).toHaveBeenCalledWith({ groupId: "kruit", around: { messageId: "echo" } });
  expect(host.querySelector('[data-message-id="echo"]')).toBeNull();
  expect(host.querySelector('[data-message-id="ask"]')!.className).toContain("ring-2");
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
});

async function mountFocused(messageId?: string, selectionScope?: { account: string; roleId: string }) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host!);
    root.render(
      <StackedConversation
        attachments={files}
        groupId="role"
        selectionScope={selectionScope}
        messageId={messageId}
        title="Designer"
        bots={[]}
        onBack={vi.fn()}
        onOpenFull={vi.fn()}
      />,
    );
  });
  return host;
}
async function typeDraft(value: string) {
  await act(async () => {
    const input = host!.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps an original message in view when earlier messages expand, until the reader scrolls", async () => {
  let layout: (() => void) | undefined;
  const observed = vi.fn();
  const disconnect = vi.fn();
  const previous = globalThis.ResizeObserver;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { layout = callback; }
    observe = observed;
    disconnect = disconnect;
  });
  const align = vi.fn();
  Element.prototype.scrollIntoView = align;
  try {
    const messages = ["earlier", "original", "later"].map((id, seq) => ({
      id, seq: seq + 1, role: "user", blocks: [{kind:"text", text:id}],
    }));
    api.get.mockResolvedValue(snapshot);
    api.messages.mockResolvedValue({ messages });
    await mountFocused("original");
    await vi.waitFor(() => expect(observed).toHaveBeenCalledWith(host!.querySelector('[data-message-id="original"]')));
    expect(observed).toHaveBeenCalledWith(host!.querySelector('[data-message-id="earlier"]'));
    expect(observed).not.toHaveBeenCalledWith(host!.querySelector('[data-message-id="later"]'));
    align.mockClear();
    layout!();
    expect(align.mock.instances[0]).toBe(host!.querySelector('[data-message-id="original"]'));
    expect(align).toHaveBeenCalledWith({block:"start"});
    host!.querySelector('[data-message-id="earlier"]')!.dispatchEvent(new Event("wheel", {bubbles:true}));
    expect(disconnect).toHaveBeenCalled();
  } finally {
    vi.stubGlobal("ResizeObserver", previous);
  }
});

it("returns a focused approval to live updates after an answer", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  api.get.mockResolvedValue(snapshot);
  api.messages.mockResolvedValue({ messages: snapshot.messages });
  api.answer.mockResolvedValue({ ok: true });
  await mountFocused("card");
  await flush();
  await act(async () => host!.querySelector<HTMLButtonElement>('[data-message="card"]')!.click());
  live.push(messageEvent("thread.message.updated", "card", [{ kind: "ask", status: "answered" }]));
  live.push(event("run.started"));
  live.push(messageEvent("thread.message.created", "live-progress", [{ kind: "text" }]));
  await flush();
  expect(host!.querySelector('[data-message="card"]')!.getAttribute("data-can-answer")).toBe(
    "false",
  );
  expect(host!.querySelector('[data-message="live-progress"]')).not.toBeNull();
  expect(host!.textContent).toContain("Thinking");
  live.push(messageEvent("thread.message.created", "final-result", [{ kind: "text" }]));
  live.push(event("run.completed"));
  await flush();
  expect(host!.querySelector('[data-message="final-result"]')).not.toBeNull();
  // Every change came from the live updates; the conversation was read once.
  expect(api.get).toHaveBeenCalledTimes(1);
});

it("keeps a newer draft when the previous send receipt arrives", async () => {
  api.get.mockResolvedValue(snapshot);
  let accepted!: () => void;
  api.send.mockReturnValue(
    new Promise<void>((resolve) => {
      accepted = resolve;
    }),
  );
  await mountFocused();
  await typeDraft("First message");
  await act(async () =>
    host!
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  // The sent message shows at once, before the server confirms it.
  expect(host!.querySelector('[data-message-id^="pending:"]')).not.toBeNull();
  await typeDraft("New draft while waiting");
  await act(async () => accepted());
  expect(api.send).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: "role",
      text: "First message",
      clientNonce: expect.any(String),
    }),
  );
  expect(host!.querySelector("textarea")!.value).toBe("New draft while waiting");
});

it("preserves history reading on a live reply and follows again after Jump to latest", async () => {
  api.get.mockResolvedValue(snapshot);
  await mountFocused();
  await flush();
  const box = host!.querySelector<HTMLDivElement>(".rk-scroll")!;
  let height = 1_000;
  Object.defineProperties(box, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 300 },
  });
  box.scrollTop = 200;
  await act(async () => box.dispatchEvent(new Event("scroll", { bubbles: true })));
  height = 1_200;
  live.push(messageEvent("thread.message.created", "new-reply", [{ kind: "text" }]));
  await flush();
  expect(box.scrollTop).toBe(200);
  const jump = host!.querySelector<HTMLButtonElement>('button[aria-label="Jump to latest"]')!;
  expect(jump).not.toBeNull();
  expect(jump.getAttribute("aria-hidden")).not.toBe("true");
  await act(async () => jump.click());
  expect(box.scrollTop).toBe(height);
  height = 1_400;
  live.push(messageEvent("thread.message.created", "next-reply", [{ kind: "text" }]));
  await flush();
  expect(box.scrollTop).toBe(height);
});

it("updates an anchored card without moving away from its history", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  api.get.mockResolvedValue(snapshot);
  api.messages.mockResolvedValue({ messages: snapshot.messages });
  await mountFocused("card");
  await flush();
  live.push(messageEvent("thread.message.updated", "card", [{ kind: "ask", status: "answered" }]));
  await flush();
  expect(host!.querySelector('[data-message="card"]')!.getAttribute("data-status")).toBe(
    "answered",
  );
  expect(host!.querySelector('[data-message-id="card"]')!.className).toContain("ring-2");
});

it("clears an unchanged draft only after a successful send", async () => {
  api.get.mockResolvedValue(snapshot);
  api.send.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ ok: true });
  await mountFocused();
  await typeDraft("Keep until accepted");
  const submit = () =>
    host!
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await act(async () => submit());
  expect(host!.querySelector("textarea")!.value).toBe("Keep until accepted");
  await act(async () => submit());
  expect(host!.querySelector("textarea")!.value).toBe("");
});

it("resumes from its cursor after a dropped connection, without reading the conversation again", async () => {
  vi.useFakeTimers();
  api.get.mockResolvedValue(snapshot);
  await mountFocused();
  await act(async () => vi.advanceTimersByTimeAsync(0));
  live.push(messageEvent("thread.message.created", "before-drop", [{ kind: "text" }]));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  live.end();
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(api.subscribe.mock.calls.map(([input]) => input.cursor)).toEqual([1, 2]);
  live.push(messageEvent("thread.message.created", "after-drop", [{ kind: "text" }]));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(host!.querySelector('[data-message="before-drop"]')).not.toBeNull();
  expect(host!.querySelector('[data-message="after-drop"]')).not.toBeNull();
  expect(api.get).toHaveBeenCalledTimes(1);
});

it("restores a selection only in the same account and role and sends it from the side pane", async () => {
  const scope = { account: "owner", roleId: "role" };
  const selection = { roleId: "role", candidateKeys: ["one"] };
  function Draft() {
    const draft = useComposerDraft("group:role", scope);
    return <button onClick={() => draft.edit("Review", 6, selection, 6)} />;
  }
  api.get.mockResolvedValue(snapshot);
  api.send.mockResolvedValue({ ok: true });
  await mountFocused();
  await act(async () => root!.render(<Draft />));
  await act(async () => host!.querySelector("button")!.click());
  for (const current of [{ ...scope, account: "other" }, { ...scope, roleId: "other" }, scope]) {
    await act(async () => root!.unmount());
    host!.remove();
    await mountFocused(undefined, current);
    expect(host!.querySelector("textarea")!.value).toBe(current === scope ? "Review" : "");
  }
  await typeDraft("Review now");
  await act(async () => { host!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(api.send).toHaveBeenCalledWith(expect.objectContaining({ text: "Review now", recruitingContext: { selection } }));
});

it("recovers the docked chat draft after remount and clears it after acceptance", async () => {
  api.get.mockResolvedValue(snapshot);
  api.send.mockResolvedValue({ok:true});
  const remount = async () => {
    await act(async () => root!.unmount());
    host!.remove();
    await mountFocused();
  };
  await mountFocused();
  await typeDraft("Not sent yet");
  await remount();
  expect(host!.querySelector("textarea")!.value).toBe("Not sent yet");
  await act(async () => {
    host!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await remount();
  expect(host!.querySelector("textarea")!.value).toBe("");
});

const reply = {
  ...snapshot,
  run: null,
  activeRuns: [],
  messages: [{ id: "final", role: "bot", runId: "run", blocks: [{ kind: "text", text: "Done" }] }],
};
const prediction = { messageId: "final", runId: "run", text: "Compare the roles" };

it("accepts a live reply with Tab in the drawer without submitting it", async () => {
  api.get.mockResolvedValue(reply);
  const panel = await mountFocused();
  const input = panel.querySelector("textarea")!;
  await typeDraft("");
  live.push(event("thread.suggestion", prediction));
  await flush();
  expect(input.placeholder).toBe(prediction.text);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  });
  expect(input.value).toBe(prediction.text);
  expect(api.reportDraftFeedback.mock.calls.map(([feedback]) => feedback)).toEqual([
    { messageId: "final", source: "chat", field: "composer", action: "shown" },
    { messageId: "final", source: "chat", field: "composer", action: "accepted", method: "tab" },
  ]);
  expect(api.send).not.toHaveBeenCalled();
  await typeDraft("");
});

async function renderPane(draftsDisabled: boolean) {
  await act(async () => {
    root!.render(
      <StackedConversation
        docked
        draftsDisabled={draftsDisabled}
        attachments={files}
        groupId="global"
        title="Kruit"
        bots={[]}
        onBack={vi.fn()}
        onOpenFull={vi.fn()}
      />,
    );
  });
}

it("clears a docked prediction on revocation and ignores late events without losing edits", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.get.mockResolvedValue({ ...reply, suggestion: prediction });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await renderPane(false);
  const input = host.querySelector("textarea")!;
  expect(input.placeholder).toBe(prediction.text);
  await typeDraft("My edits");
  await renderPane(true);
  expect(input.value).toBe("My edits");
  await typeDraft("");
  live.push(event("thread.suggestion", prediction));
  await flush();
  expect(input.placeholder).not.toBe(prediction.text);
  expect(input.value).toBe("");
  expect(api.send).not.toHaveBeenCalled();
});

it("ignores a snapshot from an earlier grant even after suggestions are re-enabled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resolveOld!: (result: object) => void;
  api.get.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
  api.get.mockResolvedValue(reply);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await renderPane(false);
  await renderPane(true);
  await renderPane(false);
  await act(async () => resolveOld({ ...reply, suggestion: prediction }));
  const input = host.querySelector("textarea")!;
  expect(input.placeholder).not.toBe(prediction.text);
  live.push(event("thread.suggestion", { ...prediction, text: "New question" }));
  await flush();
  expect(input.placeholder).toBe("New question");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(input.placeholder).not.toBe("New question");
  expect(input.value).toBe("");
  expect(api.send).not.toHaveBeenCalled();
});
