import { useEffect } from "react";

/**
 * Asks the browser to confirm leaving or reloading the page while `dirty` holds typed text that
 * is not saved yet (the standard `beforeunload` prompt; browsers show their own wording).
 * https://developer.mozilla.org/docs/Web/API/Window/beforeunload_event
 */
export function useUnsavedChangesWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}
