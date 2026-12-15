import { Trans } from "@lingui/react/macro";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
} from "@rakazo/ui-web";
import { useEffect, useSyncExternalStore } from "react";
import type { Location } from "react-router-dom";
import { useBlocker } from "react-router-dom";
import { unsavedChanges } from "../lib/unsaved-changes";

const view = (location: Location) => new URLSearchParams(location.search).get("view");

/**
 * Asks before typed, unsaved text is lost: the browser's own prompt on reload or close
 * (https://developer.mozilla.org/docs/Web/API/Window/beforeunload_event), and React Router's
 * blocker for an in-app move to another page or view (https://reactrouter.com/api/hooks/useBlocker).
 * Filters and panels within the same view do not ask.
 */
export function UnsavedChangesGuard() {
  const dirty = useSyncExternalStore(unsavedChanges.subscribe, unsavedChanges.getSnapshot);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty &&
      (currentLocation.pathname !== nextLocation.pathname ||
        view(currentLocation) !== view(nextLocation)),
  );
  return (
    <AlertDialog
      open={blocker.state === "blocked"}
      onOpenChange={(open) => {
        if (!open && blocker.state === "blocked") blocker.reset();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>
          <Trans>Your unsaved changes will be lost.</Trans>
        </AlertDialogTitle>
        <div className="flex justify-end gap-2">
          <AlertDialogCancel>
            <Trans>Back to edit</Trans>
          </AlertDialogCancel>
          <AlertDialogAction onClick={() => blocker.proceed?.()}>
            <Trans>Exit</Trans>
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
