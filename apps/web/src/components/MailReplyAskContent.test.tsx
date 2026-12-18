// @vitest-environment jsdom
import type { MailReply } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { AskCard } from "./AskCard";
import { clearStoredDrafts } from "../lib/composer-draft";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const reply: MailReply = {
  from: "Example Recruiting <team@sender.example>",
  to: ["person@example.test"],
  cc: [],
  bcc: [],
  subject: "Re: Interview",
  body: "Original draft.",
  inReplyTo: {
    emailId: "private-email-id",
    sourceId: "private-source-id",
    threadId: "private-thread-id",
    subject: "Interview",
    sender: "person@example.test",
    inboxKey: "exact-inbox-thread",
    roleId: "role",
  },
  status: "needs_approval",
  sentAt: null,
};
async function mount(value = reply, onAnswer = vi.fn(async () => {}), draftKey?: string) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = async (next: MailReply) =>
    act(async () =>
      root.render(
        <MemoryRouter>
          <AskCard
            block={{
              kind: "ask",
              text: "Approve reply",
              status: "pending",
              approvalEffectId: "private-effect-id",
              mailReply: next,
            }}
            canAnswer
            onAnswer={onAnswer}
            draftKey={draftKey}
          />
        </MemoryRouter>,
      ),
    );
  await render(value);
  const button = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent === name,
    )!;
  return {
    container,
    render,
    button,
    onAnswer,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("shows the candidate's reply before approval and links the same original", async () => {
  const view = await mount({ ...reply, inReplyTo: {
    ...reply.inReplyTo, direction: "received", receivedContent: { text: "Can you share the salary range?", isSnippet: false },
  } });
  try {
    expect(view.container.textContent).toContain("Candidate replied");
    const preview = view.container.querySelector("blockquote");
    expect(preview?.textContent).toBe("Can you share the salary range?");
    expect(preview?.closest("details")).toBeNull();
    expect(view.container.querySelector("a")?.getAttribute("href")).toContain("mailMessage=private-email-id");
    expect(view.onAnswer).not.toHaveBeenCalled();
  } finally {
    await view.close();
  }
});
it("never calls the recruiter's own earlier email a candidate reply", async () => {
  for (const [direction, heading] of [["sent", "Follow-up draft"], [undefined, "Email draft"]] as const) {
    const view = await mount({
      ...reply,
      to: ["casey@example.test"],
      inReplyTo: {
        ...reply.inReplyTo,
        sender: "team@sender.example",
        ...(direction ? { direction } : {}),
        receivedContent: { text: "Our first email.", isSnippet: false },
      },
    });
    try {
      const header = view.container.querySelector("button[aria-controls]")?.textContent;
      expect(header).toContain(heading);
      expect(header).toContain("casey@example.test");
      expect(header).not.toContain("team@sender.example");
      expect(view.container.textContent).not.toContain("Candidate replied");
    } finally {
      await view.close();
    }
  }
});
it("edits only body and Cc, submits once on Send, then shows actual persisted sent content", async () => {
  const view = await mount();
  try {
    await type(view.container.querySelector("textarea")!, "Edited reply.");
    await act(async () => view.button("Add Cc").click());
    await type(
      view.container.querySelector<HTMLInputElement>('input[aria-label="Cc"]')!,
      "copy@example.test",
    );
    expect(view.onAnswer).not.toHaveBeenCalled();
    expect(view.container.querySelectorAll("input,textarea")).toHaveLength(2);
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe(
      "/app?view=inbox&role=role&mailThread=exact-inbox-thread&mailMessage=private-email-id",
    );
    expect(view.container.textContent).not.toContain("private-");
    await act(async () => {
      view.button("Send").click();
      view.button("Send")?.click();
    });
    expect(view.onAnswer).toHaveBeenCalledExactlyOnceWith({
      action: "send",
      body: "Edited reply.",
      cc: ["copy@example.test"],
    });
    expect(
      view.container.querySelector('[data-testid="mail-reply-card"]')?.getAttribute("data-status"),
    ).toBe("sending");
    expect(view.container.textContent).toContain("Edited reply.");
    await view.render({
      ...reply,
      status: "sent",
      body: "Edited reply, actually sent.",
      cc: ["copy@example.test"],
      sentAt: "2026-11-01T12:00:00.000Z",
    });
    expect(view.container.querySelector("time")?.dateTime).toBe("2026-11-01T12:00:00.000Z");
    expect(view.container.textContent).not.toContain("Edited reply, actually sent.");
    await act(async () =>
      view.container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
    );
    expect(view.container.textContent).toContain("Edited reply, actually sent.");
    expect(view.container.querySelectorAll("input,textarea")).toHaveLength(0);
  } finally {
    await view.close();
  }
});
it("Discard denies the existing approval without submitting a send", async () => {
  const view = await mount();
  try {
    await act(async () => view.button("Discard").click());
    expect(view.onAnswer).toHaveBeenCalledExactlyOnceWith("deny");
    expect(
      view.container.querySelector('[data-testid="mail-reply-card"]')?.getAttribute("data-status"),
    ).toBe("discarded");
    expect(
      view.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded"),
    ).toBe("false");
  } finally {
    await view.close();
  }
});
it("validates Cc and preserves the edited draft after a submission failure without exposing provider errors", async () => {
  const onAnswer = vi.fn(async () => {
    throw new Error("Instantly secret/internal-id");
  });
  const view = await mount(reply, onAnswer);
  try {
    await type(view.container.querySelector("textarea")!, "Keep this edit.");
    await act(async () => view.button("Add Cc").click());
    const cc = view.container.querySelector<HTMLInputElement>('input[aria-label="Cc"]')!;
    await type(cc, "not-an-email");
    await act(async () => view.button("Send").click());
    expect(onAnswer).not.toHaveBeenCalled();
    await type(cc, "valid@example.test");
    await act(async () => view.button("Send").click());
    expect(view.container.querySelector("textarea")?.value).toBe("Keep this edit.");
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not submit this reply.",
    );
    expect(view.container.textContent).not.toContain("Instantly");
    expect(view.container.textContent).not.toContain("internal-id");
  } finally {
    await view.close();
  }
});
it("identifies a closed unsent draft by its recipient while collapsed", async () => {
  const view = await mount({ ...reply, status: "not_sent" });
  const summary = view.container.querySelector('[data-testid="mail-reply-card"] button');
  expect(summary?.textContent).toContain(reply.to[0]);
  expect(summary?.textContent).toContain("This reply was not sent.");
  await view.close();
});

it.each(["sent", "discarded", "failed", "unknown", "not_sent"] as const)(
  "renders persisted %s history without another send action",
  async (status) => {
    const view = await mount({ ...reply, status });
    try {
      expect(view.button("Send")).toBeUndefined();
      expect(view.container.querySelector("textarea")).toBeNull();
      expect(view.onAnswer).not.toHaveBeenCalled();
    } finally {
      await view.close();
    }
  },
);

it("shows a safe sender preflight reason and blocks Send on a non-answerable card", async () => {
  const view = await mount({ ...reply, canAnswer: false, error: "sender_unavailable" });
  try {
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      "This sending address is not available for this conversation.",
    );
    expect(view.button("Send")).toBeUndefined();
    expect(view.onAnswer).not.toHaveBeenCalled();
  } finally {
    await view.close();
  }
});

it.each([
  ["send_failed", "This reply was not sent."],
  ["private-provider-tool-id", "This reply could not be sent."],
] as const)("shows only safe failure reasons for %s", async (error, message) => {
  const view = await mount({ ...reply, status: "failed", error });
  try {
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(view.container.textContent).not.toContain("private-provider");
    expect(view.button("Send")).toBeUndefined();
  } finally {
    await view.close();
  }
});

it("keeps discarded history collapsed until opened", async () => {
  const view = await mount({ ...reply, status: "discarded" });
  try {
    expect(view.container.textContent).not.toContain(reply.body);
    await act(async () =>
      view.container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
    );
    expect(view.container.textContent).toContain(reply.body);
  } finally {
    await view.close();
  }
});
it("shows one edit in every place the same card appears, and sends that edit", async () => {
  // Regression: the role chat and Emails each kept their own copy of an edited follow-up.
  clearStoredDrafts();
  const chat = await mount(reply, vi.fn(async () => {}), "card-message:0");
  const emails = await mount(reply, vi.fn(async () => {}), "card-message:0");
  try {
    await type(chat.container.querySelector("textarea")!, "Edited in chat.");
    expect(emails.container.querySelector("textarea")!.value).toBe("Edited in chat.");
    await act(async () => emails.button("Send").click());
    expect(JSON.stringify(emails.onAnswer.mock.calls[0])).toContain("Edited in chat.");
  } finally {
    await chat.close();
    await emails.close();
    clearStoredDrafts();
  }
});
it("keeps typing when the browser refuses to store the draft", async () => {
  clearStoredDrafts();
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  const view = await mount(reply, vi.fn(async () => {}), "full-storage:0");
  try {
    await type(view.container.querySelector("textarea")!, "Still typing.");
    expect(view.container.querySelector("textarea")!.value).toBe("Still typing.");
  } finally {
    setItem.mockRestore();
    await view.close();
    clearStoredDrafts();
  }
});
it("shows every reply option in full and sends the one picked, as edited", async () => {
  const options = [
    { label: "Keep the client unnamed", body: "Original draft." },
    { label: "Name the client", body: "The client is Example Co.\n\nBest,\nNoah" },
  ];
  const view = await mount({ ...reply, replyOptions: options });
  try {
    const radios = view.container.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect([...radios].map((radio) => radio.checked)).toEqual([true, false]);
    expect(view.container.querySelector("textarea")?.value).toBe("Original draft.");
    expect(view.container.textContent).toContain("The client is Example Co.");
    await act(async () => radios[1]!.click());
    expect(view.container.querySelector("textarea")?.value).toBe(options[1]!.body);
    expect(view.container.querySelectorAll("textarea")).toHaveLength(1);
    await type(view.container.querySelector("textarea")!, "The client is Example Co. Talk soon.");
    await act(async () => view.button("Send").click());
    expect(view.onAnswer).toHaveBeenCalledExactlyOnceWith({
      action: "send",
      body: "The client is Example Co. Talk soon.",
      cc: [],
    });
  } finally {
    await view.close();
  }
});
