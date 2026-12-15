// Per-user layout choices of the app shell, kept across reloads in this browser.
const STORAGE_PREFIX = "rakazo:bots-sidebar-collapsed:";
const ROLE_CHAT_PREFIX = "rakazo:role-chat-open:";

function readFlag(prefix: string, userId: string | null | undefined): boolean {
  if (!userId) return false;
  try {
    return window.localStorage.getItem(`${prefix}${userId}`) === "1";
  } catch {
    return false;
  }
}

function writeFlag(prefix: string, userId: string | null | undefined, on: boolean): void {
  if (!userId) return;
  try {
    if (on) window.localStorage.setItem(`${prefix}${userId}`, "1");
    else window.localStorage.removeItem(`${prefix}${userId}`);
  } catch {
    // Ignore quota / private-mode failures; in-memory state still applies.
  }
}

export function botsSidebarCollapsedStorageKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return `${STORAGE_PREFIX}${userId}`;
}

export function readBotsSidebarCollapsed(userId: string | null | undefined): boolean {
  return readFlag(STORAGE_PREFIX, userId);
}

export function writeBotsSidebarCollapsed(
  userId: string | null | undefined,
  collapsed: boolean,
): void {
  writeFlag(STORAGE_PREFIX, userId, collapsed);
}

/** Whether the role chat beside a role's pages is open; a reload shows it as it was. */
export function readRoleChatOpen(userId: string | null | undefined): boolean {
  return readFlag(ROLE_CHAT_PREFIX, userId);
}

export function writeRoleChatOpen(userId: string | null | undefined, open: boolean): void {
  writeFlag(ROLE_CHAT_PREFIX, userId, open);
}

/** Drag distance (px) before the edge handle commits expand/collapse. */
export const BOTS_SIDEBAR_EDGE_DRAG_PX = 40;
