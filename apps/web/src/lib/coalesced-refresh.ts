type VisibilityDocument = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/**
 * Runs at most once per window: the first request runs now, later ones in the window collapse
 * into one run at its end. Requests made while the page is hidden wait until it is visible.
 */
export function createCoalescedRefresh(
  run: () => void,
  options: { windowMs: number; doc?: VisibilityDocument },
) {
  const doc = options.doc ?? (typeof document === "undefined" ? undefined : document);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  let waitingForVisible = false;
  const fire = () => {
    queued = false;
    run();
    timer = setTimeout(() => {
      timer = undefined;
      if (queued) request();
    }, options.windowMs);
  };
  const request = () => {
    if (doc?.hidden) {
      waitingForVisible = true;
      return;
    }
    if (timer) queued = true;
    else fire();
  };
  const onVisibility = () => {
    if (!waitingForVisible || doc?.hidden) return;
    waitingForVisible = false;
    request();
  };
  doc?.addEventListener("visibilitychange", onVisibility);
  return {
    request,
    dispose() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      queued = false;
      waitingForVisible = false;
      doc?.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

/**
 * Runs once writes have gone quiet for `quietMs`, or `maxWaitMs` after the first unanswered
 * request while they keep coming: for reads a stream already delivers row by row, which only need
 * re-reading when a burst settles.
 */
export function createSettledRefresh(run: () => void, options: { quietMs: number; maxWaitMs: number }) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first: number | undefined;
  const fire = () => {
    timer = undefined;
    first = undefined;
    run();
  };
  return {
    request() {
      const now = Date.now();
      first ??= now;
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, Math.min(options.quietMs, first + options.maxWaitMs - now)));
    },
    dispose() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      first = undefined;
    },
  };
}
