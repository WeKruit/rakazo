import { Trans } from "@lingui/react/macro";
import { Button, Skeleton } from "@rakazo/ui-web";
import type { ComponentType, ErrorInfo, ReactNode } from "react";
import { Component, lazy, Suspense } from "react";
import { reportClientError } from "../lib/client-errors";

type ErrorBoundaryProps = {
  children: ReactNode;
  fallback: ReactNode;
};

/** Keeps a render failure (or a lazy chunk that failed to load) inside its subtree. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    reportClientError("render", error, info.componentStack ?? undefined);
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * Inline fallback for a lazily loaded section inside an otherwise working panel. Browsers keep a
 * failed module import for the page's lifetime, so the way out is a refresh.
 */
export function SectionLoadFailed() {
  return (
    <div role="alert" className="flex items-center gap-2 px-2.5 pb-2 text-[13px] text-destructive">
      <Trans>Could not load</Trans>
      <Button
        variant="link"
        size="sm"
        className="h-auto p-0"
        onClick={() => window.location.reload()}
      >
        <Trans>Refresh</Trans>
      </Button>
    </div>
  );
}

/** A panel keeps its own loading/error boundary so a cold chunk cannot blank the shell. */
export function lazyPanel<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  pending?: (props: Props) => ReactNode,
) {
  const Panel = lazy(() => load().then((component) => ({ default: component })));
  return function LazyPanel(props: Props) {
    return (
      <ErrorBoundary fallback={<SectionLoadFailed />}>
        <Suspense
          fallback={
            pending?.(props) ?? (
              <div aria-busy="true" className="space-y-3 p-4">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-24 w-full" />
              </div>
            )
          }
        >
          <Panel {...props} />
        </Suspense>
      </ErrorBoundary>
    );
  };
}
