import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/**
 * Motion primitives on browser standards: the View Transitions API for shared elements between
 * screens, CSS animations (.rk-stagger in styles.css, tw-animate-css) for staggered entry, and requestAnimationFrame for
 * count-up numbers. Everything is off when the user asks for reduced motion or the browser lacks
 * the API, and none of it waits for anything before data is shown.
 */

export const STAGGER_MS = 60;
/** Name shared by a role's title wherever it is the element that opens or heads the role. */
export const ROLE_TITLE_TRANSITION = "role-title";
/** Name shared by a role's funnel numbers in a list row and on its page. */
export const ROLE_FUNNEL_TRANSITION = "role-funnel";

export function prefersReducedMotion() {
  return (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> };
};

type Named = ReadonlyArray<readonly [Element | null | undefined, string]>;

/**
 * Runs a screen change as a view transition. `from` names elements on the old screen only;
 * `to`, read after the change, names elements on the new screen only, for the length of the
 * transition. An element named on both sides moves and resizes from one into the other.
 * Elements that keep a name in their own style need no entry here.
 */
export function transitionTo(update: () => void, named: { from?: Named; to?: () => Named } = {}) {
  const doc = document as ViewTransitionDocument;
  if (!doc.startViewTransition || prefersReducedMotion()) {
    update();
    return;
  }
  const name = (pairs: Named, on: boolean) => {
    for (const [element, value] of pairs)
      if (element instanceof HTMLElement) element.style.viewTransitionName = on ? value : "";
  };
  const from = named.from ?? [];
  let to: Named = [];
  name(from, true);
  const transition = doc.startViewTransition(() => {
    name(from, false);
    flushSync(update);
    to = named.to?.() ?? [];
    name(to, true);
  });
  void transition.finished.finally(() => name(to, false));
}

/** Entry animation for one item that joins a list; its delay comes from the caller. */
export const ARRIVAL_CLASS =
  "motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2 motion-safe:duration-300 fill-mode-backwards";

/**
 * Counts from 0 up to `value` once, the first time a value is known; later changes jump straight
 * to the new number so live updates never replay the count.
 */
export function useCountUp(value: number | null | undefined, { delay = 0, duration = 700 } = {}) {
  const [shown, setShown] = useState(() =>
    value === null || value === undefined || prefersReducedMotion() ? value : 0,
  );
  const played = useRef(false);
  useEffect(() => {
    if (value === null || value === undefined) {
      setShown(value);
      return;
    }
    if (played.current || prefersReducedMotion() || value === 0) {
      played.current = true;
      setShown(value);
      return;
    }
    played.current = true;
    let frame = 0;
    const start = performance.now() + delay;
    let finished = false;
    const tick = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - start) / duration));
      setShown(Math.round(value * (1 - (1 - progress) ** 3)));
      if (progress < 1) frame = requestAnimationFrame(tick);
      else finished = true;
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      // An interrupted count (remount, or a new value mid-count) plays again from 0.
      if (!finished) played.current = false;
    };
  }, [value, delay, duration]);
  return shown;
}

/** A number that counts up from 0 when it first appears; `null` shows a dash. */
export function CountUp({
  value,
  prefix = "",
  delay,
}: {
  value: number | null | undefined;
  prefix?: string;
  delay?: number;
}) {
  const shown = useCountUp(value, { delay });
  return <>{shown === null || shown === undefined ? "—" : `${prefix}${shown}`}</>;
}
