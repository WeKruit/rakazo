// Must run before any module that builds a zod schema.
import "./lib/zod-jitless";
import { StrictMode, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { App, preloadFirstPage, usesSession } from "./App";
import { I18nBootstrap } from "./components/I18nBootstrap";
import { PlatformDesktopUpdates } from "./components/PlatformDesktopUpdates";
import { UnsavedChangesGuard } from "./components/UnsavedChangesGuard";
import { applyUiDirection } from "./lib/apply-ui-direction";
import { authClient } from "./lib/auth";
import { installClientErrorReporting } from "./lib/client-errors";
import { markAfterPaint, markOnce } from "./lib/performance";
import { installPreloadRecovery } from "./lib/preload-recovery";
import { applyUiAppearance, watchSystemAppearance } from "./lib/ui-appearance";
import { resolveUiLocale } from "./lib/ui-locale";
import "./styles.css";

markOnce("rk:renderer:module-evaluated");
installPreloadRecovery();
installClientErrorReporting();
applyUiDirection(resolveUiLocale());
applyUiAppearance();
// The page module, translations and session load together rather than one after another.
preloadFirstPage(window.location.pathname);

function SessionWarmup() {
  authClient.useSession();
  return null;
}

function PerformanceProbe() {
  useLayoutEffect(() => {
    markOnce("rk:renderer:first-react-commit");
    markAfterPaint("rk:renderer:first-react-painted");
  }, []);
  return null;
}

function AppearanceSync() {
  useEffect(() => watchSystemAppearance(), []);
  return null;
}

// A data router, so an editor holding unsaved text can hold an in-app navigation (useBlocker).
// The app still declares its pages with <Routes> under this one catch-all route.
const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <>
        <UnsavedChangesGuard />
        <PlatformDesktopUpdates>
          <App />
        </PlatformDesktopUpdates>
      </>
    ),
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PerformanceProbe />
    <AppearanceSync />
    {usesSession(window.location.pathname) ? <SessionWarmup /> : null}
    <I18nBootstrap>
      {/* Router state updates must not be transitions: under sustained urgent
          updates (SSE churn while a run streams) a pending navigation is
          preempted indefinitely — useSearchParams/useParams then keep serving
          the stale location, so deep links (?m=) and thread switches never
          land while the URL already moved. */}
      <RouterProvider router={router} useTransitions={false} />
    </I18nBootstrap>
  </StrictMode>,
);
