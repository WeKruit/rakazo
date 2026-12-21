import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import type { ComposerMention } from "@rakazo/core";
import { act, createRef, type ComponentProps, type ReactNode } from "react";
import { vi } from "vitest";
import type { Composer } from "./Composer";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
    Plural: ({
      _1,
      one,
      other,
      value,
    }: {
      _1?: string;
      one?: string;
      other: string;
      value: number;
    }) => (value === 1 ? (_1 ?? one ?? other) : other).replace("#", String(value)),
  };
});

export const bob: ComposerMention = { kind: "bot", id: "bot-2", name: "Bob" };
export const summarize: AgentSkillCatalogEntry = {
  id: "skill-1",
  name: "summarize",
  roleScope: { kind: "all" },
  enabled: true,
  revision: 1,
  description: "Summarize a document",
  source: "user",
  readOnly: false,
};

export function composerInput(
  onSend: ComponentProps<typeof Composer>["onSend"],
  overrides: Partial<ComponentProps<typeof Composer>> = {},
): ComponentProps<typeof Composer> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // Reduced motion skips the chip-row resize animation, which jsdom cannot run.
  window.matchMedia ??= () =>
    ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }) as unknown as MediaQueryList;
  return {
    artifactTarget: { botId: "bot-1" },
    activeName: "Ada",
    running: false,
    pendingAttachments: [],
    attachmentNotice: [],
    onRemoveSkippedAttachment: vi.fn(),
    sendError: null,
    runError: null,
    runErrorId: null,
    onRunErrorPresented: () => {},
    onDismissError: () => {},
    sending: false,
    fileInputRef: createRef(),
    onAttachmentPick: () => true,
    onRemoveAttachment: () => {},
    onSend,
    onStop: async () => {},
    draftKey: "bot:bot-1",
    enterToSend: true,
    mentionTargets: [bob],
    agentSkills: [summarize],
    ...overrides,
  };
}

export function pickAttachment(container: HTMLElement | null) {
  const input = container?.querySelector<HTMLInputElement>(
    'input[type="file"]:not([data-testid="import-candidates"])',
  );
  if (!input) throw new Error("attachment input not found");
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [new File(["notes"], "notes.txt", { type: "text/plain" })],
  });
  act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
}

export function type(textarea: HTMLTextAreaElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  act(() => {
    setValue?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function pressEnter(textarea: HTMLTextAreaElement) {
  act(() => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}
