import type { Me, ProductEvent, ThreadSnapshot } from "@rakazo/contracts";
import { isRunTerminalEvent } from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createCoalescedRefresh } from "../../lib/coalesced-refresh";
import { subscribeRecruitingChanges } from "../../lib/recruiting-changes";
import type { RecruitingReadCache } from "../../lib/recruiting-read-cache";
import { revalidateRecruitingReads } from "../../lib/recruiting-read-cache";
import { selectedSpaceId } from "../../lib/rpc";

const RECONNECT_RECRUITING_RETRY_MS = 30_000;

/**
 * Thread events that change what the open role's panel shows without writing a recruiting row:
 * a run's end (connector reads it made) and a cleared conversation. Recruiting rows announce
 * their own writes on the account stream.
 */
export function eventChangesRecruitingPanel(event: Pick<ProductEvent, "type" | "payload">) {
  return event.type === "thread.cleared" || isRunTerminalEvent(event);
}

export function useShellRecruitingRefresh({
  userId,
  bootstrapMe,
  botsRefreshUser,
  snapshotRef,
  activeGroupId,
  activeBotId,
  recruitingReadCache,
  setRecruitingRefresh,
}: {
  userId: string | undefined;
  bootstrapMe: Me | null | undefined;
  botsRefreshUser: RefObject<{ id: string | undefined }>;
  snapshotRef: RefObject<ThreadSnapshot | null>;
  activeGroupId: RefObject<string | undefined>;
  activeBotId: RefObject<string | undefined>;
  recruitingReadCache: RefObject<RecruitingReadCache>;
  setRecruitingRefresh: Dispatch<SetStateAction<number>>;
}) {
  // Agent events arrive in bursts and reconnects repeat; re-read the workbench at most once a
  // second, and not at all while the page is hidden.
  const recruitingRefreshQueue = useRef<ReturnType<typeof createCoalescedRefresh>>(undefined);
  const lastRecruitingRefreshAt = useRef(0);
  /** Set when a resync could not reach the backend, whose workbench reads may have failed too. */
  const recruitingOutage = useRef(false);
  /** A snapshot read retried after a failure re-reads the workbench if it missed events, or after a while. */
  const reconnectNeedsRecruitingRead = (
    before: { threadId: string; cursor: number } | null | undefined,
    fresh: { threadId: string; cursor: number },
  ) =>
    recruitingOutage.current ||
    before?.threadId !== fresh.threadId ||
    before.cursor !== fresh.cursor ||
    Date.now() - lastRecruitingRefreshAt.current >= RECONNECT_RECRUITING_RETRY_MS;
  const recruitingRefreshScope = useRef<string | undefined>(undefined);
  useEffect(() => {
    const queue = createCoalescedRefresh(
      () => {
        lastRecruitingRefreshAt.current = Date.now();
        const afterOutage = recruitingOutage.current;
        recruitingOutage.current = false;
        revalidateRecruitingReads(
          recruitingReadCache.current,
          recruitingRefreshScope.current,
          afterOutage,
        );
        setRecruitingRefresh((value) => value + 1);
      },
      { windowMs: 1_000 },
    );
    recruitingRefreshQueue.current = queue;
    return () => {
      queue.dispose();
      recruitingRefreshQueue.current = undefined;
    };
  }, []);
  const refreshRecruitingReads = useCallback(
    (threadId: string, spaceId: string | undefined) => {
      const current = snapshotRef.current;
      if (
        !userId ||
        !bootstrapMe?.spaceId ||
        botsRefreshUser.current.id !== userId ||
        (selectedSpaceId() ?? bootstrapMe.spaceId) !== bootstrapMe.spaceId ||
        spaceId !== bootstrapMe.spaceId ||
        threadId !== current?.threadId ||
        (activeGroupId.current
          ? current?.groupId !== activeGroupId.current
          : current?.botId !== activeBotId.current)
      )
        return;
      recruitingRefreshScope.current = JSON.stringify([userId, bootstrapMe.spaceId, threadId]);
      recruitingRefreshQueue.current?.request();
    },
    [bootstrapMe?.spaceId, userId],
  );
  const invalidateRecruiting = useCallback(
    (event: ProductEvent) => {
      if (eventChangesRecruitingPanel(event)) refreshRecruitingReads(event.threadId, event.spaceId);
    },
    [refreshRecruitingReads],
  );
  // Account pages (Home, roles, contacts, mail, sequences) show every role's rows, so any
  // recruiting change revalidates them, with or without an open conversation; at most once a
  // second, like the conversation's own refresh.
  const [accountRecruitingRefresh, setAccountRecruitingRefresh] = useState(0);
  const accountScope =
    userId && bootstrapMe?.spaceId ? JSON.stringify([userId, bootstrapMe.spaceId]) : undefined;
  const accountRefreshScope = useRef(accountScope);
  accountRefreshScope.current = accountScope;
  const accountRefreshQueue = useRef<ReturnType<typeof createCoalescedRefresh>>(undefined);
  useEffect(() => {
    const queue = createCoalescedRefresh(
      () => {
        if (!accountRefreshScope.current) return;
        revalidateRecruitingReads(recruitingReadCache.current, accountRefreshScope.current);
        setAccountRecruitingRefresh((value) => value + 1);
      },
      { windowMs: 1_000 },
    );
    accountRefreshQueue.current = queue;
    return () => {
      queue.dispose();
      accountRefreshQueue.current = undefined;
    };
  }, []);
  // Any recruiting row written for this account, by the agent, a page or a worker.
  useEffect(
    () =>
      subscribeRecruitingChanges(() => {
        accountRefreshQueue.current?.request();
        const threadId = snapshotRef.current?.threadId;
        if (threadId) refreshRecruitingReads(threadId, bootstrapMe?.spaceId);
      }),
    [refreshRecruitingReads, bootstrapMe?.spaceId],
  );

  return {
    accountRecruitingRefresh,
    recruitingOutage,
    reconnectNeedsRecruitingRead,
    refreshRecruitingReads,
    invalidateRecruiting,
  };
}
