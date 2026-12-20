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

/** Widths where the role chat sits beside a role's pages instead of covering them. */
export const SIDE_BY_SIDE_CHAT_MIN_WIDTH = 941;

/**
 * Whether the role chat beside a role's pages is open. It is open by default where it fits beside
 * the page, and stays closed only after the recruiter collapses it; a reload shows it as it was.
 */
export function readRoleChatOpen(userId: string | null | undefined): boolean {
  let stored: string | null = null;
  try {
    stored = userId ? window.localStorage.getItem(`${ROLE_CHAT_PREFIX}${userId}`) : null;
  } catch {
    stored = null;
  }
  if (stored === "1") return true;
  if (stored === "0") return false;
  return window.innerWidth >= SIDE_BY_SIDE_CHAT_MIN_WIDTH;
}

export function writeRoleChatOpen(userId: string | null | undefined, open: boolean): void {
  if (!userId) return;
  try {
    window.localStorage.setItem(`${ROLE_CHAT_PREFIX}${userId}`, open ? "1" : "0");
  } catch {
    // Ignore quota / private-mode failures; in-memory state still applies.
  }
}

/** Drag distance (px) before the edge handle commits expand/collapse. */
export const BOTS_SIDEBAR_EDGE_DRAG_PX = 40;

export type RoleAskSnapshot = { threadId: string; ids: readonly string[] };

/** The first validated read is history. Only a subsequent new question warrants opening chat. */
export function hasNewRoleAsk(previous: RoleAskSnapshot | null, current: RoleAskSnapshot) {
  return (
    previous?.threadId === current.threadId && current.ids.some((id) => !previous.ids.includes(id))
  );
}

export function watchRoleChatOpen(
  userId: string,
  onChange: (open: boolean) => void,
  target: EventTarget = window,
) {
  const onStorage = (event: Event) => {
    const { key, newValue } = event as StorageEvent;
    if (key === ROLE_CHAT_PREFIX + userId && (newValue === "0" || newValue === "1")) {
      onChange(newValue === "1");
    }
  };
  target.addEventListener("storage", onStorage);
  return () => target.removeEventListener("storage", onStorage);
}
