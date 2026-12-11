/** Per-thread composer draft persistence (survives tab reloads and discards). */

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
  if (!storage || !cardKey) return;
  try {
    if (value === undefined) storage.removeItem(`${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`);
    else storage.setItem(`${CARD_DRAFT_STORAGE_PREFIX}${cardKey}`, JSON.stringify(value));
  } catch {
    // Quota or private-mode failures: the card still holds it in memory.
  }
}
