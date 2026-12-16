import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import type { KeyboardEvent, RefObject } from "react";
import { useState } from "react";

/** Both entry points just edit the local draft. Only the existing send controls submit it. */
export function useDraftSuggestion(
  suggestion: string | null | undefined,
  scope: string | undefined,
  input: RefObject<HTMLTextAreaElement | null>,
  onFill: (value: string) => void,
) {
  const { t } = useLingui();
  const [dismissed, setDismissed] = useState<{ scope: string | undefined; text: string }>();
  const text =
    dismissed && dismissed.scope === scope && dismissed.text === suggestion
      ? undefined
      : suggestion || undefined;

  function fill() {
    const field = input.current;
    if (!text || !field || field.disabled || field.value !== "") return;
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
    fill();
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
      onClick={fill}
    >
      {t`Fill draft`}
      <kbd
        aria-hidden="true"
        className="hidden rounded border px-1 text-xs sm:inline"
      >{t`Tab`}</kbd>
      <kbd
        aria-hidden="true"
        className="hidden rounded border px-1 text-xs sm:inline"
      >{t`Space`}</kbd>
    </Button>
  ) : null;
  return { text, handleKey, button };
}
