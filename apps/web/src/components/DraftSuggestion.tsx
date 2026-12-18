import { useLingui } from "@lingui/react/macro";
import type { DraftFeedback } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import type { KeyboardEvent, RefObject } from "react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

type Field = DraftFeedback["field"];
type Method = Extract<DraftFeedback, { action: "accepted" }>["method"];

/** Share one impression and one positive signal between both fields for a message. */
export function createDraftFeedback(
  messageId: string,
  source: DraftFeedback["source"],
  report: (input: DraftFeedback) => Promise<unknown>,
) {
  let shown = false;
  let accepted = false;
  return (field: Field, method?: Method) => {
    // A fast accept can arrive before the visibility observer runs.
    if (!shown) {
      shown = true;
      void report({ messageId, source, field, action: "shown" }).catch(() => {});
    }
    if (method && !accepted) {
      accepted = true;
      void report({ messageId, source, field, action: "accepted", method }).catch(() => {});
    }
  };
}

export const DraftFeedbackContext = createContext<ReturnType<typeof createDraftFeedback> | null>(
  null,
);

/** Both entry points just edit the local draft. Only the existing send controls submit it. */
export function useDraftSuggestion(
  suggestion: string | null | undefined,
  scope: string | undefined,
  input: RefObject<HTMLTextAreaElement | null>,
  onFill: (value: string) => void,
  surface: Field,
  localFeedback?: ReturnType<typeof createDraftFeedback> | null,
) {
  const { t } = useLingui();
  const [dismissed, setDismissed] = useState<{ scope: string | undefined; text: string }>();
  const text =
    dismissed && dismissed.scope === scope && dismissed.text === suggestion
      ? undefined
      : suggestion || undefined;

  const sharedFeedback = useContext(DraftFeedbackContext);
  const feedback = localFeedback === undefined ? sharedFeedback : localFeedback;
  const pending = useRef<{ method: Method; text: string; feedback: typeof feedback } | null>(null);
  useLayoutEffect(() => {
    const fill = pending.current;
    pending.current = null;
    if (fill && fill.feedback === feedback && input.current?.value === fill.text) {
      feedback?.(surface, fill.method);
    }
  });

  useEffect(() => {
    const field = input.current;
    if (!text || !feedback || !field || typeof IntersectionObserver === "undefined") return;
    let visible = false;
    const show = () => {
      if (
        visible &&
        document.visibilityState === "visible" &&
        !field.disabled &&
        !field.value &&
        field.placeholder === text &&
        !field.closest("[inert], [aria-hidden=true]")
      ) {
        feedback(surface);
      }
    };
    const observer = new IntersectionObserver((entries) => {
      visible = Boolean(entries.at(-1)?.isIntersecting);
      show();
    });
    observer.observe(field);
    document.addEventListener("visibilitychange", show);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", show);
    };
  }, [text, feedback, input, surface]);

  function fill(method: Method) {
    const field = input.current;
    if (!text || !field || field.disabled || field.value !== "") return;
    pending.current = { method, text, feedback };
    onFill(text);
    field.focus();
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      !text ||
      event.currentTarget.value ||
      event.defaultPrevented ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDismissed({ scope, text });
      return true;
    }
    if (event.key !== "Tab" && event.key !== " ") return false;
    event.preventDefault();
    fill(event.key === "Tab" ? "tab" : "space");
    return true;
  }

  const button = text ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="min-h-9 shrink-0 self-start gap-1.5 sm:min-h-7"
      aria-keyshortcuts="Tab Space"
      title={t`Esc to dismiss`}
      onClick={() => fill("button")}
    >
      {t`Fill draft`}
      {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: a kbd is not focusable; the button's aria-keyshortcuts names the keys. */}
      <kbd
        aria-hidden="true"
        className="hidden rounded border px-1 text-xs sm:inline"
      >{t`Tab`}</kbd>
      {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: a kbd is not focusable; the button's aria-keyshortcuts names the keys. */}
      <kbd
        aria-hidden="true"
        className="hidden rounded border px-1 text-xs sm:inline"
      >{t`Space`}</kbd>
    </Button>
  ) : null;
  return { text, handleKey, button };
}
