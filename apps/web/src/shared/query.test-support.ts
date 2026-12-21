import { notifyManager } from "@tanstack/react-query";

// React's async act drains microtasks; keep Query observer notifications within that boundary.
// Production retains TanStack's default scheduler. Fake latency timers still control transport.
notifyManager.setScheduler((notify) => {
  void Promise.resolve().then(notify);
});

import type { ReadRecruitingViewInput } from "@rakazo/contracts";
import type { rpc } from "./rpc";

/** RPC boundary fixture: keeps the existing late-binding/revision tests observable. */
export function recruitingReadViewFixture(
  api: Pick<typeof rpc.recruiting, "getWorkspace" | "listCandidates" | "listResearch">,
) {
  return async (input: ReadRecruitingViewInput, options?: { signal?: AbortSignal }) => {
    // A first open names no role and reads for the conversation's current one.
    const first = input.roleId ? undefined : await api.getWorkspace({ threadId: input.threadId });
    const roleId = input.roleId ?? first?.role.id ?? "";
    const roleRevisionId = input.roleRevisionId ?? first?.revision.id;
    const data =
      input.kind === "candidates"
        ? await api.listCandidates({ ...input.query, roleId }, options)
        : await api.listResearch({ roleId });
    const workspace = await api.getWorkspace({ threadId: input.threadId });
    const current = workspace?.role.id === roleId && workspace.revision.id === roleRevisionId;
    return { kind: input.kind, workspace, data: current ? data : null };
  };
}
