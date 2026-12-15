import { useEffect } from "react";

let dirtySources = 0;
const listeners = new Set<() => void>();
function change(by: number) {
  dirtySources += by;
  for (const listener of listeners) listener();
}

/** Whether any open editor holds typed text that is not saved yet. */
export const unsavedChanges = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: () => dirtySources > 0,
};

/**
 * Marks this editor as holding unsaved typed text while `dirty` is true. The app's one
 * `UnsavedChangesGuard` then asks before the page reloads or closes and before an in-app
 * navigation that would close the editor.
 */
export function useUnsavedChangesWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    change(1);
    return () => change(-1);
  }, [dirty]);
}
