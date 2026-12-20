import type { WorkEstimate } from "@rakazo/core";
import { createContext } from "react";
import { useKeyedRead } from "../features/recruiting/shared";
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
  const key = target ? ("botId" in target ? `b:${target.botId}` : `g:${target.groupId}`) : null;
  // The shared keyed read: the conversation names the estimate, its live updates revalidate it.
  const estimateRead = useKeyedRead(
    key && `work-estimate:${key}`,
    (signal?: AbortSignal) => read(target!, signal ?? new AbortController().signal),
    {},
    refreshSignal,
  );
  const estimate = (target && estimateRead.data) || null;
  /** The recruiter's choice for a search still running; the server returns the updated work. */
  const chooseLongSearch = async (choice: "email" | "wait", remember: boolean) => {
    if (!target) return;
    const next = await rpc.recruiting.chooseLongSearch({ ...target, choice, remember });
    estimateRead.set(next);
  };
  return { estimate, chooseLongSearch };
}

/** Lets the work row under a long search offer the recruiter an email when it finishes. */
export const LongSearchChoiceContext = createContext<
  ((choice: "email" | "wait", remember: boolean) => Promise<void>) | null
>(null);
