import { rpc } from "./rpc";

type Kind = "render" | "error" | "unhandledrejection";

/** A page that crashes in a loop must not flood the log. */
const MAX_REPORTS = 20;
const seen = new Set<string>();

const text = (value: string | undefined, max: number) =>
  value === undefined ? undefined : value.slice(0, max);

/** Failures the app already handles or the browser makes on its own; not crashes. */
function expected(error: unknown) {
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  )
    return true;
  return error instanceof Error && error.message.startsWith("ResizeObserver loop");
}

/**
 * Sends one browser crash to the server log (Sentry-style capture through our own endpoint), once
 * per distinct error per page load. Reporting never throws: a failed report is dropped.
 */
export function reportClientError(kind: Kind, error: unknown, componentStack?: string) {
  if (expected(error) || seen.size >= MAX_REPORTS) return;
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "Unknown error");
  const stack = error instanceof Error ? error.stack : undefined;
  const key = `${kind}\n${message}\n${stack?.split("\n", 2)[1] ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  void rpc
    .reportClientError({
      kind,
      message: text(message, 1_000)!,
      stack: text(stack, 8_000),
      componentStack: text(componentStack, 8_000),
      path: window.location.pathname.slice(0, 500),
    })
    .catch(() => undefined);
}

/** Uncaught errors and unhandled promise rejections anywhere on the page. */
export function installClientErrorReporting(target: Window = window) {
  const onError = (event: ErrorEvent) => reportClientError("error", event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) =>
    reportClientError("unhandledrejection", event.reason);
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}

/** For tests: forget which errors this page already sent. */
export function resetClientErrorReports() {
  seen.clear();
}
