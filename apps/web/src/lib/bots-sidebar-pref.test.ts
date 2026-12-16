import { describe, expect, it, vi } from "vitest";
import {
  botsSidebarCollapsedStorageKey,
  readBotsSidebarCollapsed,
  readRoleChatOpen,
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
