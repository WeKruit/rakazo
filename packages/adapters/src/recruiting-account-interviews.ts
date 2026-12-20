import { ORPCError } from "@orpc/server";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { SavedRoleInterviews } from "@rakazo/domain/interviews";
import { IsolationError } from "@rakazo/db"
import { saveRoleInterviews } from "@rakazo/domain/interviews";
import { getLogger } from "@rakazo/logging";

/** A role's saved Interview read is read again from the calendar at most this often. */
export const INTERVIEW_REFRESH_MS = 60_000;
/** Background calendar reads in flight at once, so one page of roles cannot drain the pool. */
const BACKGROUND_READS = 2;

export type RoleInterviewRead = { correspondence: RecruitingCorrespondence; scheduling: unknown };

const lastRead = new Map<string, number>();
/**
 * A role the assembly refused (not found or no longer allowed, such as a CRM membership the
 * account lost) is refused again without reading for INTERVIEW_REFRESH_MS: a refusal is never
 * saved, so without this every page open repeated the live provider check that refused it.
 * Only refusals are remembered, never an allowed read.
 */
const refusedAt = new Map<string, number>();
const waiting: (() => void)[] = [];
let running = 0;

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= BACKGROUND_READS) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/**
 * A role's Interview read for the account page, stale-while-revalidate: a saved read is answered at
 * once and read again from the calendar in the background when it is older than
 * INTERVIEW_REFRESH_MS; the saved change reaches open pages through the read row's change signal.
 * A role never read is read now, and saved. `read` is the existing assembly; `background` is the
 * same assembly bound to no request (its own checks, no page signal).
 */
export async function roleInterviews(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  role: { roleId: string; threadId: string },
  saved: SavedRoleInterviews | undefined,
  read: () => Promise<RoleInterviewRead>,
  background: () => Promise<RoleInterviewRead>,
  /** False when `read` is a narrower read than the saved one: it is answered, and saving waits for `background`. */
  saveRead = true,
): Promise<RoleInterviewRead> {
  const key = `${actor.spaceId}:${actor.userId}:${role.roleId}`;
  const save = (fresh: RoleInterviewRead) =>
    saveRoleInterviews(prisma, actor, { ...role, ...fresh }).catch((error: unknown) => {
      getLogger().warn("recruiting.interviews.save_failed", {
        "recruiting.role_id": role.roleId,
        error: error instanceof Error ? error.name : "unknown",
      });
      return false;
    });
  const refresh = () =>
    void slot(async () => save(await background())).catch(() => {
      // A failed calendar read keeps the saved one; the next page load after the interval tries again.
    });
  if (lastRead.size > 10_000) lastRead.clear();
  if (refusedAt.size > 10_000) refusedAt.clear();
  if (!saved) {
    if (Date.now() - (refusedAt.get(key) ?? -Infinity) < INTERVIEW_REFRESH_MS)
      throw new IsolationError();
    lastRead.set(key, Date.now());
    let fresh: RoleInterviewRead;
    try {
      fresh = await read();
    } catch (error) {
      // The same refusals the account view skips a role for.
      if (
        error instanceof IsolationError ||
        (error instanceof ORPCError && error.code === "NOT_FOUND")
      )
        refusedAt.set(key, Date.now());
      throw error;
    }
    refusedAt.delete(key);
    if (saveRead) void save(fresh);
    else refresh();
    return fresh;
  }
  const last = lastRead.get(key) ?? 0;
  if (Date.now() - last >= INTERVIEW_REFRESH_MS) {
    lastRead.set(key, Date.now());
    refresh();
  }
  return { correspondence: saved.correspondence, scheduling: saved.scheduling };
}
