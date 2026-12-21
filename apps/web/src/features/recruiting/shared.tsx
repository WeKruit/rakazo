import { Trans, useLingui } from "@lingui/react/macro";
import type {
  RecruitingCorrespondence,
  RecruitingCrmDataInput,
  RecruitingCrmDataOutput,
  RecruitingCrmTarget,
} from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { isCancelledError, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Shimmer } from "../../shared/components/ai/primitives";
import { ARRIVAL_CLASS, STAGGER_MS } from "../../shared/motion";
import { retryTransientRead } from "../../shared/read-retry";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import {
  createRecruitingReadCache,
  recruitingOutageRecoveries,
  rememberRecruitingRead,
  savedRecruitingRead,
} from "../../shared/recruiting-read-cache";
import { rpc } from "../../shared/rpc";

/**
 * Props shared by the role workbench tabs.
 * - `conversation`: the role conversation whose assigned CRM connection authorizes live reads.
 *   Without it, CRM-backed sections render an unavailable state instead of guessing a target.
 * - `refreshSignal`: bump to re-read (e.g. after an agent changed CRM records).
 * - `crmTarget`: the role's CRM binding when the caller already read it (`null` = not bound);
 *   omitted, each tab reads the binding itself.
 * - `readCache`/`readCacheScope`: the Shell's display cache, so revisited tabs render their last
 *   rows at once while fresh reads replace them.
 */
export type RecruitingTabProps = {
  roleId: string;
  spaceId: string;
  conversation?: { groupId: string } | { botId: string };
  refreshSignal?: number;
  crmTarget?: RecruitingCrmTarget | null;
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
};

/** Opens the connections panel; the Shell provides it so every page can offer the fix. */
export const OpenConnectionsContext = createContext<(() => void) | undefined>(undefined);

/** One service connection's state, as an action when the recruiter can fix it. */
export function ConnectionState({
  connection,
}: {
  connection: Pick<RecruitingCorrespondence["connections"][number], "status" | "reconnect">;
}) {
  const openConnections = useContext(OpenConnectionsContext);
  if (connection.status === "configured") return <Trans>Configured</Trans>;
  if (connection.status === "needs_access") return <Trans>Enable for this role</Trans>;
  if (connection.status === "disabled") return <Trans>Disabled</Trans>;
  if (connection.status === "unavailable") return <Trans>Temporarily unavailable</Trans>;
  const label = connection.reconnect ? <Trans>Reconnect</Trans> : <Trans>Connect account</Trans>;
  return openConnections ? (
    <button type="button" className="underline underline-offset-2" onClick={openConnections}>
      {label}
    </button>
  ) : (
    label
  );
}

type CacheSlot = {
  cache?: RecruitingReadCache;
  key?: string;
  /** How long a landed read stays current without a refresh (TanStack staleTime); data that never changes, such as a sent email's body, passes Infinity. */
  staleTime?: number;
};

/**
 * The Shell's display cache for reads every panel repeats, such as the role's CRM binding, so a
 * person or tab opened next renders at once instead of reading the same binding again.
 */
export const RecruitingReadCacheContext = createContext<RecruitingReadCache | undefined>(undefined);

/** Staff pool previews use stored assets only and never select a contact in a role chat. */
export const StoredProfilesOnly = createContext(false);

/** Attach browser focus and connection events for the lifetime of this cache's observers. */
export function useRecruitingQueryCache(shared: RecruitingReadCache | undefined) {
  const [local] = useState(createRecruitingReadCache);
  const cache = shared ?? local;
  useEffect(() => {
    cache.client.mount();
    return () => cache.client.unmount();
  }, [cache]);
  return cache;
}

/** Display-cache slot for one tab read; empty without a Shell scope. */
export function tabCacheSlot(
  props: Pick<RecruitingTabProps, "readCache" | "readCacheScope">,
  identity: unknown,
): CacheSlot {
  return props.readCacheScope
    ? { cache: props.readCache, key: `${props.readCacheScope}:tab:${JSON.stringify(identity)}` }
    : {};
}

/**
 * The key and cache slot of one calibration-round read. The chat and the list it shows build the
 * same read, so with the same cache they share one query.
 */
export function calibrationRoundRead(
  props: Pick<RecruitingTabProps, "readCache" | "readCacheScope">,
  target: { groupId: string } | { botId: string },
  roundId: string | undefined,
) {
  const identity = ["calibrationRound", target, roundId];
  return { key: JSON.stringify(identity), slot: tabCacheSlot(props, identity) };
}

/**
 * One keyed async read; stale responses never overwrite a newer key. With a cache slot, the last
 * data renders at once and the fresh response replaces it; a response issued before the cache
 * was cleared (sign-out, lost access) is discarded. Transient failures retry with backoff while
 * the cached or loading state stays on screen.
 */
/**
 * One keyed read for every recruiting surface. `key` names the data (role, filters, page);
 * `refresh` is the live-update signal for that same data. A refresh revalidates the data under
 * its key instead of starting a read under a new key: the rows already shown stay, a read in
 * flight is kept, and a refresh that arrives during it reads once more after it lands
 * (TanStack Query invalidation with `cancelRefetch: false`,
 * https://tanstack.com/query/v5/docs/framework/react/guides/query-invalidation). Round J/K
 * 12-09: with the signal in the key, a search's once-a-second updates aborted or piled up reads,
 * so Results stayed loading for 22-30 s or showed 13 of 46 saved people.
 */
export function useKeyedRead<T>(
  key: string | null,
  load: (signal?: AbortSignal) => Promise<T>,
  slot: CacheSlot = {},
  refresh?: unknown,
  /** False holds the read without dropping its rows or the read in flight. */
  enabled = true,
) {
  const cache = useRecruitingQueryCache(slot.cache);
  const queryKey = ["recruiting", slot.key ?? key, key];
  const read = useQuery(
    {
      queryKey,
      enabled: key !== null && enabled,
      ...(slot.staleTime !== undefined ? { staleTime: slot.staleTime } : {}),
      // TanStack Query cancels a query on unmount only when its queryFn reads `signal`
      // (https://tanstack.com/query/v5/docs/framework/react/guides/query-cancellation). Forward it
      // only to loaders that take it, so a remount keeps the in-flight read instead of starting
      // a second one; loaders that pass it to their request still stop when left.
      queryFn: (context) => {
        const signal = load.length > 0 ? context.signal : undefined;
        return retryTransientRead(() => load(signal), signal);
      },
    },
    cache.client,
  );
  useRefreshRevalidation(cache, queryKey, key, refresh, read.refetch, enabled);
  useEffect(() => {
    if (read.isSuccess && !read.isPlaceholderData)
      rememberRecruitingRead(slot.cache, slot.key, read.data);
  }, [read.data, read.isSuccess, read.isPlaceholderData, slot.cache, slot.key]);
  const data =
    read.data ?? (slot.key ? (savedRecruitingRead(cache, slot.key) as T | undefined) : undefined);
  const result = {
    loading: key !== null && read.isPending && data === undefined,
    failed: read.isError,
    data: key === null || read.isError ? undefined : data,
    // Only the saved display copy is shown; this page has not answered for the key yet.
    saved: key !== null && read.data === undefined && data !== undefined,
  } as {
    loading: boolean;
    failed: boolean;
    data: T | undefined;
    saved: boolean;
    fetching: boolean;
    error: unknown;
    set: (value: T) => void;
  };
  // Read on demand: TanStack re-renders only for the result fields a caller reads, and a caller
  // that reads `isFetching` re-renders on every fetch change.
  Object.defineProperty(result, "fetching", { get: () => read.isFetching });
  Object.defineProperty(result, "error", { get: () => read.error });
  /** An action's reply that already carries the updated data replaces it under the same key. */
  result.set = (value: T) => cache.client.setQueryData(queryKey, value);
  return result;
}

/**
 * The keyed read for a paged list: `key` names the list, `loadPage` reads one page after a
 * cursor, and `loadMore` appends the next page. A live refresh revalidates the pages already
 * loaded under the same key (TanStack Query infinite queries,
 * https://tanstack.com/query/v5/docs/framework/react/guides/infinite-queries), so appended rows
 * stay on screen instead of the list starting over at its first page.
 */
export function useKeyedPages<P, C>(
  key: string | null,
  loadPage: (cursor: C | undefined, signal?: AbortSignal) => Promise<P>,
  nextCursor: (page: P) => C | null | undefined,
  slot: CacheSlot & { candidateScope?: string } = {},
  refresh?: unknown,
) {
  const cache = useRecruitingQueryCache(slot.cache);
  const queryKey = ["recruiting", slot.candidateScope ?? slot.key ?? key, key, "pages"];
  const read = useInfiniteQuery(
    {
      queryKey,
      enabled: key !== null,
      meta: slot.candidateScope ? { candidateScope: slot.candidateScope } : undefined,
      initialPageParam: undefined as C | undefined,
      queryFn: (context) => {
        const signal = loadPage.length > 1 ? context.signal : undefined;
        return retryTransientRead(
          () => loadPage(context.pageParam as C | undefined, signal),
          signal,
        );
      },
      getNextPageParam: (page: P) => nextCursor(page) ?? undefined,
    },
    cache.client,
  );
  useRefreshRevalidation(cache, queryKey, key, refresh, read.refetch);
  const pages = key === null ? undefined : read.data?.pages;
  const base = {
    pages,
    loading: key !== null && read.isPending,
    failed:
      (!!slot.candidateScope && pages?.length === 0) ||
      (read.isError && (!read.isFetchNextPageError || !pages)),
    hasMore: key !== null && read.hasNextPage,
    loadMore: () => {
      if (read.hasNextPage && !read.isFetching) void read.fetchNextPage({ cancelRefetch: false });
    },
    loadingMore: !!pages && read.isFetching,
    moreFailed: read.isFetchNextPageError && !!pages,
  };
  const result = base as typeof base & { fetching: boolean; error: unknown };
  // Read on demand, as in useKeyedRead: only a caller that reads them re-renders on fetch changes.
  Object.defineProperty(result, "fetching", { get: () => read.isFetching });
  Object.defineProperty(result, "error", { get: () => read.error });
  return result;
}

/**
 * Queries a revalidation started in the current effect flush. Several views that share one query
 * see the same change in the same commit: the first starts the read, which already includes the
 * change, so the others neither start another nor queue a trailing one.
 */
const startedThisFlush = new Set<object>();

/**
 * A live-update signal for a query whose key names its data: a new signal for the same key
 * revalidates it in place (a list, an infinite list or a single read), keeps a fetch in flight
 * and reads once more after it lands. A new key reads by itself.
 */
export function useRefreshRevalidation(
  cache: RecruitingReadCache,
  queryKey: readonly unknown[],
  key: string | null,
  refresh: unknown,
  refetch: (options: { cancelRefetch: boolean }) => unknown,
  enabled = true,
) {
  const liveEnabled = useRef(enabled);
  liveEnabled.current = enabled;
  const refreshKey = JSON.stringify([key, refresh ?? null]);
  const seenRefresh = useRef(refreshKey);
  const seenRecoveries = useRef(recruitingOutageRecoveries());
  useEffect(() => {
    const previous = seenRefresh.current;
    seenRefresh.current = refreshKey;
    const recoveries = recruitingOutageRecoveries();
    const recovered = recoveries !== seenRecoveries.current;
    seenRecoveries.current = recoveries;
    if (key === null || previous === refreshKey || JSON.parse(previous)[0] !== key) return;
    // Back from an outage: a read from before it may never answer, so it starts again.
    if (recovered && liveEnabled.current) return void refetch({ cancelRefetch: true });
    // Refetch through the hook's own observer: a scoped clear may have removed the query this
    // render built, and the observer builds it again where an invalidation would find nothing.
    const revalidate = () =>
      liveEnabled.current
        ? void refetch({ cancelRefetch: false })
        : void cache.client.invalidateQueries({ queryKey, exact: true });
    const query = cache.client.getQueryCache().find({ queryKey, exact: true });
    if (query && startedThisFlush.has(query)) return;
    const inFlight = query?.state.fetchStatus === "fetching" ? query.promise : undefined;
    if (!inFlight) {
      if (query && startedThisFlush.size === 0) queueMicrotask(() => startedThisFlush.clear());
      if (query) startedThisFlush.add(query);
      return revalidate();
    }
    let active = true;
    const afterRead = () => {
      if (active) revalidate();
    };
    void inFlight.then(afterRead, (error) => {
      if (!isCancelledError(error)) afterRead();
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);
}

export type RoleCrm =
  | { status: "loading" | "failed" | "unbound" | "unavailable" }
  | {
      status: "ready";
      target: RecruitingCrmTarget;
      conversation: { groupId: string } | { botId: string };
    };

/**
 * The role's verified CRM binding: the one the caller already holds, otherwise read from the
 * role's stored candidate page.
 */
export function useRoleCrm(props: RecruitingTabProps, reload = 0): RoleCrm {
  const { roleId, spaceId, conversation, refreshSignal = 0, crmTarget } = props;
  const known = crmTarget !== undefined;
  const shared = useContext(RecruitingReadCacheContext);
  const key = known ? null : JSON.stringify([spaceId, roleId]);
  const read = useKeyedRead(
    key,
    () => rpc.recruiting.listCandidates({ roleId, limit: 1 }),
    shared && key ? { cache: shared, key: `role-crm:${key}` } : {},
    [refreshSignal, reload],
  );
  if (!known && read.loading) return { status: "loading" };
  if (!known && read.failed) return { status: "failed" };
  const target = known ? crmTarget : read.data?.crmTarget?.target;
  if (!target) return { status: "unbound" };
  if (!conversation) return { status: "unavailable" };
  return { status: "ready", target, conversation };
}

type CrmOperation = Exclude<RecruitingCrmDataInput["operation"], "memberships">;
type CrmInput<O extends CrmOperation> = Omit<
  Extract<RecruitingCrmDataInput, { operation: O }>,
  "operation" | "serverId" | "serverRevision" | "organizationId"
>;
type CrmRequest<O extends CrmOperation> = Extract<RecruitingCrmDataInput, { operation: O }> &
  ({ groupId: string } | { botId: string });
type CrmScope = Pick<RecruitingTabProps, "spaceId" | "readCache" | "readCacheScope"> & {
  refreshSignal?: number;
  reload?: number;
};

export function candidatePageSlot(crm: RoleCrm, scope: CrmScope) {
  if (crm.status !== "ready") return {};
  const { mcpServerId, serverRevision, organizationId, crmRoleId } = crm.target;
  const binding = [
    scope.spaceId,
    crm.conversation,
    mcpServerId,
    serverRevision,
    organizationId,
    crmRoleId,
  ];
  return {
    cache: scope.readCache,
    candidateScope: `${scope.readCacheScope ?? ""}:candidates:${JSON.stringify(binding)}`,
  };
}

function crmRequest<O extends CrmOperation>(
  crm: RoleCrm,
  operation: O,
  input: CrmInput<O> | null,
): CrmRequest<O> | null {
  return crm.status === "ready" && input
    ? ({
        ...crm.conversation,
        ...input,
        operation,
        serverId: crm.target.mcpServerId,
        serverRevision: crm.target.serverRevision,
        organizationId: crm.target.organizationId,
      } as CrmRequest<O>)
    : null;
}

async function readCrm<O extends CrmOperation>(pinned: CrmRequest<O>, signal?: AbortSignal) {
  const request = pinned as CrmRequest<CrmOperation>;
  const value = await rpc.recruiting.crmData(request, { signal });
  if (
    value.operation !== request.operation ||
    ("source" in value &&
      (value.source.serverId !== request.serverId ||
        value.source.organizationId !== request.organizationId))
  )
    throw new Error("CRM scope changed");
  return value as Extract<RecruitingCrmDataOutput, { operation: O }>;
}

/** A live CRM read pinned to the role's bound source and organization. */
export function useCrmData<O extends CrmOperation>(
  crm: RoleCrm,
  operation: O,
  input: CrmInput<O> | null,
  scope: CrmScope,
) {
  const request = crmRequest(crm, operation, input);
  const shared = useContext(RecruitingReadCacheContext);
  const slot = request ? tabCacheSlot(scope, ["crm", scope.spaceId, request]) : {};
  return useKeyedRead(
    request ? JSON.stringify([scope.spaceId, request]) : null,
    () => readCrm(request!),
    // A panel without its own scope (a person's detail) still shows the last answer at once.
    !slot.cache && request && shared
      ? { cache: shared, key: `crm:${JSON.stringify([scope.spaceId, request])}` }
      : slot,
    [scope.refreshSignal, scope.reload],
  );
}

/** First page size of every paged workbench list; more rows load on request. */
export const FIRST_PAGE = 25;
type PagedOperation = "candidates" | "important" | "roleCampaigns" | "roleMail" | "campaignLeads";
type PagedItem = { candidateId: string } | { id: string };
/** A cursor is preferred when the API returns one; older APIs page by offset only. */
type PagedPage = {
  offset?: number;
  items: PagedItem[];
  nextOffset: number | null;
  nextCursor?: string | null;
};
type NextPage = { cursor: string } | { offset: number } | null;
const itemId = (item: PagedItem) => ("id" in item ? item.id : item.candidateId);
const nextPage = (page: PagedPage): NextPage =>
  page.nextCursor
    ? { cursor: page.nextCursor }
    : page.nextOffset !== null
      ? { offset: page.nextOffset }
      : null;

/**
 * A paged CRM list: the first small page renders (from cache when revisited) and `loadMore`
 * appends the next page through the API's cursor, or its limit/offset parameters without one.
 */
export function useCrmPages<O extends PagedOperation>(
  crm: RoleCrm,
  operation: O,
  input: Omit<CrmInput<O>, "limit" | "offset"> | null,
  scope: CrmScope,
) {
  type Page = Extract<RecruitingCrmDataOutput, { operation: O }>;
  const pageInput = input ? ({ ...input, limit: FIRST_PAGE } as CrmInput<O>) : null;
  const request = crmRequest(crm, operation, pageInput);
  const read = useKeyedPages<PagedPage, Exclude<NextPage, null>>(
    request ? JSON.stringify([scope.spaceId, request]) : null,
    async (next, signal) =>
      (await readCrm({ ...request!, ...next } as CrmRequest<O>, signal)) as unknown as PagedPage,
    nextPage,
    operation === "candidates"
      ? request
        ? candidatePageSlot(crm, scope)
        : { cache: scope.readCache }
      : request
        ? tabCacheSlot(scope, ["crm-pages", scope.spaceId, request])
        : {},
    [scope.refreshSignal, scope.reload],
  );
  const pages = read.pages ?? [];
  const seen = new Set<string>();
  const items = pages.flatMap((page) =>
    page.items.filter((item) => !seen.has(itemId(item)) && Boolean(seen.add(itemId(item)))),
  );
  const itemOffsets = new Map<string, number>(
    pages.flatMap((page) =>
      typeof page.offset === "number"
        ? page.items.map((item): [string, number] => [itemId(item), page.offset!])
        : [],
    ),
  );
  const merged = pages[0] && { ...pages[0], items };
  return {
    loading: read.loading,
    failed: read.failed,
    data: merged as unknown as Page | undefined,
    itemOffsets,
    hasMore: read.hasMore,
    loadMore: read.loadMore,
    loadingMore: read.loadingMore,
    moreFailed: read.moreFailed,
  };
}

/** Most rows a tab reads to total a status; past this the counts say they are partial. */
const COUNT_ROWS = 1_000;
const COUNT_PAGE = 50;

/**
 * Totals the role's CRM candidates by a field over every page (the list itself stays paged),
 * because the CRM returns no per-status totals.
 */
export function useCrmCandidateCounts(
  crm: RoleCrm,
  input: { crmRoleId: string } | null,
  scope: CrmScope,
  field: (
    item: Extract<RecruitingCrmDataOutput, { operation: "candidates" }>["items"][number],
  ) => string,
) {
  const request = crmRequest(crm, "candidates", input ? { ...input, limit: COUNT_PAGE } : null);
  return useKeyedRead(
    request ? JSON.stringify(["counts", scope.spaceId, request]) : null,
    async () => {
      const counts = new Map<string, number>();
      let rows = 0;
      let next: NextPage = null;
      do {
        const page: Extract<RecruitingCrmDataOutput, { operation: "candidates" }> = await readCrm({
          ...request!,
          ...next,
        } as CrmRequest<"candidates">);
        for (const item of page.items) {
          const key = field(item);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        rows += page.items.length;
        next = page.items.length ? nextPage(page as unknown as PagedPage) : null;
      } while (next && rows < COUNT_ROWS);
      return { counts, complete: next === null };
    },
    request ? tabCacheSlot(scope, ["crm-counts", scope.spaceId, request]) : {},
    [scope.refreshSignal, scope.reload],
  );
}

/** "Load more" for a paged list; nothing once every row is shown. */
export function LoadMore({
  pages,
}: {
  pages: {
    hasMore: boolean;
    loadMore: () => void;
    loadingMore: boolean;
    moreFailed: boolean;
  };
}) {
  if (!pages.hasMore) return null;
  return (
    <div className="mt-3 space-y-2">
      {pages.moreFailed ? (
        <TabNotice alert>
          <Trans>Could not load candidate records. Try refreshing.</Trans>
        </TabNotice>
      ) : null}
      <Button
        variant="outline"
        size="sm"
        disabled={pages.loadingMore}
        aria-busy={pages.loadingMore || undefined}
        onClick={pages.loadMore}
      >
        <Trans>Load more</Trans>
      </Button>
    </div>
  );
}

/** Saved correspondence reads (mailbox, calendar, contact lookups) of the role conversation. */
export function useSavedCorrespondence(
  props: RecruitingTabProps,
  view: "inbox" | "interview" | "contacts",
) {
  const { conversation, spaceId, roleId, refreshSignal } = props;
  return useKeyedRead<RecruitingCorrespondence>(
    conversation ? JSON.stringify([spaceId, roleId, conversation, view]) : null,
    async () => {
      const value = await rpc.recruiting.correspondence({ ...conversation!, view, limit: 200 });
      // A conversation bound to a different role must not leak into this role's tab.
      if (value.roleId !== null && value.roleId !== roleId)
        return {
          ...value,
          emails: [],
          events: [],
          contacts: [],
          history: [],
          status: "empty" as const,
        };
      const cursors = new Set<string>();
      while (value.nextCursor) {
        const cursor = value.nextCursor;
        if (cursors.has(cursor)) throw new Error("Correspondence cursor did not advance");
        cursors.add(cursor);
        const page = await rpc.recruiting.correspondence({
          ...conversation!,
          view,
          limit: 200,
          cursor,
        });
        if (page.roleId !== value.roleId) throw new Error("Correspondence role changed");
        value.emails.push(...page.emails);
        value.events.push(...page.events);
        value.contacts.push(...page.contacts);
        value.nextCursor = page.nextCursor;
        value.partial = page.partial;
      }
      return value;
    },
    tabCacheSlot(props, ["correspondence", spaceId, roleId, conversation, view]),
    refreshSignal,
  );
}

/** Same trim/default semantics as the CRM's role key, used to match tracking rows to the role. */
export function crmRoleKey(target: Pick<RecruitingCrmTarget, "clientLabel" | "roleLabel">) {
  const client = target.clientLabel.replace(/^ +| +$/g, "");
  const role = target.roleLabel.replace(/^ +| +$/g, "");
  return client && role ? `${role} (${client})` : role || client || "No role";
}

/** Stored CRM status strings are snake_case codes; show them as words without reinterpreting. */
export function statusText(value: string | null | undefined) {
  if (!value) return "—";
  const words = value.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "—";
}

export function formatDate(value: string | null | undefined) {
  return value ? new Date(value).toLocaleString() : "—";
}

/** Skeleton rows while a tab's first read is in flight. */
export function TabLoading() {
  const { t } = useLingui();
  return (
    <div role="status" aria-label={t`Loading…`} className="space-y-2 py-4">
      {[0, 1, 2].map((row) => (
        <div key={row} className="h-9 rounded-md bg-muted motion-safe:animate-pulse" />
      ))}
      <p className="text-sm">
        <Shimmer>{t`Loading…`}</Shimmer>
      </p>
    </div>
  );
}

export function TabNotice({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p
      role={alert ? "alert" : undefined}
      className={`py-6 text-sm ${alert ? "text-destructive" : "text-muted-foreground"}`}
    >
      {children}
    </p>
  );
}

/** The role-level CRM gate every CRM-backed tab shares. */
export function CrmGate({ crm }: { crm: RoleCrm }) {
  if (crm.status === "loading") return <TabLoading />;
  if (crm.status === "failed")
    return (
      <TabNotice alert>
        <Trans>Could not load candidate records. Try refreshing.</Trans>
      </TabNotice>
    );
  if (crm.status === "unavailable")
    return (
      <TabNotice>
        <Trans>Open the role conversation to see its candidates.</Trans>
      </TabNotice>
    );
  return null;
}

export function TabHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </header>
  );
}

/** Fades in rows that join a list after it first rendered, one after another in list order. */
export function useArrivals(keys: readonly string[] | undefined) {
  const seen = useRef<Set<string> | null>(null);
  const delays = new Map<string, number>();
  if (seen.current && keys) {
    let next = 0;
    for (const key of keys)
      if (!seen.current.has(key)) delays.set(key, Math.min(next++ * STAGGER_MS, 2000));
  }
  useEffect(() => {
    if (keys) seen.current = new Set([...(seen.current ?? []), ...keys]);
  }, [keys]);
  return (key: string) => {
    const delay = delays.get(key);
    return delay === undefined
      ? {}
      : { className: ARRIVAL_CLASS, style: { animationDelay: `${delay}ms` } };
  };
}
