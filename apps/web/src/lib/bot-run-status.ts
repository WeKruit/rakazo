import type { Bot, Group, ProductEvent, SidebarBotState } from "@rakazo/contracts";
import { isBackgroundRunTrigger, isRunTerminalEvent } from "@rakazo/core";

/** The sidebar status a run event implies, or null when the event says nothing about it. */
export function botStatusFromRunEvent(
  event: Pick<ProductEvent, "type" | "payload">,
): string | null {
  if (event.type === "run.started") {
    return isBackgroundRunTrigger(event.payload.trigger as string | undefined) ? null : "running";
  }
  if (event.type === "run.requeued") {
    const status = event.payload.status;
    return status === "queued" || status === "waiting_takeover" ? status : null;
  }
  if (event.type === "run.waiting_input") return "waiting_input";
  if (event.type === "computer.takeover.requested") return "waiting_takeover";
  if (isRunTerminalEvent(event)) return "idle";
  return null;
}

export function applyBotStatus<T extends Pick<Bot, "id" | "status">>(
  bots: T[],
  botId: string,
  status: string,
): T[] {
  const bot = bots.find((candidate) => candidate.id === botId);
  if (!bot || bot.status === status) return bots;
  return bots.map((candidate) => (candidate.id === botId ? { ...candidate, status } : candidate));
}

/** A reply in this role's own conversation is running and not waiting on the user. */
export function groupIsWorking(group: Pick<Group, "working">) {
  return group.working === true;
}

/** Run events of a role's conversation mark it working at once; the list read reconciles. */
export function applyGroupRunStatus<T extends Pick<Group, "threadId" | "working">>(
  groups: T[],
  threadId: string,
  status: string,
): T[] {
  const working = ["queued", "leased", "running"].includes(status);
  const group = groups.find((candidate) => candidate.threadId === threadId);
  if (!group || Boolean(group.working) === working) return groups;
  return groups.map((candidate) => (candidate === group ? { ...candidate, working } : candidate));
}

/** A bot frame's status in the sidebar's status words. */
const FRAME_STATUS = {
  idle: "idle",
  queued: "queued",
  running: "running",
  waiting: "waiting_input",
};

/**
 * One frame of the account stream applied to the sidebar lists. `known` is false when the
 * frame names a bot or role the lists do not have, which means the roster changed.
 */
export function applyAccountFrame<
  B extends Pick<Bot, "id" | "status" | "name" | "unread" | "preview" | "runErrorId">,
  G extends Pick<
    Group,
    "id" | "name" | "unread" | "preview" | "working" | "needsInput" | "shown" | "searching"
  >,
>(
  lists: { bots: B[]; groups: G[] },
  frame: SidebarBotState,
): { bots: B[]; groups: G[]; known: boolean } {
  const pick = <T extends object>(row: T, changes: Partial<T>) => {
    const defined = Object.entries(changes).filter(([, value]) => value !== undefined);
    return defined.some(([key, value]) => row[key as keyof T] !== value)
      ? { ...row, ...Object.fromEntries(defined) }
      : row;
  };
  if (frame.botId) {
    const index = lists.bots.findIndex((bot) => bot.id === frame.botId);
    if (index < 0) return { ...lists, known: false };
    const bot = lists.bots[index]!;
    const next = pick<B>(bot, {
      name: frame.name,
      status: frame.status && FRAME_STATUS[frame.status],
      runErrorId: frame.runErrorId,
      unread: frame.unread,
      preview: frame.preview,
    } as Partial<B>);
    if (next === bot) return { ...lists, known: true };
    const bots = [...lists.bots];
    bots[index] = next;
    return { ...lists, bots, known: true };
  }
  if (frame.groupId) {
    const index = lists.groups.findIndex((group) => group.id === frame.groupId);
    if (index < 0) return { ...lists, known: false };
    const group = lists.groups[index]!;
    const next = pick<G>(group, {
      name: frame.name,
      working: frame.working,
      needsInput: frame.needsInput,
      unread: frame.unread,
      preview: frame.preview,
      shown: frame.shown,
      searching: frame.searching,
    } as Partial<G>);
    if (next === group) return { ...lists, known: true };
    const groups = [...lists.groups];
    groups[index] = next;
    return { ...lists, groups, known: true };
  }
  return { ...lists, known: true };
}

/**
 * A role's sidebar facts (people shown, a running search) from a fresh read of the roles, for a
 * recruiting change the account stream passes on without the roster. Everything else stays.
 */
export function applyRoleFacts<G extends Pick<Group, "id" | "shown" | "searching">>(
  groups: G[],
  fresh: readonly Pick<Group, "id" | "shown" | "searching">[],
): G[] {
  const facts = new Map(fresh.map((group) => [group.id, group]));
  let changed = false;
  const next = groups.map((group) => {
    const read = facts.get(group.id);
    if (!read || (read.shown === group.shown && read.searching === group.searching)) return group;
    changed = true;
    return { ...group, shown: read.shown, searching: read.searching };
  });
  return changed ? next : groups;
}
