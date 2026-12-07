import type { PrismaClient } from "@rakazo/db";

export const SCRATCHPAD_STATUSES = ["open", "parked", "done"] as const;
export type ScratchpadStatus = (typeof SCRATCHPAD_STATUSES)[number];

export const OPEN_SCRATCHPAD_STATUSES: ScratchpadStatus[] = ["open", "parked"];

const TITLE_MAX = 200;
const NOTES_MAX = 4_000;

/** Tells the agent how to fix an oversized note in one retry instead of resending it. */
function notesTooLong(length: number) {
  return `notes must be at most ${NOTES_MAX} characters (got ${length}). Keep only the current decisions and next steps, drop history the conversation already holds, and retry once.`;
}

export type ScratchpadToolDeps = {
  prisma: PrismaClient;
};

export type ScratchpadRow = {
  id: string;
  botId: string;
  title: string;
  status: string;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
};

export function mapScratchpadItem(row: ScratchpadRow) {
  return {
    id: row.id,
    botId: row.botId,
    title: row.title,
    status: coerceScratchpadStatus(row.status),
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function isScratchpadStatus(value: unknown): value is ScratchpadStatus {
  return typeof value === "string" && (SCRATCHPAD_STATUSES as readonly string[]).includes(value);
}

export function coerceScratchpadStatus(value: unknown): ScratchpadStatus {
  return isScratchpadStatus(value) ? value : "open";
}

export async function listScratchpadItems(
  deps: ScratchpadToolDeps,
  input: {
    spaceId: string;
    botId: string;
    status?: ScratchpadStatus;
    includeDone?: boolean;
    offset?: number;
  },
) {
  const statusFilter = input.status
    ? { status: input.status }
    : input.includeDone
      ? {}
      : { status: { in: OPEN_SCRATCHPAD_STATUSES } };
  const rows = await deps.prisma.scratchpadItem.findMany({
    ...(input.offset === undefined ? {} : { take: 200, skip: input.offset }),
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      ...statusFilter,
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
  });
  return rows.map(mapScratchpadItem);
}

type ScratchpadInputItem = { id?: string; title: string; status: ScratchpadStatus; notes: string };

/** The list the model sent, checked as a whole before anything is written. */
function parseScratchpadItems(raw: unknown): ScratchpadInputItem[] | { error: string } {
  if (!Array.isArray(raw)) return { error: "items must be a list." };
  const items: ScratchpadInputItem[] = [];
  for (const [index, entry] of raw.entries()) {
    const item = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title) return { error: `items[${index}].title is required.` };
    if (title.length > TITLE_MAX)
      return { error: `items[${index}].title must be at most ${TITLE_MAX} characters.` };
    if (!isScratchpadStatus(item.status))
      return { error: `items[${index}].status must be open, parked, or done.` };
    const notes = typeof item.notes === "string" ? item.notes.trim() : "";
    if (notes.length > NOTES_MAX) return { error: `items[${index}].${notesTooLong(notes.length)}` };
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    items.push({ ...(id ? { id } : {}), title, status: item.status, notes });
  }
  const ids = items.flatMap((item) => (item.id ? [item.id] : []));
  if (new Set(ids).size !== ids.length) return { error: "Each item id may appear only once." };
  return items;
}

/**
 * The scratchpad written whole, as Claude Code's TodoWrite writes its list
 * (https://code.claude.com/docs/en/settings#tools-available-to-claude): items with an id are
 * updated, items without one are added, and open or parked items left out are removed. Finished
 * items left out stay as done history. One transaction, scoped to this bot and user.
 */
export async function writeScratchpadFromTool(
  deps: ScratchpadToolDeps,
  input: { spaceId: string; botId: string; userId: string; items: unknown },
) {
  const items = parseScratchpadItems(input.items);
  if ("error" in items) return items;
  const owner = { spaceId: input.spaceId, botId: input.botId, userId: input.userId };
  const unknown = await deps.prisma.$transaction(async (tx) => {
    const existing = await tx.scratchpadItem.findMany({
      where: owner,
      select: { id: true, status: true },
    });
    const known = new Set(existing.map((row) => row.id));
    const missing = items.flatMap((item) => (item.id && !known.has(item.id) ? [item.id] : []));
    if (missing.length) return missing;
    const kept = new Set(items.flatMap((item) => (item.id ? [item.id] : [])));
    const dropped = existing.filter(
      (row) =>
        !kept.has(row.id) && OPEN_SCRATCHPAD_STATUSES.includes(coerceScratchpadStatus(row.status)),
    );
    if (dropped.length)
      await tx.scratchpadItem.deleteMany({
        where: { ...owner, id: { in: dropped.map((row) => row.id) } },
      });
    for (const item of items) {
      const data = { title: item.title, status: item.status, notes: item.notes };
      if (item.id) await tx.scratchpadItem.updateMany({ where: { ...owner, id: item.id }, data });
      else await tx.scratchpadItem.create({ data: { ...owner, ...data } });
    }
    return [];
  });
  if (unknown.length)
    return { error: `No scratchpad item has id ${unknown.join(", ")}; nothing was saved.` };
  return { items: await listScratchpadItems(deps, input) };
}
