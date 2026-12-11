import { ORPCError } from "@orpc/server";
import type { Actor, ReadRecruitingViewInput } from "@rakazo/contracts";
import {
  getRecruitingWorkspace,
  listRecruitingCandidates,
  listRecruitingResearch,
} from "./recruiting.js";

/**
 * Keep the UI's post-read authorization/binding check in the same response as its data.
 * The existing reads retain their transactions. This is a validated view, not a serializable
 * snapshot, and never authorizes a later mutation (which keeps its existing fresh checks).
 */
export async function readRecruitingView(
  deps: Parameters<typeof listRecruitingCandidates>[0],
  actor: Actor,
  input: ReadRecruitingViewInput,
  stillAuthorized?: () => Promise<boolean>,
) {
  const readWorkspace = async () => {
    // Combining RPCs must not lose the session recheck previously performed by each request.
    // Both are answered before any data read starts; they run together to save a round trip.
    const [workspace, allowed] = await Promise.all([
      getRecruitingWorkspace(deps.prisma, actor, { threadId: input.threadId }),
      stillAuthorized?.() ?? true,
    ]);
    if (!allowed) throw new ORPCError("UNAUTHORIZED");
    return workspace;
  };
  const initial = await readWorkspace();
  // A first open names no role: the read is for the role and revision the conversation has now.
  const roleId = input.roleId ?? initial?.role.id;
  const roleRevisionId = input.roleRevisionId ?? initial?.revision.id;
  const matches = (workspace: Awaited<ReturnType<typeof getRecruitingWorkspace>>) =>
    !!roleId && workspace?.role.id === roleId && workspace.revision.id === roleRevisionId;
  /**
   * The end-of-read check: one row saying the conversation still has this live role at the
   * revision the page asked for. Only when it fails is the whole workspace read again, so the page
   * learns what changed.
   */
  const stillMatches = async () => {
    const [current, allowed] = await Promise.all([
      deps.prisma.thread.findFirst({
        where: {
          id: input.threadId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          activeRecruitingRole: {
            id: roleId,
            currentRevisionId: roleRevisionId,
            archivedAt: null,
          },
        },
        select: { id: true },
      }),
      stillAuthorized?.() ?? true,
    ]);
    if (!allowed) throw new ORPCError("UNAUTHORIZED");
    return current !== null;
  };
  if (!matches(initial) || !roleId || !roleRevisionId)
    return input.kind === "candidates"
      ? { kind: "candidates" as const, workspace: initial, data: null }
      : { kind: "research" as const, workspace: initial, data: null };
  if (input.kind === "candidates") {
    const data = await listRecruitingCandidates(deps, actor, {
      ...input.query,
      roleId,
    });
    const current = await stillMatches();
    return {
      kind: "candidates" as const,
      workspace: current ? initial : await readWorkspace(),
      data:
        current && data.roleId === roleId && data.roleRevisionId === roleRevisionId ? data : null,
    };
  }
  const data = await listRecruitingResearch(deps.prisma, actor, {
    roleId,
    offset: input.offset ?? 0,
  });
  const current = await stillMatches();
  return {
    kind: "research" as const,
    workspace: current ? initial : await readWorkspace(),
    data: current ? data : null,
  };
}
