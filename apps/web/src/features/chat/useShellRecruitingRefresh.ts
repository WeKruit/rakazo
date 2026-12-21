import type { Me, ProductEvent, ThreadSnapshot } from "@rakazo/contracts";
import { isRunTerminalEvent } from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createCoalescedRefresh, createSettledRefresh } from "../../shared/coalesced-refresh";
import { STREAMED_SEARCH_TABLES, subscribeRecruitingChanges } from "../../shared/recruiting-changes";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { revalidateRecruitingReads } from "../../shared/recruiting-read-cache";
import { selectedSpaceId } from "../../shared/rpc";

const RECONNECT_RECRUITING_RETRY_MS = 30_000;
/**
 * A streaming search's writes re-read the open conversation's rounds and tables once the burst
 * settles: the stream itself carries each saved person to the live table (round AO: a 3 s re-read
 * ran nonstop while six roles saved, calibrationRound + roleCandidates = 53% of statements).
 */
const STREAMED_QUIET_MS = 10_000;
const STREAMED_MAX_WAIT_MS = 30_000;
/** The rows the account Inbox count is read from. */
const INBOX_TABLES = new Set(["recruiting_inbox_messages", "recruiting_replies"]);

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
  const streamedRefreshQueue = useRef<ReturnType<typeof createSettledRefresh>>(undefined);
  const crmRefreshQueue = useRef<ReturnType<typeof createCoalescedRefresh>>(undefined);
  const inboxRefreshQueue = useRef<ReturnType<typeof createCoalescedRefresh>>(undefined);
  useEffect(() => {
    const refresh = () => {
      lastRecruitingRefreshAt.current = Date.now();
      const afterOutage = recruitingOutage.current;
      recruitingOutage.current = false;
      revalidateRecruitingReads(
        recruitingReadCache.current,
        recruitingRefreshScope.current,
        afterOutage,
      );
      setRecruitingRefresh((value) => value + 1);
      // Changes made during an outage were never announced.
      if (afterOutage) {
        crmRefreshQueue.current?.request();
        inboxRefreshQueue.current?.request();
      }
    };
    const queue = createCoalescedRefresh(refresh, { windowMs: 1_000 });
    const streamed = createSettledRefresh(() => queue.request(), {
      quietMs: STREAMED_QUIET_MS,
      maxWaitMs: STREAMED_MAX_WAIT_MS,
    });
    recruitingRefreshQueue.current = queue;
    streamedRefreshQueue.current = streamed;
    return () => {
      queue.dispose();
      streamed.dispose();
      recruitingRefreshQueue.current = undefined;
      streamedRefreshQueue.current = undefined;
    };
  }, []);
  const refreshRecruitingReads = useCallback(
    (threadId: string, spaceId: string | undefined, streamed = false) => {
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
      (streamed ? streamedRefreshQueue : recruitingRefreshQueue).current?.request();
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
  // Reads that show only one kind of row re-read only when that kind changes, or when the stream
  // can't say (reconnect): the sidebar's CRM roles (live CRM calls) and Inbox count re-read on
  // every search write while six roles searched (round AM: crmData 555 calls in 12 minutes).
  const [crmRecruitingRefresh, setCrmRecruitingRefresh] = useState(0);
  const [inboxRecruitingRefresh, setInboxRecruitingRefresh] = useState(0);
  useEffect(() => {
    const crm = createCoalescedRefresh(() => setCrmRecruitingRefresh((value) => value + 1), {
      windowMs: 1_000,
    });
    const inbox = createCoalescedRefresh(() => setInboxRecruitingRefresh((value) => value + 1), {
      windowMs: 1_000,
    });
    crmRefreshQueue.current = crm;
    inboxRefreshQueue.current = inbox;
    return () => {
      crm.dispose();
      inbox.dispose();
      crmRefreshQueue.current = undefined;
      inboxRefreshQueue.current = undefined;
    };
  }, []);
  // Any recruiting row written for this account, by the agent, a page or a worker.
  useEffect(
    () =>
      subscribeRecruitingChanges(({ table, person }) => {
        if (!table || table.startsWith("recruiting_crm_")) crmRefreshQueue.current?.request();
        if (!table || INBOX_TABLES.has(table)) inboxRefreshQueue.current?.request();
        const streamed = Boolean(table && STREAMED_SEARCH_TABLES.has(table) && person?.shortlisted === undefined);
        if (!streamed || table === "memory_documents")
          accountRefreshQueue.current?.request();
        const threadId = snapshotRef.current?.threadId;
        if (threadId) refreshRecruitingReads(threadId, bootstrapMe?.spaceId, streamed);
      }),
    [refreshRecruitingReads, bootstrapMe?.spaceId],
  );

  return {
    accountRecruitingRefresh,
    crmRecruitingRefresh,
    inboxRecruitingRefresh,
    recruitingOutage,
    reconnectNeedsRecruitingRead,
    refreshRecruitingReads,
    invalidateRecruiting,
  };
}
