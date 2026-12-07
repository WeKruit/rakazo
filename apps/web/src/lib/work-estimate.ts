import type { WorkEstimate } from "@rakazo/core";
import { createContext, useEffect, useState } from "react";
import { rpc } from "./rpc";

type Target = { botId: string } | { groupId: string };
type Reader = (target: Target, signal: AbortSignal) => Promise<WorkEstimate | null>;

const defaultReader: Reader = (target, signal) => rpc.recruiting.workEstimate(target, { signal });

/**
 * The big search or contact lookup this conversation is waiting on, from the server's estimate.
 * Read again when the conversation's live updates change its runs or its Results; the work's end
 * arrives the same way, so nothing is read on a timer.
 */
export function useWorkEstimate(options: {
  target: Target | undefined;
  /** Changes whenever runs start or end, or Results grow. */
  refreshSignal: unknown;
  read?: Reader;
}) {
  const { target, refreshSignal } = options;
  const read = options.read ?? defaultReader;
  const [result, setResult] = useState<{ key: string; estimate: WorkEstimate | null } | null>(null);
  const key = target ? ("botId" in target ? `b:${target.botId}` : `g:${target.groupId}`) : "";

  useEffect(() => {
    if (!target) return;
    const abort = new AbortController();
    Promise.resolve()
      .then(() => read(target, abort.signal))
      .then((next) => {
        if (!abort.signal.aborted) setResult({ key, estimate: next });
      })
      .catch(() => undefined);
    return () => abort.abort();
    // The target object is rebuilt each render; its key names it.
  }, [key, refreshSignal]);

  const estimate = target && result?.key === key ? result.estimate : null;
  /** The recruiter's choice for a search still running; the server returns the updated work. */
  const chooseLongSearch = async (choice: "email" | "wait", remember: boolean) => {
    if (!target) return;
    const next = await rpc.recruiting.chooseLongSearch({ ...target, choice, remember });
    setResult({ key, estimate: next });
  };
  return { estimate, chooseLongSearch };
}

/** Lets the work row under a long search offer the recruiter an email when it finishes. */
export const LongSearchChoiceContext = createContext<
  ((choice: "email" | "wait", remember: boolean) => Promise<void>) | null
>(null);
