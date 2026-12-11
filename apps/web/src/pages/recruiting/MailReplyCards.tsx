import { Trans, useLingui } from "@lingui/react/macro";
import type { MailReplyMessageFilter } from "@rakazo/contracts";
import { runThreadSubscription } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useContext, useEffect } from "react";
import { AskCard } from "../../components/AskCard";
import { createCoalescedRefresh } from "../../lib/coalesced-refresh";
import { isTransientReadError, retryTransientRead } from "../../lib/read-retry";
import { rpc } from "../../lib/rpc";
import { RetryNotice } from "./RetryNotice";
import type { RecruitingTabProps } from "./shared";
import {
  RecruitingReadCacheContext,
  useRecruitingQueryCache,
  useRefreshRevalidation,
} from "./shared";

type Props = {
  conversation: NonNullable<RecruitingTabProps["conversation"]>;
  filter: MailReplyMessageFilter;
  readCacheScope?: string;
  refreshSignal?: number;
};

/** Scope the existing pager and its accumulated cards to one authorized mail conversation. */
export function MailReplyCards(props: Props) {
  return (
    <MailReplyCardPage
      key={JSON.stringify([props.readCacheScope, props.conversation, props.filter])}
      {...props}
    />
  );
}

function MailReplyCardPage({ conversation, filter, readCacheScope, refreshSignal = 0 }: Props) {
  const { t } = useLingui();
  const shared = useContext(RecruitingReadCacheContext);
  const cache = useRecruitingQueryCache(shared);
  const identity = JSON.stringify([conversation, filter]);
  const key = `${readCacheScope ?? "local"}:mail-replies:${identity}`;
  const read = useInfiniteQuery(
    {
      queryKey: ["recruiting", key],
      initialPageParam: undefined as number | undefined,
      queryFn: ({ pageParam, signal }) =>
        retryTransientRead(
          () =>
            rpc.threads.messages(
              {
                ...conversation,
                mailReplyFor: filter,
                before: pageParam,
                includePeerRuns: true,
              },
              { signal },
            ),
          signal,
        ),
      getNextPageParam: (last) => last.olderCursor ?? undefined,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    },
    cache.client,
  );
  const { refetch } = read;
  useRefreshRevalidation(cache, ["recruiting", key], key, refreshSignal, refetch);
  const messages = (read.data?.pages.flatMap((page) => page.messages) ?? []).sort(
    (a, b) => a.seq - b.seq,
  );
  useEffect(() => {
    const abort = new AbortController();
    let head: { threadId: string; cursor: number } | null = null;
    const queue = createCoalescedRefresh(
      () => {
        void refetch();
      },
      { windowMs: 1000 },
    );
    const readHead = async () => {
      head = await rpc.threads.head(conversation, { signal: abort.signal });
      if (!abort.signal.aborted) queue.request();
      return head;
    };
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: readHead,
      loadHead: readHead,
      currentSnapshot: () => head,
      refresh: readHead,
      subscribe: (cursor) =>
        rpc.threads.subscribe({ ...conversation, cursor }, { signal: abort.signal }),
      applyEvent: (event) => {
        if (head) head = { threadId: head.threadId, cursor: event.seq };
      },
      onEvent: (event) => {
        if (event.type === "thread.cleared") {
          cache.client.removeQueries({ queryKey: ["recruiting", key] });
          queue.request();
        }
        if (event.type === "thread.message.updated") queue.request();
        if (
          event.type === "thread.message.created" &&
          Array.isArray(event.payload.blocks) &&
          event.payload.blocks.some(
            (block) =>
              block &&
              typeof block === "object" &&
              "kind" in block &&
              block.kind === "ask" &&
              "mailReply" in block,
          )
        )
          queue.request();
        if (
          ["run.waiting_input", "run.completed", "run.failed", "run.cancelled"].includes(event.type)
        )
          queue.request();
      },
    }).catch(() => {});
    return () => {
      abort.abort();
      queue.dispose();
    };
  }, [cache, key, refetch]);

  const readError = read.isError ? (
    <RetryNotice onRetry={() => void refetch()}>
      <Trans>Could not load reply drafts.</Trans>
    </RetryNotice>
  ) : null;
  if (read.isError && (!read.data || !isTransientReadError(read.error))) return readError;
  const cards = messages.flatMap((message) =>
    message.blocks.flatMap((block, index) =>
      block.kind === "ask" &&
      block.mailReply &&
      message.runId &&
      block.mailReply.inReplyTo.sourceId === filter.sourceId &&
      block.mailReply.from?.trim().toLowerCase() === filter.mailbox.trim().toLowerCase() &&
      ((filter.threadId && block.mailReply.inReplyTo.threadId === filter.threadId) ||
        filter.emailIds?.includes(block.mailReply.inReplyTo.emailId))
        ? [
            <AskCard
              key={`${message.id}:${index}`}
              draftKey={`${message.id}:${index}`}
              block={block}
              canAnswer={!read.isError && block.mailReply.canAnswer === true}
              onAnswer={async (answer) => {
                await rpc.threads.answer({
                  ...conversation,
                  runId: message.runId!,
                  messageId: message.id,
                  answer,
                });
                void refetch();
              }}
            />,
          ]
        : [],
    ),
  );
  if (!cards.length) return readError;
  return (
    <section aria-label={t`Reply drafts`} className="mt-4 space-y-3">
      {readError}
      {cards}
      {read.hasNextPage ? (
        <Button
          variant="outline"
          disabled={read.isFetching}
          onClick={() => void read.fetchNextPage()}
        >
          <Trans>Earlier drafts</Trans>
        </Button>
      ) : null}
    </section>
  );
}
