import { useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

const waiting = (message: ThreadMessage) =>
  message.blocks.some((block) => block.kind === "ask" && block.status === "pending");

/**
 * Questions one turn left open together, as a stack of pages: one question shows at a time and
 * answering it turns to the next one still waiting (Claude apps' multi-question card). Each page
 * is the question's own card, answered through its own card path.
 */
export function QuestionStack({
  messages,
  renderPage,
}: {
  messages: ThreadMessage[];
  renderPage: (message: ThreadMessage) => ReactNode;
}) {
  const { t } = useLingui();
  const [chosenId, setChosenId] = useState<string | null>(null);
  const chosenIndex = chosenId ? messages.findIndex((message) => message.id === chosenId) : -1;
  const index = chosenIndex >= 0 ? chosenIndex : Math.max(0, messages.findIndex(waiting));
  const current = messages[index]!;
  // Answering the page shown turns to the next question still waiting, as the Claude apps do.
  const shownWaiting = waiting(current);
  const shown = useRef({ id: current.id, waiting: shownWaiting });
  useEffect(() => {
    const answeredHere = shown.current.id === current.id && shown.current.waiting && !shownWaiting;
    shown.current = { id: current.id, waiting: shownWaiting };
    if (!answeredHere) return;
    const next = messages.findIndex((message, at) => at > index && waiting(message));
    const target = messages[next >= 0 ? next : messages.findIndex(waiting)];
    if (target) setChosenId(target.id);
  }, [current.id, shownWaiting, index, messages]);
  const turnTo = (next: number) => {
    const message = messages[next];
    if (message) setChosenId(message.id);
  };
  const behind = Math.min(2, messages.length - 1 - index);
  return (
    <section
      data-testid="question-stack"
      aria-label={t`Questions`}
      className="relative flex flex-col gap-1.5 self-start pb-[calc(var(--stack-behind)*6px)]"
      style={{ ["--stack-behind" as string]: behind }}
    >
      <div className="flex items-center gap-1 ps-1 text-xs text-muted-foreground">
        <span className="tabular-nums" aria-live="polite">
          {t`Question ${index + 1} of ${messages.length}`}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Previous question`}
          disabled={index === 0}
          onClick={() => turnTo(index - 1)}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Next question`}
          disabled={index === messages.length - 1}
          onClick={() => turnTo(index + 1)}
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </Button>
      </div>
      <div className="relative">
        {Array.from({ length: behind }, (_, layer) => (
          <div
            key={layer}
            aria-hidden="true"
            className={cn(
              "absolute inset-x-0 top-0 h-full rounded-[20px] border border-border bg-card",
              layer === 0
                ? "translate-y-1.5 scale-x-[0.97] opacity-80"
                : "translate-y-3 scale-x-[0.94] opacity-60",
            )}
            style={{ zIndex: -1 - layer }}
          />
        ))}
        <div key={current.id} className="relative">
          {renderPage(current)}
        </div>
      </div>
    </section>
  );
}
