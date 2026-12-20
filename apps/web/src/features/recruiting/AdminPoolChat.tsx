import { Trans, useLingui } from "@lingui/react/macro";
import type { AdminPoolFilters } from "@rakazo/contracts";
import { RECRUITING_GLOBAL_AGENT_NAME } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { ArrowUp, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Shimmer } from "../../shared/components/ai/primitives";
import { rpc } from "../../shared/rpc";

type Turn = { message: string; applied: AdminPoolFilters };

/** Lives for one staff directory visit. Only visible filters carry meaning across turns. */
export function AdminPoolChat({
  filters,
  scope,
  total,
  onApply,
}: {
  filters: AdminPoolFilters;
  scope?: string;
  total?: number;
  onApply: (next: AdminPoolFilters) => void;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const filterKey = JSON.stringify(filters);
  // Editing a filter manually wins over an earlier question, even if the model replies late.
  useEffect(() => {
    setPending(false);
    setError("");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [filterKey]);

  async function ask() {
    const message = draft.trim();
    if (!message || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError("");
    try {
      const answer = await rpc.admin.createPoolQuery(
        { message, filters },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (answer.kind === "unsupported") {
        setError(
          t`I can only search saved profiles. Try a job title, skill, company, school or location.`,
        );
        return;
      }
      setTurns((previous) => [...previous, { message, applied: answer.filters }]);
      setDraft("");
      onApply(answer.filters);
    } catch {
      if (!controller.signal.aborted)
        setError(
          t`Kruit could not apply that search. Your filters are unchanged. Try again or use Filter.`,
        );
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return (
    <section
      aria-label={t`Kruit · Read-only`}
      className="rounded-xl border border-border bg-muted/30 p-3 lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:items-center lg:gap-x-4"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm lg:mb-0 lg:max-w-sm">
        <img src="/wekruit-logo.png" alt="" className="size-5" />
        <strong className="font-semibold">{RECRUITING_GLOBAL_AGENT_NAME}</strong>
        <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
          <Trans>Read-only</Trans>
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={scope}>
          {scope ?? <Trans>All saved profiles</Trans>}
          {turns.length && total !== undefined ? (
            <span className="ml-2 text-foreground tabular-nums">
              <Trans>{total} matches</Trans>
            </span>
          ) : null}
        </span>
        {turns.length || pending || draft ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              request.current?.abort();
              request.current = null;
              setTurns([]);
              setPending(false);
              setError("");
              setDraft("");
              onApply({});
            }}
          >
            <RotateCcw size={14} aria-hidden />
            <Trans>New session</Trans>
          </Button>
        ) : null}
      </div>
      {turns.length ? (
        <div className="mb-2 flex max-w-full gap-2 overflow-x-auto lg:col-span-2 lg:row-start-2 lg:mt-2 lg:mb-0">
          {[...turns].reverse().map(({ message, applied }, index) => (
            <Button
              key={turns.length - index}
              variant="outline"
              size="sm"
              className="max-w-64 shrink-0"
              title={message}
              onClick={() => onApply(applied)}
            >
              <span className="truncate">{message}</span>
            </Button>
          ))}
        </div>
      ) : null}
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void ask();
        }}
      >
        <Input
          aria-label={t`Ask Kruit`}
          placeholder={turns.length ? t`Refine these results…` : t`Ask Kruit to find people…`}
          autoComplete="off"
          value={draft}
          maxLength={1500}
          onChange={(event) => setDraft(event.target.value)}
          readOnly={pending}
          className="min-w-0 flex-1 bg-background"
        />
        <Button
          type="submit"
          size="icon"
          disabled={pending || !draft.trim()}
          aria-label={t`Search with Kruit`}
        >
          <ArrowUp size={16} aria-hidden />
        </Button>
      </form>
      <p className="mt-2 text-xs text-muted-foreground lg:col-span-2" role="status">
        {pending ? (
          <Shimmer>
            <Trans>Reading your request…</Trans>
          </Shimmer>
        ) : (
          error || (
            <Trans>
              Only your question and filters go to the model. Leave People to clear this session.
            </Trans>
          )
        )}
      </p>
    </section>
  );
}
