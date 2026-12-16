import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { advanceMailboxCursor, readMailboxCursor } from "./mailbox-cursor.js";
import type { CheckinReply } from "./recruiting-checkin-mail.js";

type Read = {
  replies: CheckinReply[];
  rows?: RecruitingCorrespondence["emails"];
  complete?: boolean;
};
export type CheckinSource = {
  kind: "mailbox" | "crm" | "gmail";
  identity: string[];
  read(since: string): Promise<Read>;
};

/** Pin each source's unread window before I/O. Advance it only after the caller has
 * committed this sweep's original messages and any summary wake. */
export async function readCheckinSources(
  prisma: PrismaClient,
  actor: Actor,
  threadId: string,
  sources: CheckinSource[],
  initialSince: string,
  nextSince: string,
) {
  const replies: CheckinReply[] = [];
  const rows: RecruitingCorrespondence["emails"] = [];
  const unread = new Set<string>();
  const failed = new Set<string>();
  const checkpoints: Array<() => Promise<boolean>> = [];
  let readCount = 0;
  for (const source of sources) {
    const key = JSON.stringify(["checkin", threadId, source.kind, ...source.identity]);
    let start = await readMailboxCursor(prisma, actor, key);
    if (!start) {
      const initial = { through: initialSince };
      start = (await advanceMailboxCursor(prisma, actor, key, null, initial))
        ? initial
        : await readMailboxCursor(prisma, actor, key);
    }
    if (!start) throw Error("The stored mailbox check-in cursor could not be read");
    try {
      const page = await source.read(start.through);
      replies.push(...page.replies);
      rows.push(...(page.rows ?? []));
      readCount++;
      if (page.complete === false) unread.add(source.kind);
      else if (nextSince > start.through)
        checkpoints.push(() =>
          advanceMailboxCursor(prisma, actor, key, start, { through: nextSince }),
        );
    } catch (error) {
      unread.add(source.kind);
      failed.add(source.kind);
      getLogger().warn("recruiting.checkin.source_unread", {
        threadId,
        source: source.kind,
        error: String(error),
      });
    }
  }
  return {
    replies,
    rows,
    unread: [...unread].sort(),
    /** Sources whose read threw (the service did not answer), as opposed to items left pending. */
    failed: [...failed].sort(),
    readCount,
    checkpoint: async () => {
      for (const advance of checkpoints) await advance();
    },
  };
}
