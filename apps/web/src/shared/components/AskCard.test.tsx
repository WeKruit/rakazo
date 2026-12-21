// @vitest-environment jsdom

import { answerableAskMessageIds, selectedAskActionLabel } from "@rakazo/core";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/core/macro", () => ({
  t: (input: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in input ? input.message : String.raw(input, ...values),
}));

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

import type { AskBlock } from "./AskCard";
import { AskCard } from "./AskCard";
import { EmailPreview } from "./EmailPreview";
import { JumpToActiveAskContext } from "./InactiveAsk";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("renders native form fields, validates URL and submits typed multi-select on the same card", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const answer = vi.fn().mockResolvedValue(undefined);
  const block: AskBlock = {
    kind: "ask",
    text: "Provide details",
    requestedSchema: {
      type: "object",
      properties: {
        website: { type: "string", title: "Website", format: "uri" },
        guidance: { type: "string", title: "Guidance", maxLength: 12000 },
        regions: {
          type: "array",
          title: "Regions",
          minItems: 1,
          items: {
            anyOf: [
              { const: "north", title: "North" },
              { const: "south", title: "South" },
            ],
          },
        },
        count: { type: "integer", title: "Count", minimum: 1, default: 2 },
        confirmed: { type: "boolean", title: "Confirmed", default: true },
        priority: {
          type: "string",
          title: "Priority",
          oneOf: [
            { const: "", title: "Unspecified" },
            { const: "evidence", title: "Evidence" },
          ],
          default: "",
        },
      },
      required: ["website", "regions", "priority"],
    },
  };
  try {
    act(() => root.render(<AskCard block={block} canAnswer onAnswer={answer} />));
    const guidance = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Guidance"]',
    )!;
    expect(guidance).not.toBeNull();
    const guidanceText = "Keep confirmed evidence.\nFlag missing evidence.";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        guidance,
        guidanceText,
      );
      guidance.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Website"]')!;
    expect(input).not.toBeNull();
    expect(input.type).toBe("url");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Count"]')!.type).toBe(
      "number",
    );
    expect(input.required).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Confirmed"]')!.required,
    ).toBe(false);
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Priority"]')!;
    expect(select.required).toBe(true);
    expect(select.value).toBe("0");
    expect(select.checkValidity()).toBe(true);
    const setUrl = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    setUrl("invalid");
    act(() => {
      container.querySelector<HTMLInputElement>('input[aria-label="North"]')!.click();
      container.querySelector<HTMLInputElement>('input[aria-label="South"]')!.click();
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(answer).not.toHaveBeenCalled();
    setUrl("https://example.com");
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const response = {
      action: "accept",
      content: {
        website: "https://example.com",
        guidance: guidanceText,
        regions: ["north", "south"],
        count: 2,
        confirmed: true,
        priority: "",
      },
    };
    expect(answer).toHaveBeenCalledExactlyOnceWith(response);
    act(() =>
      root.render(
        <AskCard
          block={{
            ...block,
            status: "answered",
            answer: JSON.stringify(response),
            formResponse: response as never,
          }}
          canAnswer={false}
          onAnswer={answer}
        />,
      ),
    );
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("https://example.com");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it.each(["Cancel", "Decline"])(
  "submits form %s without validating required fields or approving",
  async (label) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const answer = vi.fn().mockResolvedValue(undefined);
    try {
      act(() =>
        root.render(
          <AskCard
            block={{
              kind: "ask",
              text: "Details",
              requestedSchema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
              },
            }}
            canAnswer
            onAnswer={answer}
          />,
        ),
      );
      await act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === label)!
          .click();
      });
      expect(answer).toHaveBeenCalledExactlyOnceWith({ action: label.toLowerCase() });
    } finally {
      act(() => root.unmount());
    }
  },
);

describe("selectedAskActionLabel", () => {
  it("maps a choice answer id to its user-facing label", () => {
    expect(
      selectedAskActionLabel("choice-2", [
        { id: "choice-1", label: "Berlin" },
        { id: "choice-2", label: "Seoul" },
      ]),
    ).toBe("Seoul");
  });

  it("falls back to the answer when an action is unavailable", () => {
    expect(selectedAskActionLabel("custom", undefined)).toBe("custom");
  });
});

it("submits a custom answer on the original choice card", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const answer = vi.fn().mockResolvedValue(undefined);
  const block: AskBlock = {
    kind: "ask",
    text: "Which sourcing priority?",
    actions: [
      { id: "choice-1", label: "Evidence" },
      { id: "choice-2", label: "Location" },
    ],
  };
  try {
    act(() => root.render(<AskCard block={block} canAnswer onAnswer={answer} />));
    const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer"]');
    expect(input).not.toBeNull();
    expect(container.textContent).toContain("Evidence");
    expect(container.textContent).toContain("Location");
    const raw = " \n  Robotics evidence first 😀\n  ";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        " \n\t ",
      );
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(answer).not.toHaveBeenCalled();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        raw,
      );
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(answer).toHaveBeenCalledExactlyOnceWith(raw, undefined);

    act(() =>
      root.render(
        <AskCard
          block={{ ...block, status: "answered", answer: raw }}
          canAnswer={false}
          onAnswer={answer}
        />,
      ),
    );
    expect(container.textContent).toContain(`Answered: ${raw}`);
    expect(container.querySelector("form")).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("keeps a half-typed card answer through a reload and forgets it once answered", () => {
  const block: AskBlock = {
    kind: "ask",
    text: "Which time should we confirm?",
    actions: [
      { id: "a", label: "10:00 AM" },
      { id: "b", label: "10:30 AM" },
    ],
  };
  const mount = (shown: AskBlock) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(
        <AskCard block={shown} canAnswer onAnswer={vi.fn()} draftKey="m1:0" suggestion="Monday" />,
      ),
    );
    return { container, close: () => (act(() => root.unmount()), container.remove()) };
  };
  localStorage.clear();
  const first = mount(block);
  const input = first.container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Answer"]',
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      "Friday after 2pm",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  first.close();

  const reopened = mount(block);
  expect(
    reopened.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer"]')!.value,
  ).toBe("Friday after 2pm");
  expect(reopened.container.querySelector("button[aria-keyshortcuts]")).toBeNull();
  reopened.close();

  mount({ ...block, status: "answered", answer: "a" }).close();
  const later = mount(block);
  expect(
    later.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer"]')!.value,
  ).toBe("");
  later.close();
});

it("keeps approval cards restricted to their native decisions", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <AskCard
          block={{
            kind: "ask",
            text: "Approve this exact operation?",
            approvalEffectId: "effect-test",
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          }}
          canAnswer
          onAnswer={vi.fn()}
        />,
      ),
    );
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Allow once",
      "Deny",
    ]);
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  ["allow", "Confirm requirements"],
  ["allow", "Approve documents"],
  ["allow", "Approve calibration"],
  ["always", "Approve future documents"],
  ["deny", "Keep the current documents"],
])("preserves the server's %s approval label %s before and after answering", async (id, label) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const answer = vi.fn().mockResolvedValue(undefined);
  const block: AskBlock = {
    kind: "ask",
    text: "Review this decision",
    approvalEffectId: "effect-test",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow this tool" },
      { id: "deny", label: "Deny" },
    ].map((action) => (action.id === id ? { ...action, label } : action)),
  };
  try {
    act(() => root.render(<AskCard block={block} canAnswer onAnswer={answer} />));
    const button = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === label,
    );
    expect(button).toBeDefined();
    expect(container.querySelector("form, input, textarea")).toBeNull();
    await act(async () => button!.click());
    expect(answer).toHaveBeenCalledExactlyOnceWith(id, undefined);
    act(() =>
      root.render(
        <AskCard
          block={{ ...block, status: "answered", answer: id }}
          canAnswer={false}
          onAnswer={answer}
        />,
      ),
    );
    expect(container.textContent).toContain(`Answered: ${label}`);
    expect(container.querySelector("button")).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  {
    id: "allow",
    label: "Confirm and send",
    outcome: "send_approved" as const,
    expected: "Approved",
  },
  { id: "allow", label: "Allow once", expected: "Allowed once" },
  { id: "always", label: "Always allow this tool", expected: "Always allowed" },
  { id: "deny", label: "Deny", expected: "Denied" },
  { id: "allow", label: "Create space", outcome: "created" as const, expected: "Created" },
  { id: "deny", label: "Cancel", outcome: "cancelled" as const, expected: "Cancelled" },
])("retains the native $label approval outcome", ({ expected, ...action }) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const block: AskBlock = {
    kind: "ask",
    text: "Review this decision",
    approvalEffectId: "effect-test",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow this tool" },
      { id: "deny", label: "Deny" },
    ].map((original) => (original.id === action.id ? action : original)),
  };
  try {
    act(() => root.render(<AskCard block={block} canAnswer onAnswer={vi.fn()} />));
    expect(container.textContent).toContain(action.label);
    act(() =>
      root.render(
        <AskCard
          block={{ ...block, status: "answered", answer: action.id }}
          canAnswer={false}
          onAnswer={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain(expected);
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  ["allow", "Allowed once"],
  ["always", "Always allowed"],
  ["deny", "Denied"],
])(
  "keeps legacy approval answer %s readable when its action is unavailable",
  (answer, expected) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      for (const actions of [
        undefined,
        [{ id: "allow", label: "Allow once" }].filter((action) => action.id !== answer),
      ]) {
        act(() =>
          root.render(
            <AskCard
              block={{
                kind: "ask",
                text: "Review this decision",
                approvalEffectId: "effect-test",
                status: "answered",
                answer,
                actions,
              }}
              canAnswer={false}
              onAnswer={vi.fn()}
            />,
          ),
        );
        expect(container.textContent).toContain(expected);
        expect(container.textContent).not.toContain(`Answered: ${answer}`);
      }
    } finally {
      act(() => root.unmount());
    }
  },
);

it("points a replaced card to the card that waits now", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const jump = vi.fn();
  const block: AskBlock = { kind: "ask", text: "Confirm sending", status: "pending" };
  try {
    act(() =>
      root.render(
        <JumpToActiveAskContext.Provider value={jump}>
          <AskCard block={block} canAnswer={false} onAnswer={vi.fn()} />
        </JumpToActiveAskContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("No longer active");
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Needs an answer",
    )!;
    act(() => button.click());
    expect(jump).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("labels template fields without inventing a recipient or changing paragraph breaks", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const body = "Hi {{firstName}},\n\n[Remote] Role\nThanks";
  try {
    act(() => root.render(<EmailPreview emails={[{ subject: "Role", body }]} />));
    expect(container.textContent).toContain("Names in brackets are filled in for each person.");
    expect(container.querySelector("li p")?.textContent).toBe("Hi [First name],\n\n[Remote] Role\nThanks");
    act(() => root.render(<EmailPreview emails={[{ subject: "[Test]", body: "[Remote] Role" }]} />));
    expect(container.textContent).not.toContain("Names in brackets");
  } finally {
    act(() => root.unmount());
  }
});

it("shows missing addresses above the draft without opening the details", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const note = "2 people have no email address on file. Excluded from this send.";
  try {
    act(() => root.render(<AskCard canAnswer onAnswer={vi.fn()} block={{
      kind: "ask", status: "pending", approvalEffectId: "batch", text: "Review",
      reviewedEmails: [{ to: ["ari@example.test"], subject: "Role", body: "Hello" }],
      emailExclusionNote: note, detail: "Only Ari",
      actions: [{ id: "allow", label: "Confirm and send" }, { id: "deny", label: "Cancel" }],
    }} />));
    expect(container.textContent).toContain(note);
    expect(container.querySelector("details")?.textContent).not.toContain(note);
  } finally {
    act(() => root.unmount());
  }
});

it("distinguishes reopened approvals by the reviewed recipients and subject", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const deliveries = [
    ["Adam", "Infrastructure"],
    ["Adam", "Security"],
    ["Noah", "Infrastructure"],
    ["Noah", "Infrastructure"],
  ];
  try {
    act(() => root.render(<>{deliveries.map(([person, role], index) => (
      <AskCard key={index} postedAt={`2026-12-0${index + 1}T15:24:00Z`} canAnswer={false} onAnswer={vi.fn()} block={{
        kind: "ask", status: "answered", answer: "allow", approvalEffectId: String(index),
        text: "Send this email", reviewedEmails: [{ to: [person!], subject: role }],
        detail: `Original message ${index}\nTo: unrelated quoted text\nSubject: unrelated subject`,
      }} />
    ))}</>));
    const cards = [...container.querySelectorAll("details")];
    expect(cards.map(card => card.querySelector("summary")?.textContent)).toEqual(
      deliveries.map(([person, role], index) => `View details · Dec ${index + 1}, ${new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(new Date(`2026-12-0${index + 1}T15:24:00Z`))} · Allowed once · ${person} · ${role}`),
    );
    expect(cards[2]?.dataset.approvalId).toBe("2");
    cards[2]?.querySelector("summary")?.click();
    expect(cards.map(card => card.open)).toEqual([false, false, true, false]);
    expect(cards[2]?.querySelector("pre")?.textContent).toContain("Original message 2");
  } finally {
    act(() => root.unmount());
  }
});

it("closes an expired card even before its run ends, then shows the answer a message gave it", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const actions = [
    { id: "remote", label: "Remote is fine" },
    { id: "onsite", label: "Onsite only" },
  ];
  const render = (block: AskBlock) => {
    // Same rule the transcript uses; the run row may still read waiting for an instant.
    const canAnswer = answerableAskMessageIds({
      run: { id: "run-1", status: "waiting_input" },
      messages: [{ id: "ask-1", runId: "run-1", blocks: [block] }],
    }).includes("ask-1");
    act(() => root.render(<AskCard block={block} canAnswer={canAnswer} onAnswer={vi.fn()} />));
  };
  try {
    render({ kind: "ask", text: "Remote or onsite?", status: "expired", actions });
    expect(container.textContent).toContain("No longer active");
    expect(container.querySelectorAll("button")).toHaveLength(0);

    render({ kind: "ask", text: "Send first email", status: "expired", actions, approvalEffectId: "send", detail: "Ada <ada@example.test>\nOriginal subject and body" });
    const original = container.querySelector("details")!;
    expect(original.querySelector("summary")?.textContent).toBe("View details · No longer active · Send first email");
    expect(original.querySelector("pre")?.textContent).toBe("Ada <ada@example.test>\nOriginal subject and body");
    expect(container.querySelectorAll("button")).toHaveLength(0);

    render({
      kind: "ask",
      text: "Remote or onsite?",
      status: "answered",
      answer: "onsite",
      actions,
    });
    expect(container.textContent).toContain("Answered: Onsite only");
    expect(container.textContent).not.toContain("No longer active");
  } finally {
    act(() => root.unmount());
  }
});

it("submits every picked option plus typed text on a multi-select question", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const answer = vi.fn().mockResolvedValue(undefined);
  const block: AskBlock = {
    kind: "ask",
    text: "Which experience counts?",
    status: "pending",
    multiple: true,
    actions: [
      { id: "choice-1", label: "LLM agent projects" },
      { id: "choice-2", label: "Production agents" },
      { id: "choice-3", label: "Coursework" },
    ],
  };
  try {
    act(() => root.render(<AskCard block={block} canAnswer onAnswer={answer} />));
    const send = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Send answer")!;
    expect(send().disabled).toBe(true);
    const boxes = [...container.querySelectorAll<HTMLElement>('[role="checkbox"]')];
    expect(boxes).toHaveLength(3);
    act(() => boxes[2]!.click());
    act(() => boxes[0]!.click());
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "open source counts too",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => send().click());
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      "LLM agent projects; Coursework; open source counts too",
      undefined,
    );
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it.each(["Create address", "Use this address"])(
  "keeps sender %s consent distinct from creating a space or completing provisioning",
  async (label) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const block: AskBlock = {
      kind: "ask",
      text: "Create this sending address?",
      detail: "Example Recruiting <team@sender.example>",
      status: "pending",
      approvalEffectId: "sender-confirmation",
      actions: [
        { id: "allow", label, outcome: "created" },
        { id: "deny", label: "Change the address", outcome: "cancelled" },
      ],
    };
    try {
      await act(async () => root.render(<AskCard block={block} canAnswer onAnswer={vi.fn()} />));
      expect(
        [...container.querySelectorAll("button")].map((button) => button.textContent),
      ).toContain(label);
      expect(container.textContent).not.toContain("Create space");
      await act(async () =>
        root.render(
          <AskCard
            block={{ ...block, status: "answered", answer: "allow" }}
            canAnswer={false}
            onAnswer={vi.fn()}
          />,
        ),
      );
      expect(container.textContent).toContain("Address confirmed");
      expect(container.textContent).not.toContain("Created");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  },
);

it("shows a card's extra inputs in place of the typed answer while it waits", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const block: AskBlock = {
    kind: "ask",
    text: "What's next?",
    status: "pending",
    actions: [{ id: "choice-1", label: "Find 150 similar people" }],
  };
  try {
    act(() =>
      root.render(<AskCard block={block} canAnswer onAnswer={vi.fn()} panel={<p>votes</p>} />),
    );
    expect(container.textContent).toContain("votes");
    expect(container.textContent).toContain("Find 150 similar people");
    expect(container.querySelector('textarea[aria-label="Answer"]')).toBeNull();

    act(() =>
      root.render(
        <AskCard
          block={{ ...block, status: "answered", answer: "choice-1" }}
          canAnswer={false}
          onAnswer={vi.fn()}
          panel={<p>votes</p>}
        />,
      ),
    );
    expect(container.textContent).not.toContain("votes");
  } finally {
    act(() => root.unmount());
  }
});

it("shows the suggested answer gray in the empty answer box and fills it with Tab", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const block: AskBlock = {
    kind: "ask",
    text: "Remote or onsite?",
    status: "pending",
    actions: [{ id: "remote", label: "Remote is fine" }],
  };
  try {
    act(() =>
      root.render(
        <AskCard block={block} canAnswer onAnswer={vi.fn()} suggestion="Hybrid in NYC" />,
      ),
    );
    const box = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer"]')!;
    expect(box.placeholder).toBe("Hybrid in NYC");
    act(() => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(box.value).toBe("Hybrid in NYC");
  } finally {
    act(() => root.unmount());
  }
});

it("names a described choice by its label and describes it with its description", () => {
  // Stage walk 12-15: the description inside the button became part of its name, so pressing
  // the choice by its label ("Count only once confirmed") found no button.
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const block: AskBlock = {
    kind: "ask",
    text: "Which requirement should change?",
    status: "pending",
    actions: [
      { id: "choice-1", label: "Widen NYC to the metro area", description: "12 people fail only this" },
      { id: "choice-2", label: "Keep all three" },
    ],
  };
  try {
    act(() => root.render(<AskCard block={block} canAnswer onAnswer={vi.fn()} />));
    const choice = container.querySelector<HTMLButtonElement>('button[aria-label="Widen NYC to the metro area"]')!;
    expect(choice).not.toBeNull();
    const described = document.getElementById(choice.getAttribute("aria-describedby")!);
    expect(described?.textContent).toBe("12 people fail only this");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("fills by touch without answering and keeps option clicks bound to the original id", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  const block: AskBlock = {
    kind: "ask",
    text: "Which area?",
    status: "pending",
    actions: [{ id: "choice-1", label: "Widen the area" }],
  };
  try {
    act(() =>
      root.render(
        <AskCard block={block} canAnswer onAnswer={onAnswer} suggestion="Include Vancouver" />,
      ),
    );
    const box = container.querySelector("textarea")!;
    const fill = container.querySelector<HTMLButtonElement>("button[aria-keyshortcuts]")!;
    act(() => fill.click());
    expect(box.value).toBe("Include Vancouver");
    expect(document.activeElement).toBe(box);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(container.querySelector("button[aria-keyshortcuts]")).toBeNull();
    const option = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Widen the area",
    )!;
    await act(async () => option.click());
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer.mock.calls[0]?.[0]).toBe("choice-1");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("protects composition and ordinary focus traversal while a suggestion is visible", () => {
  const rootNode = document.createElement("div");
  const root = createRoot(rootNode);
  const onAnswer = vi.fn();
  try {
    act(() =>
      root.render(
        <AskCard
          block={{ kind: "ask", text: "Where?", status: "pending" }}
          canAnswer
          onAnswer={onAnswer}
          suggestion="Vancouver"
        />,
      ),
    );
    const box = rootNode.querySelector("textarea")!;
    const press = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      act(() => {
        box.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    expect(press(" ", { isComposing: true })).toBe(false);
    expect(press("Tab", { keyCode: 229 })).toBe(false);
    expect(press("Tab", { shiftKey: true })).toBe(false);
    expect(press(" ", { ctrlKey: true })).toBe(false);
    expect(press(" ", { repeat: true })).toBe(false);
    expect(box.value).toBe("");
    press("Escape");
    expect(press("Tab")).toBe(false);
    expect(press(" ")).toBe(false);
    expect(box.value).toBe("");
    expect(onAnswer).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  ["Tab", "tab"],
  [" ", "space"],
  ["click", "button"],
] as const)(
  "records the first successful %s fill without sending draft text",
  async (key, method) => {
    const { DraftFeedbackContext, createDraftFeedback } = await import("./DraftSuggestion");
    const report = vi.fn().mockRejectedValue(new Error("offline"));
    const feedback = createDraftFeedback("m1", "question", report);
    const node = document.createElement("div");
    document.body.append(node);
    const root = createRoot(node);
    const onAnswer = vi.fn();
    const render = (id: string) => (
      <DraftFeedbackContext.Provider value={feedback}>
        <AskCard
          key={id}
          block={{ kind: "ask", text: "Which area?", status: "pending" }}
          canAnswer
          onAnswer={onAnswer}
          suggestion="Include Vancouver"
        />
      </DraftFeedbackContext.Provider>
    );
    try {
      act(() => root.render(render("first")));
      const box = node.querySelector("textarea")!;
      const press = (options: KeyboardEventInit) =>
        act(() => {
          box.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Tab", bubbles: true, ...options }),
          );
        });
      press({ isComposing: true });
      press({ repeat: true });
      press({ shiftKey: true });
      expect(report).not.toHaveBeenCalled();
      if (key === "click") {
        act(() => node.querySelector<HTMLButtonElement>("button[aria-keyshortcuts]")!.click());
      } else {
        press({ key });
      }
      expect(box.value).toBe("Include Vancouver");
      // The same message can also expose the same draft in the bottom composer.
      feedback("composer");
      feedback("composer", "tab");
      expect(report.mock.calls).toEqual([
        [{ messageId: "m1", source: "question", action: "shown", field: "card" }],
        [{ messageId: "m1", source: "question", action: "accepted", field: "card", method }],
      ]);
      expect(onAnswer).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      node.remove();
    }
  },
);
