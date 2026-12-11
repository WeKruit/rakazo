import { File, Paths } from "expo-file-system";
import { AppState } from "react-native";

/**
 * What the recruiter has typed but not sent (the composer of each conversation, an open card's
 * answer) survives closing or reloading the app, like the web app's drafts. One small file in
 * app-private cache, wiped with the unsent outbox at sign-out or a server change.
 */
let entries: Record<string, string> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function file() {
  return new File(Paths.cache, "unsent-input-v1.json");
}

function load(): Record<string, string> {
  if (entries) return entries;
  try {
    const target = file();
    const parsed: unknown = target.exists ? JSON.parse(target.textSync()) : {};
    entries =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.fromEntries(
            Object.entries(parsed).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};
  } catch {
    entries = {};
  }
  return entries;
}

function flush() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (!entries) return;
  try {
    const target = file();
    if (Object.keys(entries).length === 0) {
      if (target.exists) target.delete();
      return;
    }
    target.create({ overwrite: true });
    target.write(JSON.stringify(entries));
  } catch {
    // Optional persistence: the text still lives in the open screen.
  }
}

AppState.addEventListener("change", (state) => {
  if (state !== "active") flush();
});

export function readUnsentInput(key: string | undefined): string {
  return key ? (load()[key] ?? "") : "";
}

/** Saves what is typed under its own key; an empty value forgets it. */
export function writeUnsentInput(key: string | undefined, value: string): void {
  if (!key) return;
  const all = load();
  if ((all[key] ?? "") === value) return;
  if (value) all[key] = value;
  else delete all[key];
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 300);
}

export function clearUnsentInput(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  entries = {};
  try {
    const target = file();
    if (target.exists) target.delete();
  } catch {}
}
