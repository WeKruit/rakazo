import { describe, expect, it } from "vitest";
import {
  persistTableColumns,
  readTableColumns,
  TABLE_COLUMNS_STORAGE_PREFIX,
} from "./table-columns-pref";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe("table column choice", () => {
  it("restores the saved choice per table and falls back to defaults", () => {
    const storage = memoryStorage();
    expect([...readTableColumns("contacts", ["contact"], storage)]).toEqual(["contact"]);
    persistTableColumns("contacts", new Set(["contact", "tags"]), storage);
    expect([...readTableColumns("contacts", ["contact"], storage)]).toEqual(["contact", "tags"]);
    expect([...readTableColumns("pool", ["skills"], storage)]).toEqual(["skills"]);
    persistTableColumns("pool", new Set(), storage);
    expect([...readTableColumns("pool", ["skills"], storage)]).toEqual([]);
  });

  it("ignores an unreadable value", () => {
    const storage = memoryStorage();
    storage.setItem(`${TABLE_COLUMNS_STORAGE_PREFIX}contacts`, "{not json");
    expect([...readTableColumns("contacts", ["contact"], storage)]).toEqual(["contact"]);
    expect([...readTableColumns("contacts", ["contact"], null)]).toEqual(["contact"]);
  });
});
