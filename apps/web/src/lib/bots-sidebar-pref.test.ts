import { describe, expect, it, vi } from "vitest";
import {
  botsSidebarCollapsedStorageKey,
  hasNewRoleAsk,
  readBotsSidebarCollapsed,
  readRoleChatOpen,
  watchRoleChatOpen,
  writeBotsSidebarCollapsed,
  writeRoleChatOpen,
} from "./bots-sidebar-pref";

describe("bots sidebar collapse preference", () => {
  it("builds a per-user storage key", () => {
    expect(botsSidebarCollapsedStorageKey(null)).toBeNull();
    expect(botsSidebarCollapsedStorageKey("user-1")).toBe("rakazo:bots-sidebar-collapsed:user-1");
  });

  it("reads and writes collapsed state", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      innerWidth: 1440,
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    });
    expect(readBotsSidebarCollapsed("user-1")).toBe(false);
    writeBotsSidebarCollapsed("user-1", true);
    expect(readBotsSidebarCollapsed("user-1")).toBe(true);
    writeBotsSidebarCollapsed("user-1", false);
    expect(readBotsSidebarCollapsed("user-1")).toBe(false);
    // The role chat is open by default where it fits, and stays collapsed per user across reloads.
    expect(readRoleChatOpen("user-1")).toBe(true);
    writeRoleChatOpen("user-1", false);
    expect(readRoleChatOpen("user-1")).toBe(false);
    expect(readRoleChatOpen("user-2")).toBe(true);
    expect(readBotsSidebarCollapsed("user-1")).toBe(false);
    writeRoleChatOpen("user-1", true);
    expect(readRoleChatOpen("user-1")).toBe(true);
    (window as { innerWidth: number }).innerWidth = 390;
    expect(readRoleChatOpen("user-2")).toBe(false);
    expect(readRoleChatOpen("user-1")).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("pending role questions", () => {
  it("does not treat a hydrated card as a new arrival after a collapse or a role switch", () => {
    const first = { threadId: "one", ids: ["a", "b"] };
    expect(hasNewRoleAsk(null, first)).toBe(false);
    expect(hasNewRoleAsk(first, { threadId: "two", ids: ["c"] })).toBe(false);
    expect(hasNewRoleAsk(first, { threadId: "one", ids: ["b", "a"] })).toBe(false);
    expect(hasNewRoleAsk(first, { threadId: "one", ids: ["b"] })).toBe(false);
    expect(hasNewRoleAsk(first, { threadId: "one", ids: ["b", "c"] })).toBe(true);
    expect(hasNewRoleAsk({ threadId: "one", ids: [] }, first)).toBe(true);
  });

  it("follows only explicit changes for this user in another tab and unsubscribes", () => {
    const target = new EventTarget();
    const onChange = vi.fn();
    const stop = watchRoleChatOpen("alice", onChange, target);
    const change = (user: string, newValue: string) =>
      target.dispatchEvent(
        Object.assign(new Event("storage"), {
          key: `rakazo:role-chat-open:${user}`,
          newValue,
        }),
      );
    change("bob", "1");
    change("alice", "0");
    change("alice", "1");
    stop();
    change("alice", "0");
    expect(onChange.mock.calls).toEqual([[false], [true]]);
  });
});
