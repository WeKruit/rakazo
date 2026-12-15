import { useState } from "react";

// A table's "Display columns" choice, kept per browser like the other view preferences in this folder.
export const TABLE_COLUMNS_STORAGE_PREFIX = "rakazo.tableColumns.";

function getLocalStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readTableColumns(
  table: string,
  fallback: readonly string[],
  storage: Pick<Storage, "getItem"> | null = getLocalStorage(),
): ReadonlySet<string> {
  try {
    const raw = storage?.getItem(TABLE_COLUMNS_STORAGE_PREFIX + table);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed) && parsed.every((key) => typeof key === "string"))
      return new Set(parsed);
  } catch {
    // A missing or unreadable choice falls back to the table's defaults.
  }
  return new Set(fallback);
}

export function persistTableColumns(
  table: string,
  columns: ReadonlySet<string>,
  storage: Pick<Storage, "setItem"> | null = getLocalStorage(),
): void {
  try {
    storage?.setItem(TABLE_COLUMNS_STORAGE_PREFIX + table, JSON.stringify([...columns]));
  } catch {
    // Keep the in-memory choice when local storage is unavailable or blocked.
  }
}

/** A set of column keys that survives refresh and navigation; `toggle(key, on)` adds or removes one. */
export function useTableColumns(table: string, fallback: readonly string[]) {
  const [columns, setColumns] = useState(() => readTableColumns(table, fallback));
  const toggle = (key: string, on: boolean) =>
    setColumns((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      persistTableColumns(table, next);
      return next;
    });
  return [columns, toggle] as const;
}
