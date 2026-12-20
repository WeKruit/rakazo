// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  beginComposerDraftSubmission,
  composerDraftStorageKey,
  readCardDraft,
  readComposerDraft,
  settleComposerDraftSubmission,
  writeCardDraft,
  writeComposerDraft,
} from "./composer-draft.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe("composer drafts", () => {
  it("scopes stored drafts per thread", () => {
    expect(composerDraftStorageKey("bot:1")).toBe("rakazo.composerDraft.bot:1");
    expect(composerDraftStorageKey("group:2")).toBe("rakazo.composerDraft.group:2");
  });

  it("round-trips a draft and clears the key when empty", () => {
    const storage = memoryStorage();
    expect(readComposerDraft("bot:1", storage)).toBe("");
    writeComposerDraft("bot:1", "hello @ada", storage);
    expect(readComposerDraft("bot:1", storage)).toBe("hello @ada");
    expect(readComposerDraft("group:2", storage)).toBe("");
    writeComposerDraft("bot:1", "", storage);
    expect(readComposerDraft("bot:1", storage)).toBe("");
  });

  // Noah 12-19: the side chat and the full chat share a draft; one that opened while a message
  // was being sent showed it again, he added to it and sent it a second time.
  it("hides a message being sent from a composer that opens meanwhile", () => {
    const sent = beginComposerDraftSubmission("group:9", "find their emails");
    expect(readComposerDraft("group:9")).toBe("");
    settleComposerDraftSubmission("group:9", sent, true);
    expect(readComposerDraft("group:9")).toBe("");
    const refused = beginComposerDraftSubmission("group:9", "send now");
    expect(readComposerDraft("group:9")).toBe("");
    settleComposerDraftSubmission("group:9", refused, false);
    expect(readComposerDraft("group:9")).toBe("send now");
    writeComposerDraft("group:9", "");
  });

  it("tolerates missing storage", () => {
    expect(readComposerDraft("bot:1", null)).toBe("");
    expect(() => writeComposerDraft("bot:1", "hi", null)).not.toThrow();
  });
});

describe("card drafts", () => {
  it("keeps each card's started answer apart and forgets it on undefined", () => {
    const storage = memoryStorage();
    expect(readCardDraft("m1:0", { answer: "" }, storage)).toEqual({ answer: "" });
    writeCardDraft("m1:0", { answer: "Friday 10am", picked: ["a"] }, storage);
    expect(readCardDraft("m1:0", { answer: "" }, storage)).toEqual({
      answer: "Friday 10am",
      picked: ["a"],
    });
    expect(readCardDraft("m2:0", { answer: "" }, storage)).toEqual({ answer: "" });
    writeCardDraft("m1:0", undefined, storage);
    expect(readCardDraft("m1:0", { answer: "" }, storage)).toEqual({ answer: "" });
  });

  it("falls back when the stored value is unreadable", () => {
    const storage = memoryStorage({ "rakazo.cardDraft.m1:0": "{not json" });
    expect(readCardDraft("m1:0", "fallback", storage)).toBe("fallback");
  });
});
