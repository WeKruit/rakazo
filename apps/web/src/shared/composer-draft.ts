/** Per-thread composer draft persistence (survives tab reloads and discards). */

import { RecruitingCandidateSelectionSchema, type RecruitingCandidateSelection } from "@rakazo/contracts";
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
  if (!accepted || storedDraft(threadKey) !== submission.text) return;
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

/**
 * The draft a composer opens with. A message still being sent is not a draft: another view of the
 * same conversation that opens meanwhile starts empty (Noah 12-19: the side chat showed the
 * message again, he added to it and sent it twice). A refused send stays stored for the
 * composer that sent it and the next one to open.
 */
export function readComposerDraft(
  threadKey: string,
  storage: DraftStorage | null = getLocalStorage(),
): string {
  const stored = storedDraft(threadKey, storage);
  return pendingSubmissions.get(threadKey)?.text === stored ? "" : stored;
}

function storedDraft(threadKey: string, storage: DraftStorage | null = getLocalStorage()): string {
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

export type SelectionScope = { account: string; roleId: string };
type Fragment = { start: number; end: number; keys: string[] };
type Draft = { text: string; parts: Fragment[]; nonce?: string };
const selectedDraft = "\0selection:";

function encode(draft: Draft, scope?: SelectionScope) {
  if (draft.parts.length && scope) return selectedDraft + JSON.stringify({ ...draft, ...scope });
  return draft.text.startsWith("\0") ? "\0" + draft.text : draft.text;
}

function restore(raw: string, scope?: SelectionScope): Draft {
  if (!raw.startsWith(selectedDraft)) return { text: raw.startsWith("\0\0") ? raw.slice(1) : raw, parts: [] };
  try {
    const value = JSON.parse(raw.slice(selectedDraft.length));
    if (scope && value.account === scope.account && value.roleId === scope.roleId &&
        typeof value.text === "string" && Array.isArray(value.parts) &&
        value.parts.every((part: Fragment) => Number.isInteger(part.start) && Number.isInteger(part.end) &&
          part.start >= 0 && part.start < part.end && part.end <= value.text.length &&
          RecruitingCandidateSelectionSchema.safeParse({ roleId: scope.roleId, candidateKeys: part.keys }).success))
      return value;
  } catch {
    // Ignore a corrupt selection rather than sending its caption alone.
  }
  return { text: "", parts: [] };
}

/** Keep offsets with the draft. The caret distinguishes deleting the first of two identical labels. */
export function useComposerDraft(threadKey: string, scope?: SelectionScope) {
  const [value, setValue] = useState(() => restore(readComposerDraft(threadKey), scope));
  const { text, parts } = value;
  const selection = scope && parts.length ? {
    roleId: scope.roleId, candidateKeys: [...new Set(parts.flatMap(part => part.keys))],
  } : undefined;
  function edit(next: string, caret = next.length, added?: RecruitingCandidateSelection, length = 0) {
    const delta = next.length - text.length;
    let start = 0;
    while (parts.length && start < caret && start < text.length && text[start] === next[start]) start++;
    const end = caret - delta;
    const suffixUnchanged = parts.length && text.slice(end) === next.slice(caret);
    const updated = parts.flatMap(part => {
      if (part.end <= start) return [part];
      if (suffixUnchanged && part.start >= end)
        return [{ ...part, start: part.start + delta, end: part.end + delta }];
      return [];
    });
    // A reference ends with editable space for the recruiter's question.
    if (added && added.roleId === scope?.roleId)
      updated.push({ start: next.length - length, end: next.trimEnd().length, keys: added.candidateKeys });
    const draft = { text: next, parts: updated };
    setValue(draft);
    writeComposerDraft(threadKey, encode(draft, scope));
  }
  function begin(nonce?: string) {
    const sent = { text, parts, nonce };
    if (selection) setValue(sent);
    return beginComposerDraftSubmission(threadKey, encode(sent, scope));
  }
  function clear(accepted?: string) {
    setValue(current => accepted && current.text !== restore(accepted, scope).text ? current : { text: "", parts: [] });
  }
  return { draft: text, selection, edit, begin, clear, restoreDraft: () => setValue(value),
    nonce: selection && typeof value.nonce === "string" ? value.nonce : undefined };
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

/** Unsent work this device keeps for a role, for Today's "Continue where you left off". */
export type StartedDraft =
  | { kind: "review"; roleId: string; marked: number }
  | { kind: "note" | "reminder"; roleId: string; candidateKey: string };

function storedDraftEntries(storage: Storage | null): [string, unknown][] {
  if (!storage) return [];
  const entries: [string, unknown][] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key?.startsWith(CARD_DRAFT_STORAGE_PREFIX)) continue;
      const cardKey = key.slice(CARD_DRAFT_STORAGE_PREFIX.length);
      if (memoryDrafts.has(cardKey)) continue;
      entries.push([cardKey, JSON.parse(storage.getItem(key) ?? "null")]);
    }
  } catch {
    // Storage unavailable or a value that is not ours: nothing to list from it.
  }
  for (const [cardKey, raw] of memoryDrafts) {
    if (raw === null) continue;
    try {
      entries.push([cardKey, JSON.parse(raw)]);
    } catch {
      // Not JSON: not a draft this list can show.
    }
  }
  return entries;
}

const after = (key: string, prefix: string) => {
  const rest = key.slice(prefix.length);
  const cut = rest.indexOf(":");
  return cut > 0 ? { roleId: rest.slice(0, cut), candidateKey: rest.slice(cut + 1) } : null;
};

/**
 * A started first-ten review, new note or new reminder, read from the drafts the pages keep
 * (`useStoredDraft` keys). Edits of saved notes and reminders and card answers are not listed:
 * the saved item, or the card in Today, is where they continue.
 */
export function listStartedDrafts(
  storage: Storage | null = typeof localStorage === "undefined" ? null : localStorage,
): StartedDraft[] {
  const drafts: StartedDraft[] = [];
  for (const [key, value] of storedDraftEntries(storage)) {
    const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
    if (key.startsWith("review:")) {
      const parts = after(key, "review:");
      const marks = record?.marks && typeof record.marks === "object" ? record.marks : {};
      const marked = Object.values(marks).filter(
        (mark) => mark && (mark as { mark?: unknown }).mark,
      ).length;
      if (parts && marked) drafts.push({ kind: "review", roleId: parts.roleId, marked });
    } else if (key.startsWith("note:new:")) {
      const parts = after(key, "note:new:");
      if (parts && typeof value === "string" && value.trim())
        drafts.push({ kind: "note", ...parts });
    } else if (key.startsWith("reminder:new:")) {
      const parts = after(key, "reminder:new:");
      if (parts && typeof record?.title === "string" && record.title.trim())
        drafts.push({ kind: "reminder", ...parts });
    }
  }
  return drafts;
}

/** Whether something was started on a card of this message (its answer or an edited email). */
export function hasCardDraft(
  messageId: string,
  storage: Storage | null = typeof localStorage === "undefined" ? null : localStorage,
): boolean {
  return storedDraftEntries(storage).some(([key]) => key.startsWith(`${messageId}:`));
}
