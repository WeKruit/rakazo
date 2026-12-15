/** Per-thread composer draft persistence (survives tab reloads and discards). */

import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

export const COMPOSER_DRAFT_STORAGE_PREFIX = "rakazo.composerDraft.";

type ComposerDraftSubmission = { text: string };
const pendingSubmissions = new Map<string, ComposerDraftSubmission>();
const acceptedListeners = new Map<string, Set<(text: string) => void>>();

export function beginComposerDraftSubmission(
  threadKey: string,
  text: string,
): ComposerDraftSubmission {
  writeComposerDraft(threadKey, text);
  const submission = { text };
  pendingSubmissions.set(threadKey, submission);
  return submission;
}

export function settleComposerDraftSubmission(
  threadKey: string,
  submission: ComposerDraftSubmission,
  accepted: boolean,
): void {
  if (pendingSubmissions.get(threadKey) !== submission) return;
  pendingSubmissions.delete(threadKey);
  if (!accepted || readComposerDraft(threadKey) !== submission.text) return;
  writeComposerDraft(threadKey, "");
  for (const listener of acceptedListeners.get(threadKey) ?? []) listener(submission.text);
}

export function subscribeComposerDraftAccepted(
  threadKey: string,
  listener: (text: string) => void,
): () => void {
  let listeners = acceptedListeners.get(threadKey);
  if (!listeners) {
    listeners = new Set();
    acceptedListeners.set(threadKey, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) acceptedListeners.delete(threadKey);
  };
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getLocalStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function composerDraftStorageKey(threadKey: string): string {
  return `${COMPOSER_DRAFT_STORAGE_PREFIX}${threadKey}`;
}

export function readComposerDraft(
  threadKey: string,
  storage: DraftStorage | null = getLocalStorage(),
): string {
  if (!storage || !threadKey) return "";
  try {
    return storage.getItem(composerDraftStorageKey(threadKey)) ?? "";
  } catch {
    return "";
  }
}

export function writeComposerDraft(
  threadKey: string,
  draft: string,
  storage: DraftStorage | null = getLocalStorage(),
): void {
  pendingSubmissions.delete(threadKey);
  if (!storage || !threadKey) return;
  try {
    if (draft.length === 0) storage.removeItem(composerDraftStorageKey(threadKey));
    else storage.setItem(composerDraftStorageKey(threadKey), draft);
  } catch {
    // Quota or private-mode failures: the draft still lives in memory.
  }
}

/**
 * What the recruiter has started on an open card (typed answer, picked options, form fields, an
 * edited email) survives a reload or a closed tab the same way the composer's draft does. Keyed
 * by the card's message and block, so it can never land on another card. Secrets are never kept.
 */
export const CARD_DRAFT_STORAGE_PREFIX = "rakazo.cardDraft.";

export function readCardDraft<T>(
  cardKey: string,
  fallback: T,
  storage: DraftStorage | null = getLocalStorage(),
): T {
  if (!storage || !cardKey) return fallback;
  try {
    const stored = storage.getItem(`${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`);
    return stored === null ? fallback : (JSON.parse(stored) as T);
  } catch {
    return fallback;
  }
}

/** Saves what was started on a card; undefined forgets it (answered, closed or sent). */
export function writeCardDraft(
  cardKey: string,
  value: unknown,
  storage: DraftStorage | null = getLocalStorage(),
): void {
  if (!cardKey) return;
  // This tab's copy: what every view of the key reads, also when storage refuses the write.
  memoryDrafts.set(cardKey, value === undefined ? null : JSON.stringify(value));
  try {
    if (!storage) {
      // No storage on this device: the draft lives in this tab only.
    } else if (value === undefined) storage.removeItem(`${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`);
    else storage.setItem(`${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`, JSON.stringify(value));
  } catch {
    // Quota or private-mode failures: the tab still holds it in memory.
  }
  for (const listener of draftListeners.get(cardKey) ?? []) listener();
}

const draftListeners = new Map<string, Set<() => void>>();
const memoryDrafts = new Map<string, string | null>();

/** A short fingerprint of the saved text an edit started from, for edit-draft keys. */
export function draftBase(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

function subscribeDraft(cardKey: string, listener: () => void): () => void {
  let listeners = draftListeners.get(cardKey);
  if (!listeners) {
    listeners = new Set();
    draftListeners.set(cardKey, listeners);
  }
  listeners.add(listener);
  // Another tab's edit to the same draft arrives as a storage event.
  const fromOtherTab = (event: StorageEvent) => {
    if (event.key !== null && event.key !== `${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`) return;
    memoryDrafts.delete(cardKey);
    listener();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", fromOtherTab);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) draftListeners.delete(cardKey);
    if (typeof window !== "undefined") window.removeEventListener("storage", fromOtherTab);
  };
}

function readStoredDraftRaw(cardKey: string): string | null {
  if (memoryDrafts.has(cardKey)) return memoryDrafts.get(cardKey) ?? null;
  try {
    return getLocalStorage()?.getItem(`${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`) ?? null;
  } catch {
    return null;
  }
}

/**
 * Unsent input the recruiter has started (a card's answer or edited email, a note, a reminder,
 * a review) as one stored value per key, the React `useSyncExternalStore` way of reading a browser
 * store: every place that shows the same key shows the same text, it survives switching tabs,
 * reloads and other tabs, and `undefined` forgets it once it is sent or discarded. Without a key
 * it is plain component state.
 */
export function useStoredDraft<T>(
  cardKey: string | undefined,
  fallback: T,
): [T, (next: T | undefined) => void] {
  const [local, setLocal] = useState<T | undefined>(undefined);
  const subscribe = useCallback(
    (listener: () => void) => (cardKey ? subscribeDraft(cardKey, listener) : () => {}),
    [cardKey],
  );
  const raw = useSyncExternalStore(
    subscribe,
    () => (cardKey ? readStoredDraftRaw(cardKey) : null),
    () => null,
  );
  const stored = useMemo(() => {
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }, [raw]);
  const set = useCallback(
    (next: T | undefined) => {
      if (cardKey) writeCardDraft(cardKey, next);
      else setLocal(next);
    },
    [cardKey],
  );
  return [(cardKey ? stored : local) ?? fallback, set];
}

/** Forgets every unsent draft on this device, for signing out. */
export function clearStoredDrafts(storage: Storage | null = null): void {
  const target = storage ?? (typeof localStorage === "undefined" ? null : localStorage);
  if (!target) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < target.length; i += 1) {
      const key = target.key(i);
      if (
        key?.startsWith(CARD_DRAFT_STORAGE_PREFIX) ||
        key?.startsWith(COMPOSER_DRAFT_STORAGE_PREFIX)
      )
        keys.push(key);
    }
    for (const key of keys) target.removeItem(key);
  } catch {
    // Storage unavailable: nothing was kept.
  }
  memoryDrafts.clear();
  for (const listeners of draftListeners.values()) for (const listener of listeners) listener();
}
