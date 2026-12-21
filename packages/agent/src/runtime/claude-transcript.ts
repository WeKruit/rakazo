import { randomUUID } from "node:crypto";
import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { Prisma, PrismaClient } from "@rakazo/db"
import type { SessionLease } from "@rakazo/domain/conversations";
import { reserveSessionSeqs } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";

/** The SDK's own JSONL entries in the product's account-scoped, fenced conversation store. */
export function claudeTranscript(
  db: PrismaClient,
  lease: SessionLease,
  nativeId: string,
  resumeThrough?: string,
  receive?: (
    tx: Prisma.TransactionClient,
    entry: SessionStoreEntry,
  ) => Promise<{ threadId: string; seq: number } | void>,
  notify?: (threadId: string, seq: number) => Promise<unknown>,
): SessionStore {
  const keyFor = (key: Pick<SessionKey, "sessionId" | "subpath">) => {
    if (key.sessionId !== nativeId) throw new Error("The SDK requested a different conversation.");
    return key.subpath ?? "";
  };
  return {
    async append(key, entries) {
      if (!entries.length) return;
      const subpath = keyFor(key);
      const updates = await db.$transaction(async (tx) => {
        const published: { threadId: string; seq: number }[] = [];
        const { firstSeq } = await reserveSessionSeqs(
          tx,
          lease.sessionId,
          lease.fence,
          entries.length,
        );
        if (!subpath && receive)
          for (const entry of entries) {
            if (entry.type === "user" || entry.type === "attachment") {
              const update = await receive(tx, entry);
              if (update) published.push(update);
            }
          }
        await tx.sessionEntry.createMany({
          skipDuplicates: true,
          data: entries.map((entry, i) => ({
            sessionId: lease.sessionId,
            id: JSON.stringify(["claude", subpath, entry.uuid ?? randomUUID()]),
            seq: firstSeq + i,
            type: "claude",
            customType: subpath,
            timestamp: BigInt(Date.now()),
            body: JSON.parse(JSON.stringify(entry)),
          })),
        });
        return published;
      });
      for (const update of updates) {
        await notify?.(update.threadId, update.seq).catch((error) => {
          getLogger().error("role opening realtime notification", error);
        });
      }
    },
    async load(key) {
      const subpath = keyFor(key);
      const checkpoint =
        resumeThrough && !subpath
          ? await db.sessionEntry.findUniqueOrThrow({
              where: {
                sessionId_id: {
                  sessionId: lease.sessionId,
                  id: JSON.stringify(["claude", "", resumeThrough]),
                },
              },
              select: { seq: true },
            })
          : undefined;
      const rows = await db.sessionEntry.findMany({
        where: {
          sessionId: lease.sessionId,
          type: "claude",
          customType: subpath,
          ...(checkpoint ? { seq: { lte: checkpoint.seq } } : {}),
        },
        orderBy: { seq: "asc" },
        select: { body: true },
      });
      return rows.length ? rows.map((row) => row.body as SessionStoreEntry) : null;
    },
    async listSubkeys(key) {
      keyFor(key);
      const rows = await db.sessionEntry.findMany({
        where: { sessionId: lease.sessionId, type: "claude", customType: { not: "" } },
        distinct: ["customType"],
        select: { customType: true },
      });
      return rows.flatMap((row) => (row.customType ? [row.customType] : []));
    },
  };
}
