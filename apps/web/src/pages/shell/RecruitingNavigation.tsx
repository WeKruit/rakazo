import { Trans, useLingui } from "@lingui/react/macro";
import type { BotSection, Group, RecruitingCrmDataOutput } from "@rakazo/contracts";
import { RECRUITING_GLOBAL_AGENT_NAME } from "@rakazo/core";
import { Button, cn, Input, Skeleton } from "@rakazo/ui-web";
import {
  Building2,
  CalendarDays,
  ChevronRight,
  FileText,
  ListTodo,
  Mail,
  MessageSquare,
  PenLine,
  MoreHorizontal,
  PanelLeft,
  PlusCircle,
  Search,
  Users,
} from "lucide-react";
import { Fragment, useRef, useState } from "react";
import { ListPager } from "../../components/ListPager";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { groupIsWorking } from "../../lib/bot-run-status";
import { memoWithLatestHandlers } from "../../lib/memo-latest";
import { retryTransientRead } from "../../lib/read-retry";
import type { RecruitingReadCache } from "../../lib/recruiting-read-cache";
import { rpc } from "../../lib/rpc";
import type { ContextMenuPosition } from "../BotContextMenu";
import type { CrmBrowseSelection } from "../RecruitingPanel";
import { CompanyLogo } from "../recruiting/CompanyLogo";
import { SearchRequestProgress } from "../recruiting/SearchRequestProgress";
import { useKeyedRead } from "../recruiting/shared";
import { ARCHIVED_GROUPS_PER_PAGE } from "./useShellRoster";

export type RecruitingWorkspaceView =
  | "home"
  | "todo"
  | "roles"
  | "company"
  | "conversation"
  | "results"
  | "brief"
  | "feedback"
  | "shortlist"
  | "contacts"
  | "sequence"
  | "drafts"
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
  onRoleView,
  roleViewHref,
  kruitHref,
  kruitCurrent,
  kruitDisabled,
  inboxUnread,
  todo,
  onAllRoles,
  onViewAllRoles,
  onSearch,
  compact = false,
  clients = [],
  companyId,
  companyHref,
  onOpenCompany,
  roleBriefHref,
  roleBriefOpen = false,
  onOpenRoleBrief,
}: {
  /** The role list has not arrived yet. */
  loading?: boolean;
  onGlobalChat?: () => void;
  /** The top destinations: always every role. */
  viewHref: (view: RecruitingWorkspaceView) => string;
  /** The open role's own pages, listed under it; defaults to the top destinations. */
  onRoleView?: (view: RecruitingWorkspaceView) => void;
  roleViewHref?: (view: RecruitingWorkspaceView) => string;
  kruitHref?: string;
  kruitCurrent?: boolean;
  kruitDisabled?: boolean;
  inboxUnread?:
    | { status: "loading" | "failed" }
    | { status: "ready"; count: number; partial: boolean };
  /** What waits on the recruiter across roles: the length of the Today read's `now`. */
  todo?: { status: "loading" | "failed" } | { status: "ready"; count: number; partial: boolean };
  onAllRoles?: () => void;
  onViewAllRoles?: () => void;
  onSearch?: () => void;
  compact?: boolean;
  /** Sections a recruiter named as clients: the companies roles are grouped under. */
  clients?: readonly BotSection[];
  /** The company whose context page is open. */
  companyId?: string;
  companyHref?: (id: string) => string;
  onOpenCompany?: (id: string) => void;
  /** The open role's job brief (its role context: requirements, details, ideal people). */
  roleBriefHref?: string;
  roleBriefOpen?: boolean;
  onOpenRoleBrief?: (href: string) => void;
  /** Hover or focus on a role: start reading its conversation before the click. */
  onPrefetchRole?: (id: string) => void;
  crmContext?: {
    target: ArtifactTarget;
    scope: string;
    cache: RecruitingReadCache;
    refreshSignal?: number;
    /** The account's space: its synced CRM roles show until the live read answers. */
    spaceId?: string;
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
  /** Companies the recruiter opened or closed; others follow the open role and the search. */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  type CrmRole = Extract<RecruitingCrmDataOutput, { operation: "roles" }>["items"][number] & {
    selection: CrmBrowseSelection;
    organizationName: string;
  };
  const crmKey = JSON.stringify([crmContext?.scope, crmContext?.target]);
  // The account's CRM roles through the shared keyed read: a recruiting change revalidates them in
  // place and keeps a read in flight (round K 12-09), and the last list renders at once.
  const crmRead = useKeyedRead<{ roles: CrmRole[]; unavailable: boolean }>(
    crmContext ? crmKey : null,
    async (signal) => {
      const target = crmContext!.target;
      const result = await rpc.recruiting.crmData({ ...target, operation: "memberships" });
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
                  signal,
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
      return {
        roles: lists.flat(),
        unavailable: result.sources.some((source) => source.status === "unavailable"),
      };
    },
    crmContext ? { cache: crmContext.cache, key: `${crmContext.scope}:crm:roles` } : {},
    [crmContext?.refreshSignal, crmRetry],
  );
  // The last finished CRM sync answers from the database at once; it is display only, so it is
  // never routable and gives way to the live list (which also re-checks CRM access).
  const syncedRead = useKeyedRead<CrmRole[]>(
    crmContext?.spaceId ? `${crmContext.scope}:crm:synced-roles` : null,
    async (signal) =>
      (
        await rpc.recruiting.crmSyncedRoles({ spaceId: crmContext!.spaceId! }, { signal })
      ).items.map(
        ({ serverId, serverRevision, organizationId, organizationName, syncedAt: _, ...role }) => ({
          ...role,
          selection: { serverId, serverRevision, organizationId, crmRoleId: role.crmRoleId },
          organizationName: organizationName ?? "",
        }),
      ),
    crmContext ? { cache: crmContext.cache, key: `${crmContext.scope}:crm:synced-roles` } : {},
    [crmContext?.refreshSignal],
  );
  // Another conversation's list for the same account shows until this one's first answer.
  const lastCrm = useRef<{ key: string; roles: CrmRole[] }>(undefined);
  if (crmRead.data && !crmRead.saved) lastCrm.current = { key: crmKey, roles: crmRead.data.roles };
  const previousCrm =
    !crmRead.data && !crmRead.failed && lastCrm.current && sameAccount(lastCrm.current.key, crmKey)
      ? lastCrm.current.roles
      : !crmRead.data && !crmRead.failed && syncedRead.data?.length
        ? syncedRead.data
        : undefined;
  const currentCrm = crmContext
    ? {
        roles: crmRead.data?.roles ?? previousCrm ?? [],
        stale: !crmRead.data && previousCrm !== undefined,
        settled: crmRead.data !== undefined || previousCrm !== undefined,
        loading: crmRead.loading,
        failed: crmRead.failed,
        unavailable: crmRead.data?.unavailable ?? false,
      }
    : undefined;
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
          : group.progress?.limit === "account"
            ? t`Spending limit reached`
            : group.progress?.limit === "low_yield"
              ? t`Search paused, few new matches`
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
    );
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
    query.trim() ? undefined : Math.max(0, 5 - Math.min(5, visibleGroups.length)),
  );
  const titleCounts = new Map<string, number>();
  for (const group of groups) {
    const title = group.name.trim().toLocaleLowerCase();
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }
  const destinations = [
    { view: "contacts", label: t`Candidates`, Icon: Users },
    // Sent mail and replies are one Emails page, one row per person (decided 2026-12-14).
    { view: "inbox", label: t`Emails`, Icon: Mail },
    { view: "interview", label: t`Interview`, Icon: CalendarDays },
  ] as const;
  // A role's own pages add its one set of emails to edit, after its mail (decided 2026-12-18).
  const rolePages = [
    destinations[0],
    destinations[1],
    { view: "drafts", label: t`Email drafts`, Icon: PenLine },
    destinations[2],
  ] as const;
  // A role is open: the top destinations still mean every role, so only its own links are current.
  const inRole = Boolean(groupId || crmSelection);
  const matches = (target: RecruitingWorkspaceView, current: RecruitingWorkspaceView) =>
    current === target ||
    (target === "contacts" && ["shortlist", "results"].includes(current)) ||
    (target === "inbox" && ["sequence", "analytics"].includes(current));
  // Scope selectors expand a destination. Only its most specific link is the current page.
  const hasDestination = destinations.some(({ view: target }) => matches(target, view));
  const rolePage =
    !kruitCurrent && view !== "home" && view !== "todo" && view !== "roles" && view !== "company";
  // One role's row, with its own pages under it while it is open.
  const roleRow = (group: Group) => (
            <Fragment key={group.id}>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  className="hire-role-button h-auto min-h-9 min-w-0 flex-1 justify-start gap-3 rounded-lg px-2.5 py-1.5 text-start text-sm font-normal disabled:opacity-100"
                  aria-expanded={group.id === groupId}
                  aria-current={rolePage && group.id === groupId && !hasDestination ? "page" : undefined}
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
                    onRoleMenu(group.id, event.currentTarget, {
                      x: event.clientX,
                      y: event.clientY,
                    });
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
                      "min-w-0 flex-1 overflow-hidden",
                      (waitsOnUser(group) || group.unread) && "font-semibold",
                    )}
                    dir="auto"
                    title={[group.name, clientOf(group)].filter(Boolean).join(" · ")}
                  >
                    <span className="hire-role-name block">{group.name}</span>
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
              {group.id === groupId ? (
                // The open role's own pages, nested under it (Linear's team pages; NN/g local navigation).
                <ul aria-label={group.name} className="hire-role-pages">
                  {rolePages.map(({ view: target, label, Icon }) => {
                    const roleTarget = target === "contacts" ? "results" : target;
                    return (
                      <li key={target}>
                        <a
                          href={(roleViewHref ?? viewHref)(roleTarget)}
                          aria-current={rolePage && matches(target, view) ? "page" : undefined}
                          className="hire-role-page"
                          onClick={(event) => {
                            if (
                              event.button !== 0 ||
                              event.metaKey ||
                              event.ctrlKey ||
                              event.shiftKey ||
                              event.altKey
                            )
                              return;
                            event.preventDefault();
                            (onRoleView ?? onView)(roleTarget);
                          }}
                        >
                          <Icon size={15} aria-hidden="true" />
                          {label}
                        </a>
                      </li>
                    );
                  })}
                  {roleBriefHref ? (
                    <li>
                      <a
                        href={roleBriefHref}
                        aria-current={roleBriefOpen ? "page" : undefined}
                        className="hire-role-page"
                        onClick={(event) => {
                          if (
                            event.button !== 0 ||
                            event.metaKey ||
                            event.ctrlKey ||
                            event.shiftKey ||
                            event.altKey
                          )
                            return;
                          event.preventDefault();
                          onOpenRoleBrief?.(roleBriefHref);
                        }}
                      >
                        <FileText size={15} aria-hidden="true" />
                        <Trans>Job brief</Trans>
                      </a>
                    </li>
                  ) : null}
                </ul>
              ) : null}
            </Fragment>
  );
  // Roles grouped under their company (the client they are filed under), in the order of each
  // company's first role; roles without one come last. Linear teams / Slack sections pattern.
  const known = new Set(clients.map((client) => client.id));
  const companies = [
    ...clients.flatMap((client) => {
      const roles = visibleGroups.filter((group) => group.sectionId === client.id);
      return roles.length ? [{ id: client.id as string | null, name: client.name, roles }] : [];
    }),
    {
      id: null,
      name: t`No company`,
      roles: visibleGroups.filter((group) => !group.sectionId || !known.has(group.sectionId)),
    },
  ]
    .filter((company) => company.roles.length)
    .sort(
      (a, b) =>
        Number(a.id === null) - Number(b.id === null) ||
        visibleGroups.indexOf(a.roles[0]!) - visibleGroups.indexOf(b.roles[0]!),
    );
  const companyOpen = (company: (typeof companies)[number]) =>
    expanded[company.id ?? ""] ??
    (Boolean(query.trim()) ||
      (company.id !== null && company.id === companyId) ||
      company.roles.some((group) => group.id === groupId));
  const companyList =
    companies.length === 1 && companies[0]!.id === null
      ? companies[0]!.roles.map(roleRow)
      : companies.map((company) => {
          const open = companyOpen(company);
          return (
            <div key={company.id ?? "none"} className="hire-company">
              <Button
                variant="ghost"
                className="hire-company-button h-auto min-h-8 w-full justify-start gap-2 rounded-lg px-2.5 py-1 text-start text-sm font-medium"
                aria-expanded={open}
                onClick={() =>
                  setExpanded((state) => ({ ...state, [company.id ?? ""]: !open }))
                }
              >
                <ChevronRight
                  size={14}
                  aria-hidden
                  className={cn("shrink-0 transition-transform", open && "rotate-90")}
                />
                {company.id ? <CompanyLogo name={company.name} small /> : null}
                <span className="min-w-0 flex-1 truncate" dir="auto">
                  {company.name}
                </span>
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {company.roles.length}
                </span>
              </Button>
              {open ? (
                <div className="hire-company-roles ms-3 space-y-1 border-s border-sidebar-border ps-1">
                  {company.id && companyHref ? (
                    <a
                      href={companyHref(company.id)}
                      aria-current={view === "company" && companyId === company.id ? "page" : undefined}
                      className="hire-role-page"
                      onClick={(event) => {
                        if (
                          event.button !== 0 ||
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey
                        )
                          return;
                        event.preventDefault();
                        onOpenCompany?.(company.id!);
                      }}
                    >
                      <Building2 size={15} aria-hidden="true" />
                      <Trans>Company context</Trans>
                    </a>
                  ) : null}
                  {company.roles.map(roleRow)}
                </div>
              ) : null}
            </div>
          );
        });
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
          className="hire-global-search mx-2 mb-2 min-w-0 flex-nowrap items-center justify-start gap-2 text-muted-foreground"
          onClick={onSearch}
        >
          <Search size={15} aria-hidden />
          <span className="hire-nav-label min-w-0 truncate leading-none">
            <Trans>Search</Trans>
          </span>
          <kbd className="hire-search-shortcut ms-auto shrink-0 font-sans text-xs leading-none" aria-hidden>
            {typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}
          </kbd>
        </Button>
      ) : null}
      <nav aria-label={t`Recruiting workspace`} className="hire-nav">
        {/* Opening a role is the most frequent action, so it leads the navigation. */}
        <Button
          variant="outline"
          aria-label={t`New role`}
          title={t`New role`}
          disabled={!canCreateRole}
          onClick={onNewRole}
          className="mb-1 font-medium"
        >
          <PlusCircle size={18} aria-hidden="true" />
          <span className="hire-nav-label">
            <Trans>New role</Trans>
          </span>
        </Button>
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
        <Button
          variant="ghost"
          aria-current={view === "todo" ? "page" : undefined}
          role="link"
          aria-label={t`To-do`}
          title={t`To-do`}
          aria-description={
            todo?.status === "ready"
              ? `${todo.count} ${t`waiting on you`}`
              : todo?.status === "failed"
                ? t`Could not load the to-do count`
                : undefined
          }
          render={<a href={viewHref("todo")} />}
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
              onView("todo");
            }
          }}
        >
          <ListTodo size={18} aria-hidden="true" />
          <span className="hire-nav-label">
            <Trans>To-do</Trans>
          </span>
          {todo?.status === "ready" && todo.count > 0 ? (
            <span aria-hidden="true" className="hire-inbox-badge ms-auto text-xs tabular-nums">
              {todo.count}
              {todo.partial ? "+" : ""}
            </span>
          ) : todo?.status === "failed" ? (
            <span aria-hidden="true" className="ms-auto text-muted-foreground">
              —
            </span>
          ) : null}
        </Button>
        {destinations.map(({ view: target, label, Icon }) => (
          <Button
            key={target}
            variant="ghost"
            aria-current={rolePage && !inRole && matches(target, view) ? "page" : undefined}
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
        ) : currentCrm?.loading &&
          !currentCrm.settled &&
          currentCrm.roles.length === 0 &&
          // With roles already listed the line would only push them down and back up.
          visibleGroups.length === 0 ? (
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
            aria-current={rolePage && !inRole && !hasDestination ? "page" : undefined}
            onClick={onAllRoles ?? (() => onView(view))}
          >
            <Users size={15} aria-hidden="true" />
            <Trans>Across all roles</Trans>
          </Button>
          {companyList}
          {shownCrmRoles.map((role) => (
            <div key={JSON.stringify(role.selection)} className="flex items-center gap-1">
              <Button
                variant="ghost"
                className="hire-role-button h-auto min-h-9 min-w-0 flex-1 justify-start gap-3 rounded-lg px-2.5 py-1.5 text-start text-sm font-normal"
                disabled={currentCrm?.loading}
                aria-current={
                  rolePage && !groupId && crmSelection?.serverId === role.selection.serverId &&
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
        {onViewAllRoles ? (
          <Button
            variant="ghost"
            className="w-full justify-start text-sm text-muted-foreground"
            aria-current={view === "roles" ? "page" : undefined}
            onClick={onViewAllRoles}
          >
            <Trans>Role directory</Trans>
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
