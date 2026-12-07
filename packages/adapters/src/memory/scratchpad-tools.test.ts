import { describe, expect, it, vi } from "vitest";
import { listScratchpadItems, writeScratchpadFromTool } from "./scratchpad-tools.js";

describe("scratchpad tools store", () => {
  it("lists open and parked items by default and omits done", async () => {
    const findMany = vi.fn(async () => [
      row({ id: "1", title: "Open", status: "open" }),
      row({ id: "2", title: "Parked", status: "parked" }),
    ]);
    const prisma = {
      scratchpadItem: { findMany },
    };

    const items = await listScratchpadItems(
      { prisma: prisma as never },
      { spaceId: "ws", botId: "bot" },
    );

    expect(findMany).toHaveBeenCalledWith({
      where: { spaceId: "ws", botId: "bot", status: { in: ["open", "parked"] } },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    });
    expect(items).toEqual([
      expect.objectContaining({ id: "1", title: "Open", status: "open" }),
      expect.objectContaining({ id: "2", title: "Parked", status: "parked" }),
    ]);
  });

  it("writes the whole list: updates by id, adds new, removes open items left out", async () => {
    const existing = [
      row({ id: "keep", title: "Draft", status: "open" }),
      row({ id: "drop", title: "Stale", status: "parked" }),
      row({ id: "old", title: "Shipped", status: "done" }),
    ];
    const tx = {
      scratchpadItem: {
        findMany: vi.fn(async () => existing),
        deleteMany: vi.fn(async () => ({ count: 1 })),
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async () => row({ id: "new", title: "Ship PR", status: "open" })),
      },
    };
    const prisma = {
      $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
      scratchpadItem: { findMany: vi.fn(async () => []) },
    };
    const owner = { spaceId: "ws", botId: "bot", userId: "user" };

    const result = await writeScratchpadFromTool(
      { prisma: prisma as never },
      {
        ...owner,
        items: [
          { id: "keep", title: " Draft v2 ", status: "done" },
          { title: "  Ship PR  ", status: "open", notes: " after review " },
        ],
      },
    );

    expect(result).toEqual({ items: [] });
    expect(tx.scratchpadItem.findMany).toHaveBeenCalledWith({
      where: owner,
      select: { id: true, status: true },
    });
    // The parked item left out goes; the done one left out stays as history.
    expect(tx.scratchpadItem.deleteMany).toHaveBeenCalledWith({
      where: { ...owner, id: { in: ["drop"] } },
    });
    expect(tx.scratchpadItem.updateMany).toHaveBeenCalledWith({
      where: { ...owner, id: "keep" },
      data: { title: "Draft v2", status: "done", notes: "" },
    });
    expect(tx.scratchpadItem.create).toHaveBeenCalledWith({
      data: { ...owner, title: "Ship PR", status: "open", notes: "after review" },
    });
  });

  it("saves nothing when an id is not this bot's or an item is invalid", async () => {
    const tx = {
      scratchpadItem: {
        findMany: vi.fn(async () => [row({ id: "mine", title: "Mine", status: "open" })]),
        deleteMany: vi.fn(),
        updateMany: vi.fn(),
        create: vi.fn(),
      },
    };
    const prisma = { $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx) };
    const owner = { spaceId: "ws", botId: "bot", userId: "user" };

    await expect(
      writeScratchpadFromTool(
        { prisma: prisma as never },
        { ...owner, items: [{ id: "other-bots", title: "x", status: "open" }] },
      ),
    ).resolves.toEqual({ error: "No scratchpad item has id other-bots; nothing was saved." });
    await expect(
      writeScratchpadFromTool(
        { prisma: prisma as never },
        { ...owner, items: [{ title: "Nope", status: "later" }] },
      ),
    ).resolves.toEqual({ error: "items[0].status must be open, parked, or done." });
    expect(tx.scratchpadItem.deleteMany).not.toHaveBeenCalled();
    expect(tx.scratchpadItem.updateMany).not.toHaveBeenCalled();
    expect(tx.scratchpadItem.create).not.toHaveBeenCalled();
  });
});

function row(partial: {
  id: string;
  title: string;
  status: string;
  notes?: string;
  botId?: string;
}) {
  const now = new Date("2026-08-25T12:00:00.000Z");
  return {
    id: partial.id,
    botId: partial.botId ?? "bot",
    title: partial.title,
    status: partial.status,
    notes: partial.notes ?? "",
    createdAt: now,
    updatedAt: now,
  };
}
