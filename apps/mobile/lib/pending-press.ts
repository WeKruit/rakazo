import { useEffect, useRef, useState } from "react";

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * One action at a time, like a mutation's `isPending` (and the web `Button`): while the promise
 * a press returns is running, `pending` is true and further presses are dropped, including a
 * second press in the same frame.
 */
export function usePendingPress<Args extends unknown[]>(
  onPress: ((...args: Args) => unknown) | null | undefined,
) {
  const running = useRef(false);
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const press = onPress
    ? (...args: Args) => {
        if (running.current) return;
        const result = onPress(...args);
        if (!isPromiseLike(result)) return;
        running.current = true;
        setPending(true);
        const settle = () => {
          running.current = false;
          if (mounted.current) setPending(false);
        };
        result.then(settle, settle);
      }
    : undefined;
  return { pending, onPress: press };
}
