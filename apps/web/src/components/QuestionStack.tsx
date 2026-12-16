import { useLingui } from "@lingui/react/macro";
import type { AskAnswer, ThreadMessage } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";

type Answer = (message: ThreadMessage, answer: AskAnswer, username?: string) => Promise<void>;
type Pick = { answer: AskAnswer; username?: string };

const ask = (message: ThreadMessage) => message.blocks.find((block) => block.kind === "ask");
const waiting = (message: ThreadMessage) => ask(message)?.status === "pending";

/** What a pick reads as on its page: the option's label, or the words typed. */
function pickLabel(message: ThreadMessage, answer: AskAnswer): string {
  if (typeof answer !== "string") return "";
  const block = ask(message);
  const actions = block?.kind === "ask" ? (block.actions ?? []) : [];
  return actions.find((action) => action.id === answer)?.label ?? answer;
}

/**
 * Questions one turn left open together, as a stack of pages (the Claude apps' multi-question
 * card, Claude Agent SDK AskUserQuestion with several questions): one question shows at a time,
 * a pick turns to the next page, and the picks are sent together once every question has one,
 * each through its own card's answer path, in order.
 */
export function QuestionStack({
  messages,
  onAnswer,
  renderPage,
}: {
  messages: ThreadMessage[];
  onAnswer: Answer;
  renderPage: (message: ThreadMessage, answer: Answer) => ReactNode;
}) {
  const { t } = useLingui();
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const open = (message: ThreadMessage) => waiting(message) && !picks[message.id];
  const chosenIndex = chosenId ? messages.findIndex((message) => message.id === chosenId) : -1;
  const index = chosenIndex >= 0 ? chosenIndex : Math.max(0, messages.findIndex(open));
  const current = messages[index]!;
  const sendAll = async (all: Record<string, Pick>) => {
    setSending(true);
    try {
      for (const message of messages) {
        const pick = all[message.id];
        if (pick && waiting(message)) await onAnswer(message, pick.answer, pick.username);
      }
    } finally {
      setSending(false);
    }
  };
  const answerPage: Answer = async (message, answer, username) => {
    const next = { ...picks, [message.id]: { answer, ...(username ? { username } : {}) } };
    setPicks(next);
    const later = messages.findIndex(
      (page, at) => at > messages.indexOf(message) && waiting(page) && !next[page.id],
    );
    const anyOpen = messages.findIndex((page) => waiting(page) && !next[page.id]);
    if (anyOpen < 0) {
      setChosenId(null);
      await sendAll(next);
      return;
    }
    setChosenId(messages[later >= 0 ? later : anyOpen]!.id);
  };
  const pick = picks[current.id];
  const picked = pick ? pickLabel(current, pick.answer) : "";
  const page = index + 1;
  const total = messages.length;
  const behind = Math.min(2, messages.length - 1 - index);
  return (
    <section
      data-testid="question-stack"
      data-question-ids={messages.map((message) => message.id).join(" ")}
      data-open-ids={messages
        .filter(open)
        .map((message) => message.id)
        .join(" ")}
      aria-label={t`Questions`}
      aria-busy={sending || undefined}
      className="relative flex flex-col gap-1.5 self-start"
    >
      <div className="flex items-center gap-1 ps-1 text-xs text-muted-foreground">
        <span className="tabular-nums" aria-live="polite">
          {t`Question ${page} of ${total}`}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Previous question`}
          disabled={index === 0}
          onClick={() => setChosenId(messages[index - 1]!.id)}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Next question`}
          disabled={index === messages.length - 1}
          onClick={() => setChosenId(messages[index + 1]!.id)}
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </Button>
      </div>
      <div className="relative" style={{ paddingBottom: behind * 6 }}>
        {Array.from({ length: behind }, (_, layer) => (
          <div
            key={layer}
            aria-hidden="true"
            className={cn(
              "absolute inset-x-0 top-0 rounded-[20px] border border-border bg-card",
              layer === 0 ? "scale-x-[0.97] opacity-80" : "scale-x-[0.94] opacity-60",
            )}
            style={{ zIndex: -1 - layer, bottom: (behind - 1 - layer) * 6, top: (layer + 1) * 6 }}
          />
        ))}
        <div key={current.id} data-page-id={current.id} className="relative">
          {pick && waiting(current) ? (
            <div className="rounded-[20px] border border-border bg-card px-5 py-4 text-sm">
              <p className="font-medium text-foreground" dir="auto">
                {ask(current)?.text}
              </p>
              <p className="mt-2 text-muted-foreground" dir="auto">
                {t`Your pick: ${picked}`}
              </p>
              <Button
                variant="ghost"
                size="sm"
                className="mt-1 -ms-2"
                disabled={sending}
                onClick={() =>
                  setPicks(
                    Object.fromEntries(Object.entries(picks).filter(([id]) => id !== current.id)),
                  )
                }
              >
                {t`Change`}
              </Button>
            </div>
          ) : (
            renderPage(current, answerPage)
          )}
        </div>
      </div>
    </section>
  );
}
