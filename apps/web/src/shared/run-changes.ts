import type { ProductEvent } from "@rakazo/contracts";
import { isRunBoundaryEvent } from "@rakazo/core";

type Listener = (botId: string) => void;

const listeners = new Set<Listener>();

/**
 * Thread subscriptions forward a routine firing and each run start or end, so a panel whose data
 * a run changes (a routine's history, a computer's files) reads again then instead of on a timer.
 */
export function publishRunChange(event: Pick<ProductEvent, "type" | "botId">) {
  if (event.type !== "routine.fired" && event.type !== "run.started" && !isRunBoundaryEvent(event))
    return;
  for (const listener of listeners) listener(event.botId);
}

export function subscribeRunChanges(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
