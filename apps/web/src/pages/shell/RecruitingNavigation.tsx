import { Trans, useLingui } from "@lingui/react/macro";
import type { BotSection, Group, RecruitingCrmDataOutput } from "@rakazo/contracts";
import { RECRUITING_GLOBAL_AGENT_NAME } from "@rakazo/core";
import { Button, cn, Input, Skeleton } from "@rakazo/ui-web";
import {
  CalendarDays,
  Inbox,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  PlusCircle,
  Search,
  Send,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ListPager } from "../../components/ListPager";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { groupIsWorking } from "../../lib/bot-run-status";
import { memoWithLatestHandlers } from "../../lib/memo-latest";
import { retryTransientRead } from "../../lib/read-retry";
import type { RecruitingReadCache } from "../../lib/recruiting-read-cache";
import { rememberRecruitingRead, savedRecruitingRead } from "../../lib/recruiting-read-cache";
import { rpc } from "../../lib/rpc";
import type { ContextMenuPosition } from "../BotContextMenu";
import type { CrmBrowseSelection } from "../RecruitingPanel";
import { SearchRequestProgress } from "../recruiting/SearchRequestProgress";
import { ARCHIVED_GROUPS_PER_PAGE } from "./useShellRoster";

export type RecruitingWorkspaceView =
  | "home"
  | "roles"
  | "conversation"
  | "results"
  | "brief"
  | "feedback"
  | "shortlist"
  | "contacts"
  | "sequence"
  | "inbox"
  | "interview"
  | "analytics"
  | "workflow"
  | "routines"
  | "tasks";

/** Whether two CRM role reads belong to the same user and Space (scope is [user, Space, thread]). */
function sameAccount(previousKey: string, nextKey: string) {
  const account = (key: string) => {
    try {
      const [scope] = JSON.parse(key) as [unknown];
      if (typeof scope !== "string") return undefined;
      const [userId, spaceId] = JSON.parse(scope) as unknown[];
      return typeof userId === "string" && typeof spaceId === "string"
        ? JSON.stringify([userId, spaceId])
        : undefined;
    } catch {
      return undefined;
    }
  };
  const previous = account(previousKey);
  return previous !== undefined && previous === account(nextKey);
}

/** The supplied WeKruit /hire navigation over native recruiting conversations. */
/** The role waits on the recruiter: a confirmation, an answer, or a paused reply. */
/** Opened from its proxy; the server has not created it yet. */
function creating(group: Group) {
  return !group.threadId;
}

function waitsOnUser(group: Group) {
  return Boolean(group.attention ?? group.needsInput);
}

// The shell re-renders on every panel or person change; the role list only when its data does.
export const RecruitingNavigation = memoWithLatestHandlers(function RecruitingNavigation({
  groups,
  archivedGroups,
  archivedGroupTotal,
  archivedGroupPage,
  onArchivedGroupPage,
  archivedOpen,
  groupId,
  query,
  canCreateRole,
  onQueryChange,
  view,
  onView,
  onCollapse,
  onOpenRole,
  onNewRole,
  canCreateRoleFrom,
  onNewRoleFrom,
  onRoleMenu,
  onToggleArchived,
  onRestoreRole,
  crmContext,
  crmSelection,
  onOpenCrmRole,
  loading = false,
  onPrefetchRole,
  onGlobalChat,
  viewHref,
  kruitHref,
  kruitCurrent,
  kruitDisabled,
  inboxUnread,
  onAllRoles,
  onViewAllRoles,
  onSearch,
  compact = false,
  clients = [],
}: {
  /** The role list has not arrived yet. */
  loading?: boolean;
  onGlobalChat?: () => void;
  viewHref: (view: RecruitingWorkspaceView) => string;
  kruitHref?: string;
  kruitCurrent?: boolean;
  kruitDisabled?: boolean;
  inboxUnread?:
    | { status: "loading" | "failed" }
    | { status: "ready"; count: number; partial: boolean };
  onAllRoles?: () => void;
  onViewAllRoles?: () => void;
  onSearch?: () => void;
  compact?: boolean;
  /** Sections a recruiter named as clients; each role shows its own. */
  clients?: readonly BotSection[];
  /** Hover or focus on a role: start reading its conversation before the click. */
  onPrefetchRole?: (id: string) => void;
  crmContext?: {
    target: ArtifactTarget;
    scope: string;
    cache: RecruitingReadCache;
    refreshSignal?: number;
  };
  crmSelection?: CrmBrowseSelection;
  onOpenCrmRole?: (selection: CrmBrowseSelection, groupId?: string) => void;
  groups: Group[];
  archivedGroups: Group[];
  /** Every archived role; `archivedGroups` holds only the page in view. */
  archivedGroupTotal: number;
  archivedGroupPage: number;
  onArchivedGroupPage: (page: number) => void;
  archivedOpen: boolean;
  groupId?: string;
  query: string;
  canOpenDashboard: boolean;
  canCreateRole: boolean;
  onQueryChange: (query: string) => void;
  view: RecruitingWorkspaceView;
  onView: (view: RecruitingWorkspaceView) => void;
  onCollapse: () => void;
  onOpenRole: (id: string) => void;
  onNewRole: () => void;
  canCreateRoleFrom: (id: string) => boolean;
  onNewRoleFrom: (id: string) => void;
  onRoleMenu: (id: string, anchor: HTMLButtonElement, position: ContextMenuPosition) => void;
  onToggleArchived: () => void;
  onRestoreRole: (id: string) => void;
}) {
  const { t, i18n } = useLingui();
  const [crmRetry, setCrmRetry] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  type CrmRole = Extract<RecruitingCrmDataOutput, { operation: "roles" }>["items"][number] & {
    selection: CrmBrowseSelection;
    organizationName: string;
  };
  const crmKey = JSON.stringify([crmContext?.scope, crmContext?.target, crmRetry]);
  const [crm, setCrm] = useState<{
    key: string;
    roles: CrmRole[];
    loading?: boolean;
    /** This account's roles were read at least once; a later refresh keeps them on screen. */
    settled?: boolean;
    /** Another conversation's list for the same account, shown until this one returns. */
    stale?: boolean;
    failed?: boolean;
    unavailable?: boolean;
  }>();
  // A recruiting change asks for fresh roles and restarts the read (TanStack Query's
  // cancelRefetch). Until this account's roles were read once, a change instead waits for the
  // read in flight and reads again after it: a busy search changes data faster than this read
  // returns, and restarting it every time left the list loading forever.
  const [crmReread, setCrmReread] = useState(0);
  const crmRereads = useRef(0);
  const crmInFlight = useRef(false);
  const crmRefreshPending = useRef(false);
  const crmSettledKey = useRef<string | undefined>(undefined);
  const refreshSignal = crmContext?.refreshSignal;
  const seenRefresh = useRef({ refreshSignal, crmKey });
  useEffect(() => {
    const seen = seenRefresh.current;
    seenRefresh.current = { refreshSignal, crmKey };
    // A new scope already starts its own read.
    if (refreshSignal === seen.refreshSignal || crmKey !== seen.crmKey) return;
    if (crmInFlight.current && crmSettledKey.current !== crmKey) crmRefreshPending.current = true;
    else setCrmReread((value) => value + 1);
  }, [refreshSignal, crmKey]);
  useEffect(() => {
    if (!crmContext) return;
    let cancelled = false;
    const abort = new AbortController();
    const { cache, scope, target } = crmContext;
    const epoch = cache.epoch;
    // A sibling read that invalidated this scope in flight is read again a few times, then
    // leaves a retryable failure rather than a spinner.
    const invalidated = () => {
      if (cache.epoch === epoch) return false;
      crmInFlight.current = false;
      if (crmRereads.current < 3) {
        crmRereads.current++;
        setCrmReread((value) => value + 1);
      } else setCrm({ key: crmKey, roles: [], failed: true });
      return true;
    };
    const cacheKey = `${scope}:crm:roles`;
    const cached = savedRecruitingRead(cache, cacheKey) as CrmRole[] | undefined;
    crmInFlight.current = true;
    crmRefreshPending.current = false;
    const finished = () => {
      crmInFlight.current = false;
      if (!crmRefreshPending.current) return;
      crmRefreshPending.current = false;
      setCrmReread((value) => value + 1);
    };
    setCrm((previous) => {
      const keepPrevious =
        !cached && previous && !previous.failed && sameAccount(previous.key, crmKey);
      return {
        key: crmKey,
        roles: cached ?? (keepPrevious ? previous.roles : []),
        stale: !cached && Boolean(keepPrevious),
        settled: Boolean(cached) || Boolean(keepPrevious && previous.settled),
        loading: true,
      };
    });
    void retryTransientRead(
      () => rpc.recruiting.crmData({ ...target, operation: "memberships" }),
      abort.signal,
    )
      .then(async (result) => {
        if (cancelled || invalidated()) return;
        if (result.operation !== "memberships") throw new Error("Unexpected CRM response");
        const lists = await Promise.all(
          result.sources.flatMap((source) =>
            source.status === "ready"
              ? source.memberships.map(async (membership) => {
                  const selection = {
                    serverId: source.serverId,
                    serverRevision: source.serverRevision,
                    organizationId: membership.organizationId,
                  };
                  const roles = await retryTransientRead(
                    () => rpc.recruiting.crmData({ ...target, ...selection, operation: "roles" }),
                    abort.signal,
                  );
                  if (
                    roles.operation !== "roles" ||
                    roles.source.serverId !== source.serverId ||
                    roles.source.serverRevision !== source.serverRevision ||
                    roles.source.organizationId !== membership.organizationId
                  )
                    throw new Error("CRM scope changed");
                  return roles.items.map((role) => ({
                    ...role,
                    selection: { ...selection, crmRoleId: role.crmRoleId },
                    organizationName: membership.name ?? source.name,
                  }));
                })
              : [],
          ),
        );
        if (cancelled || invalidated()) return;
        const roles = lists.flat();
        crmRereads.current = 0;
        crmSettledKey.current = crmKey;
        rememberRecruitingRead(cache, cacheKey, roles, epoch);
        setCrm({
          key: crmKey,
          roles,
          settled: true,
          unavailable: result.sources.some((source) => source.status === "unavailable"),
        });
        finished();
      })
      .catch(() => {
        if (cancelled || invalidated()) return;
        setCrm({ key: crmKey, roles: [], failed: true });
        finished();
      });
    return () => {
      cancelled = true;
      crmInFlight.current = false;
      abort.abort();
    };
  }, [crmKey, crmReread]);
  const currentCrm = crm?.key === crmKey ? crm : undefined;
  // Routing uses only this conversation's own (or cached) roles, never a stale placeholder.
  const routableCrmRoles = currentCrm?.stale ? [] : (currentCrm?.roles ?? []);
  // E16: the role's facts in one line, read from the same records as the run facts.
  const activityOf = (group: Group) => {
    if (creating(group)) return null;
    const state = waitsOnUser(group)
      ? group.attention === "approval"
        ? t`Needs confirmation`
        : t`Needs input`
      : group.progress?.limit === "provider"
        ? t`The search service declined payment`
        : group.progress?.limit === "request_budget"
          ? t`Search budget needs review`
          : group.progress?.limit === "cost" || group.progress?.limit === "account"
            ? t`Spending limit reached`
            : group.progress?.limit === "time"
              ? t`Time limit reached`
              : group.progress?.stopped
                ? t`Search stopped`
                : group.progress?.unconfirmedSearch
                  ? t`Search receipt unconfirmed`
                  : group.searching && !group.progress?.searchDelivery
                    ? t`Searching…`
                    : null;
    const progress = group.progress;
    const shown =
      progress && (progress.target !== null || progress.searchDelivery) ? (
        <SearchRequestProgress progress={progress} />
      ) : null;
    if (!state && !shown) return null;
    return (
      <span
        data-testid="role-activity"
        className="block truncate text-xs font-normal text-muted-foreground"
      >
        {state}
        {state && shown ? " · " : null}
        {shown}
      </span>
    );
  };
  // Roles waiting on the recruiter come first; the rest keep their order.
  const clientOf = (group: Group) => clients.find((client) => client.id === group.sectionId)?.name;
  const visibleGroups = groups
    .filter((group) =>
      `${group.name} ${clientOf(group) ?? ""}`
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(creating(b)) - Number(creating(a)) ||
        Number(waitsOnUser(b)) - Number(waitsOnUser(a)) ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    )
    .slice(0, query.trim() ? undefined : 5);
  const unlinkedCrmRoles = (currentCrm?.roles ?? []).filter(
    (role) =>
      !groups.some(
        (group) =>
          group.crmRoleReference?.sourceId === role.selection.serverId &&
          group.crmRoleReference.organizationId === role.selection.organizationId &&
          group.crmRoleReference.crmRoleId === role.crmRoleId,
      ) &&
      `${role.roleLabel} ${role.clientLabel}`
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
  );
  const shownCrmRoles = unlinkedCrmRoles.slice(
    0,
    query.trim() ? undefined : Math.max(0, 5 - visibleGroups.length),
  );
  const titleCounts = new Map<string, number>();
  for (const group of groups) {
    const title = group.name.trim().toLocaleLowerCase();
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }
  const destinations = [
    { view: "contacts", label: t`Candidates`, Icon: Users },
    { view: "sequence", label: t`Sequence`, Icon: Send },
    { view: "inbox", label: t`Inbox`, Icon: Inbox },
    { view: "interview", label: t`Interview`, Icon: CalendarDays },
  ] as const;
  // Kruit and "All roles" each mark a different kind of page, so only one is ever current.
  const workspaceView = [
    "roles",
    "shortlist",
    "contacts",
    "sequence",
    "inbox",
    "interview",
    "analytics",
  ].includes(view);
  return (
    <div
      className="hire-navigation flex min-h-0 flex-1 flex-col"
      data-testid="recruiting-navigation"
      data-compact={compact || undefined}
    >
      <div className="hire-brand-row">
        <button
          type="button"
          className="hire-brand"
          aria-label={t`WeKruit home`}
          aria-current={view === "home" ? "page" : undefined}
          onClick={() => onView("home")}
        >
          <img className="hire-brand-logo" src="/wekruit-logo.png" alt="" aria-hidden="true" />
          <span className="text-start">
            WeKruit<span className="block text-xs font-normal tracking-normal">Headhunter</span>
          </span>
        </button>
        <button
          type="button"
          className="hire-sidebar-collapse"
          aria-label={compact ? t`Expand navigation` : t`Collapse navigation`}
          title={compact ? t`Expand navigation` : t`Collapse navigation`}
          onClick={onCollapse}
        >
          <PanelLeft size={17} aria-hidden="true" />
        </button>
      </div>
      {onSearch ? (
        <Button
          variant="outline"
          aria-label={t`Search`}
          title={t`Search`}
          className="hire-global-search mx-2 mb-2 justify-start gap-2 text-muted-foreground"
          onClick={onSearch}
        >
          <Search size={15} aria-hidden />
          <span className="hire-nav-label">
            <Trans>Search</Trans>
          </span>
          <span className="hire-search-shortcut ms-auto text-xs" aria-hidden>
            ⌘ K / Ctrl K
          </span>
        </Button>
      ) : null}
      <nav aria-label={t`Recruiting workspace`} className="hire-nav">
        <Button
          variant="ghost"
          aria-current={kruitCurrent ? "page" : undefined}
          role="link"
          aria-label={RECRUITING_GLOBAL_AGENT_NAME}
          title={RECRUITING_GLOBAL_AGENT_NAME}
          render={<a href={kruitHref} />}
          nativeButton={false}
          disabled={kruitDisabled}
          onClick={(event) => {
            if (
              event.button === 0 &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey &&
              onGlobalChat
            ) {
              event.preventDefault();
              onGlobalChat();
            }
          }}
        >
          <MessageSquare size={18} aria-hidden="true" />
          <span className="hire-nav-label">{RECRUITING_GLOBAL_AGENT_NAME}</span>
        </Button>
        {destinations.map(({ view: target, label, Icon }) => (
          <Button
            key={target}
            variant="ghost"
            aria-current={
              view === target ||
              (target === "contacts" && view === "shortlist") ||
              (target === "sequence" && view === "analytics")
                ? "page"
                : undefined
            }
            role="link"
            aria-label={label}
            title={label}
            aria-description={
              target === "inbox"
                ? inboxUnread?.status === "ready"
                  ? `${inboxUnread.count} ${t`unread threads in saved mail`}${inboxUnread.partial ? ` · ${t`Partial coverage`}` : ""}`
                  : inboxUnread?.status === "failed"
                    ? t`Unread status unavailable`
                    : undefined
                : undefined
            }
            render={<a href={viewHref(target)} />}
            nativeButton={false}
            onClick={(event) => {
              if (
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey
              ) {
                event.preventDefault();
                onView(target);
              }
            }}
          >
            <Icon size={18} aria-hidden="true" />
            <span className="hire-nav-label">{label}</span>
            {target === "inbox" && inboxUnread?.status === "ready" && inboxUnread.count > 0 ? (
              <span
                aria-hidden="true"
                className="hire-inbox-badge ms-auto text-xs tabular-nums"
                title={t`Unread threads in saved mail`}
              >
                {inboxUnread.count}
                {inboxUnread.partial ? "+" : ""}
              </span>
            ) : target === "inbox" && inboxUnread?.status === "failed" ? (
              <span
                aria-hidden="true"
                className="ms-auto text-muted-foreground"
                title={t`Unread status unavailable`}
              >
                —
              </span>
            ) : null}
          </Button>
        ))}
      </nav>
      <div className="hire-role-heading flex items-center justify-between">
        <Trans>Roles</Trans>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t`Search roles`}
            aria-expanded={searchOpen || !!query}
            onClick={() => setSearchOpen((value) => !value)}
          >
            <Search size={15} aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t`New role`}
            disabled={!canCreateRole}
            onClick={onNewRole}
          >
            <PlusCircle size={16} aria-hidden="true" />
          </Button>
        </div>
      </div>
      {searchOpen || query ? (
        <div className="relative mx-1 mb-2">
          <Search
            className="pointer-events-none absolute start-3 top-2 text-muted-foreground"
            size={15}
            aria-hidden="true"
          />
          <Input
            aria-label={t`Search roles`}
            placeholder={t`Search roles`}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            autoFocus
            className="h-8 rounded-lg border-sidebar-border bg-transparent ps-9 text-xs"
          />
          {query ? (
            <Button
              className="absolute end-0 top-0"
              size="icon-xs"
              variant="ghost"
              aria-label={t`Clear role search`}
              onClick={() => onQueryChange("")}
            >
              ×
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="rk-scroll min-h-0 flex-1 space-y-1 overflow-y-auto">
        {loading ? (
          <div role="status" aria-label={t`Loading roles…`} className="space-y-1 px-2.5">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex min-h-9 items-center gap-3">
                <Skeleton className="size-2 rounded-full" />
                <Skeleton className="h-3 flex-1" />
              </div>
            ))}
          </div>
        ) : currentCrm?.loading && !currentCrm.settled && currentCrm.roles.length === 0 ? (
          <p role="status" className="px-3 text-xs text-muted-foreground">
            <Trans>Loading roles…</Trans>
          </p>
        ) : null}
        {currentCrm?.failed || currentCrm?.unavailable ? (
          <p role="alert" className="px-3 text-xs">
            <Trans>Could not read candidate records.</Trans>{" "}
            <button
              type="button"
              className="underline"
              onClick={() => setCrmRetry((value) => value + 1)}
            >
              <Trans>Try again</Trans>
            </button>
          </p>
        ) : null}
        <nav aria-label={t`Role conversations`} className="space-y-1">
          <Button
            variant="ghost"
            className="hire-role-button w-full justify-start px-2.5 text-sm font-normal"
            aria-current={workspaceView && !groupId && !crmSelection ? "page" : undefined}
            onClick={onAllRoles ?? (() => onView(view))}
          >
            <Users size={15} aria-hidden="true" />
            <Trans>All roles</Trans>
          </Button>
          {visibleGroups.map((group) => (
            <div key={group.id} className="flex items-center gap-1">
              <Button
                variant="ghost"
                className="hire-role-button h-auto min-h-9 min-w-0 flex-1 justify-start gap-3 rounded-lg px-2.5 py-1.5 text-start text-sm font-normal disabled:opacity-100"
                aria-current={group.id === groupId ? "page" : undefined}
                aria-busy={creating(group) || undefined}
                disabled={creating(group)}
                onMouseEnter={() => onPrefetchRole?.(group.id)}
                onFocus={() => onPrefetchRole?.(group.id)}
                onClick={() => {
                  const role = routableCrmRoles.find(
                    (role) =>
                      group.crmRoleReference?.sourceId === role.selection.serverId &&
                      group.crmRoleReference.organizationId === role.selection.organizationId &&
                      group.crmRoleReference.crmRoleId === role.crmRoleId,
                  );
                  if (role) onOpenCrmRole?.(role.selection, group.id);
                  else onOpenRole(group.id);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onRoleMenu(group.id, event.currentTarget, { x: event.clientX, y: event.clientY });
                }}
              >
                {creating(group) || waitsOnUser(group) ? (
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full bg-warning",
                      creating(group) && "animate-pulse",
                    )}
                    title={
                      creating(group)
                        ? t`Creating role…`
                        : group.attention === "approval"
                          ? t`Needs confirmation`
                          : t`Needs input`
                    }
                  >
                    <span className="sr-only">
                      {creating(group)
                        ? t`Creating role…`
                        : group.attention === "approval"
                          ? t`Needs confirmation`
                          : t`Needs input`}
                    </span>
                  </span>
                ) : groupIsWorking(group) ? (
                  <span
                    data-testid="role-working"
                    className="size-1.5 shrink-0 animate-pulse rounded-full bg-muted-foreground"
                    title={t`Working…`}
                  >
                    <span className="sr-only">{t`Working…`}</span>
                  </span>
                ) : null}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    (waitsOnUser(group) || group.unread) && "font-semibold",
                  )}
                  dir="auto"
                >
                  <span className="block truncate">{group.name}</span>
                  {clientOf(group) ? (
                    <span className="block truncate text-xs font-normal text-muted-foreground">
                      {clientOf(group)}
                    </span>
                  ) : null}
                  {activityOf(group)}
                  {(titleCounts.get(group.name.trim().toLocaleLowerCase()) ?? 0) > 1 ? (
                    <time
                      dateTime={group.createdAt}
                      className="ms-1 text-xs font-normal text-muted-foreground"
                    >
                      {new Date(group.createdAt).toLocaleString(i18n.locale, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </time>
                  ) : null}
                </span>
                {waitsOnUser(group) ? null : group.unread ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-link"
                    role="img"
                    aria-label={t`Unread`}
                  />
                ) : null}
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={creating(group)}
                aria-label={t`Actions for ${group.name}`}
                onClick={(event) => {
                  const bounds = event.currentTarget.getBoundingClientRect();
                  onRoleMenu(group.id, event.currentTarget, { x: bounds.left, y: bounds.bottom });
                }}
              >
                <MoreHorizontal size={15} aria-hidden="true" />
              </Button>
            </div>
          ))}
          {shownCrmRoles.map((role) => (
            <div key={JSON.stringify(role.selection)} className="flex items-center gap-1">
              <Button
                variant="ghost"
                className="hire-role-button h-auto min-h-9 min-w-0 flex-1 justify-start gap-3 rounded-lg px-2.5 py-1.5 text-start text-sm font-normal"
                disabled={currentCrm?.loading}
                aria-current={
                  crmSelection?.serverId === role.selection.serverId &&
                  crmSelection.organizationId === role.selection.organizationId &&
                  crmSelection.crmRoleId === role.crmRoleId
                    ? "page"
                    : undefined
                }
                onClick={() => onOpenCrmRole?.(role.selection)}
              >
                <span className="min-w-0 flex-1 truncate" dir="auto">
                  {role.roleLabel} · {role.clientLabel}
                </span>
              </Button>
            </div>
          ))}
        </nav>
        {query && !visibleGroups.length && !shownCrmRoles.length && !loading ? (
          <p className="px-3 py-2 text-xs text-muted-foreground">
            <Trans>No roles found</Trans>
          </p>
        ) : null}
        {groups.length + unlinkedCrmRoles.length > 5 ? (
          <Button
            variant="ghost"
            className="w-full justify-start text-sm text-muted-foreground"
            onClick={onViewAllRoles}
          >
            <Trans>View all roles</Trans>
          </Button>
        ) : null}
        {archivedGroupTotal > 0 || archivedGroups.length > 0 ? (
          <div className="mt-3 border-t border-border pt-2">
            <Button
              variant="ghost"
              className="w-full justify-between text-muted-foreground"
              aria-label={t`Archived`}
              aria-expanded={archivedOpen}
              onClick={onToggleArchived}
            >
              <Trans>Archived</Trans>
              <span>{Math.max(archivedGroupTotal, archivedGroups.length)}</span>
            </Button>
            {archivedOpen
              ? archivedGroups.map((group) => (
                  <fieldset
                    key={group.id}
                    aria-label={group.name}
                    className="space-y-1 rounded-lg px-3 py-2"
                  >
                    <span className="block truncate text-sm" dir="auto">
                      {group.name}
                    </span>
                    <div className="flex gap-1">
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={!canCreateRoleFrom(group.id)}
                        onClick={() => onNewRoleFrom(group.id)}
                      >
                        <Trans>New role</Trans>
                      </Button>
                      <Button variant="ghost" size="xs" onClick={() => onRestoreRole(group.id)}>
                        <Trans>Restore</Trans>
                      </Button>
                    </div>
                  </fieldset>
                ))
              : null}
            {archivedOpen ? (
              <ListPager
                page={archivedGroupPage}
                pageCount={Math.ceil(archivedGroupTotal / ARCHIVED_GROUPS_PER_PAGE)}
                onPage={onArchivedGroupPage}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});
