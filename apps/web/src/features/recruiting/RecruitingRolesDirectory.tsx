import { Trans, useLingui } from "@lingui/react/macro";
import type { Group, RecruitingAccountViewOutput } from "@rakazo/contracts";
import { Button, buttonVariants, Input, Skeleton, Tabs } from "@rakazo/ui-web";
import { ArrowLeft, ArrowUpRight, PanelLeftOpen, Search } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import {
  CountUp,
  ROLE_FUNNEL_TRANSITION,
  ROLE_TITLE_TRANSITION,
  transitionTo,
} from "../../shared/motion";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { formatRelativeTime } from "../../shared/relative-time";
import { rpc } from "../../shared/rpc";
import { RoleMemorySection } from "../settings/KnowledgeSection";
import { useOverview } from "./HomeDashboard";
import { RecruitingRoleTab } from "./RecruitingRoleTab";
import { RetryNotice } from "./RetryNotice";
import { TabLoading, useKeyedRead } from "./shared";
import { useRecruitingWorkspace } from "./useRecruitingWorkspace";

/** Each row's status costs a few reads, so a page stays well inside one status request. */
const PAGE_SIZE = 25;
const CLOSED_PAGE_SIZE = 25;
type Role = RecruitingAccountViewOutput["roles"][number];
type RoleStatus = NonNullable<RecruitingAccountViewOutput["items"][number]["status"]>;
type Overview = NonNullable<ReturnType<typeof useOverview>["data"]>;
/** One role's pipeline, as far as the reads have answered it; null is unknown. */
type Funnel = {
  found: number | null;
  shortlisted: number | null;
  contacted: number | null;
  replied: number | null;
  interviews: number | null;
};

export function recruitingRoleHref(role: Pick<Role, "groupId" | "botId">) {
  if (role.groupId) return `/app/g/${encodeURIComponent(role.groupId)}?view=conversation`;
  if (role.botId) return `/app/${encodeURIComponent(role.botId)}?view=conversation`;
  return null;
}

function funnelOf(role: Role, status: RoleStatus | undefined, overview: Overview | undefined) {
  const counts = role.groupId
    ? overview?.roles.find((read) => read.groupId === role.groupId)
    : undefined;
  const bookingsKnown =
    role.groupId && counts && !overview?.bookingUnknownGroups.includes(role.groupId);
  return {
    found: status?.savedPeople ?? null,
    shortlisted: status?.shortlisted ?? counts?.shortlisted ?? null,
    contacted: counts?.contacted ?? null,
    replied: counts?.replied ?? null,
    interviews: bookingsKnown
      ? (overview?.bookings.filter((booking) => booking.groupId === role.groupId).length ?? null)
      : null,
  } satisfies Funnel;
}

/** A count, a placeholder while its read is still answering, or a dash when it is unknown. */
const count = (value: number | null, pending: boolean) =>
  value ?? (pending ? <Skeleton aria-hidden className="ms-auto h-4 w-6" /> : "—");

/**
 * Every role as a recruiter's job list: its pipeline from found to interviews, what is waiting on
 * the recruiter, and when it last moved. A selected role opens its record, where requirements and
 * the role's memory read as documents and are edited in place through the existing role reads.
 */
export function RecruitingRolesDirectory({
  spaceId,
  groups,
  loadingRoles,
  readCache,
  readCacheScope,
  onNavigate,
  onOpenNavigation,
  onRolesChanged,
  refreshSignal = 0,
  clientOf = () => undefined,
}: {
  spaceId?: string;
  groups: readonly Group[];
  loadingRoles: boolean;
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
  onNavigate: (href: string) => void;
  onOpenNavigation?: () => void;
  /** A role was closed or reopened, so the sidebar's role list changed. */
  onRolesChanged?: () => void;
  refreshSignal?: number;
  /** The client a recruiter filed this role's conversation under, if any. */
  clientOf?: (groupId: string) => string | undefined;
}) {
  const { t } = useLingui();
  const [params, setParams] = useSearchParams();
  // Keep private client searches on this history entry, out of URLs and server logs.
  const { state } = useLocation();
  const scope = readCacheScope ?? spaceId;
  const saved = scope && state?.roleDirectory?.scope === scope ? state.roleDirectory : null;
  const query: string = typeof saved?.query === "string" ? saved.query : "";
  const requestedPage: number = Number.isSafeInteger(saved?.page) && saved.page > 0 ? saved.page : 0;
  const remember = (query: string, page: number) =>
    setParams(params, { replace: true, state: { ...state, roleDirectory: { scope, query, page } } });
  const [reload, setReload] = useState(0);
  const closed = params.get("state") === "closed";
  const read = useKeyedRead(
    spaceId ? JSON.stringify(["roles-directory", spaceId]) : null,
    () => rpc.recruiting.accountView({ view: "roles", roleDirectoryOnly: true, limit: 1 }),
    {},
    [refreshSignal, reload],
  );
  const overview = useOverview(
    groups,
    readCache,
    readCacheScope,
    refreshSignal + reload,
    loadingRoles,
  );
  const needle = query.trim().toLocaleLowerCase();
  const client = (role: Role) => (role.groupId ? clientOf(role.groupId) : undefined);
  const roles = (read.data?.roles ?? [])
    .filter((role) => `${role.title} ${client(role) ?? ""}`.toLocaleLowerCase().includes(needle))
    // Roles for the same client sit together; roles without one keep the catalog order.
    .map((role, order) => ({ role, order }))
    .sort(
      (a, b) =>
        Number(!client(a.role)) - Number(!client(b.role)) ||
        (client(a.role) ?? "").localeCompare(client(b.role) ?? "") ||
        a.order - b.order,
    )
    .map(({ role }) => role);
  const pages = Math.max(1, Math.ceil(roles.length / PAGE_SIZE));
  const page = Math.min(requestedPage, pages - 1);
  const offset = page * PAGE_SIZE;
  const visible = roles.slice(offset, offset + PAGE_SIZE);
  const selectedId = params.get("detail");
  const selected = closed ? undefined : read.data?.roles.find((role) => role.id === selectedId);
  // The selected role keeps its status when a search filters it off the page.
  const statusIds = closed
    ? []
    : [...new Set([...visible.map((role) => role.id), ...(selected ? [selected.id] : [])])];
  const statuses = useKeyedRead(
    spaceId && statusIds.length
      ? JSON.stringify(["roles-status", spaceId, statusIds])
      : null,
    (signal) =>
      rpc.recruiting.accountView(
        { view: "roles", roleIds: statusIds, limit: statusIds.length },
        { signal },
      ),
    {},
    [refreshSignal, reload],
  );
  const pending = statuses.loading || overview.loading;
  const statusOf = (roleId: string) =>
    statuses.data?.items.find((item) => item.roleId === roleId)?.status;
  const setParam = (name: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    if (name === "state") next.delete("detail");
    next.delete("note");
    setParams(next, { state });
  };
  const select = (roleId: string | null) => setParam("detail", roleId);
  // A role's title and funnel numbers move between its row, its record and its conversation.
  const recordParts = () =>
    [
      [document.querySelector("[data-role-record-title]"), ROLE_TITLE_TRANSITION],
      [document.querySelector("[data-role-record-funnel]"), ROLE_FUNNEL_TRANSITION],
    ] as const;
  const rowParts = (row: Element | null | undefined) =>
    [
      [row?.querySelector("[data-role-row-title]"), ROLE_TITLE_TRANSITION],
      [row, ROLE_FUNNEL_TRANSITION],
    ] as const;
  const openRecord = (roleId: string, row: Element | null) =>
    transitionTo(() => select(roleId), { from: rowParts(row), to: recordParts });
  const closeRecord = (roleId: string) =>
    transitionTo(() => select(null), {
      from: recordParts(),
      to: () => rowParts(document.querySelector(`[data-role-row="${CSS.escape(roleId)}"]`)),
    });
  const openConversation = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    const title = (event.currentTarget.closest("tr") ?? document).querySelector(
      "[data-role-row-title], [data-role-record-title]",
    );
    transitionTo(() => onNavigate(href), {
      from: [[title, ROLE_TITLE_TRANSITION]],
      to: () => [[document.querySelector("[data-role-heading]"), ROLE_TITLE_TRANSITION]],
    });
  };
  const rolesChanged = () => {
    setReload((value) => value + 1);
    onRolesChanged?.();
  };
  return (
    <section
      aria-label={t`All roles`}
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 sm:p-6"
    >
      <header className="flex items-center gap-3">
        {onOpenNavigation ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            aria-label={t`Open navigation`}
            onClick={onOpenNavigation}
          >
            <PanelLeftOpen size={18} aria-hidden />
          </Button>
        ) : null}
        <h1 className="text-xl font-semibold">
          <Trans>All roles</Trans>
        </h1>
      </header>
      <div
        className={`flex flex-wrap items-center gap-3 ${selected ? "max-md:hidden" : ""}`.trim()}
      >
        <fieldset className="flex rounded-lg border border-border p-0.5">
          <legend className="sr-only">
            <Trans>Role state</Trans>
          </legend>
          {[
            { value: null, label: t`Active` },
            { value: "closed", label: t`Closed` },
          ].map((option) => (
            <button
              key={option.label}
              type="button"
              aria-pressed={closed === Boolean(option.value)}
              onClick={() => setParam("state", option.value)}
              className={`rounded-md px-3 py-1 text-sm focus-visible:outline-2 focus-visible:outline-ring ${closed === Boolean(option.value) ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground"}`}
            >
              {option.label}
            </button>
          ))}
        </fieldset>
        {closed ? null : (
          <div className="relative w-full sm:max-w-sm">
            <Search
              size={16}
              aria-hidden
              className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              aria-label={t`Search roles`}
              placeholder={t`Search roles or clients`}
              value={query}
              onChange={(event) => {
                remember(event.target.value, 0);
              }}
              className="ps-9"
            />
          </div>
        )}
      </div>
      {closed ? (
        spaceId ? (
          <ClosedRoles key={`${spaceId}:${reload}`} onRestored={rolesChanged} />
        ) : (
          <TabLoading />
        )
      ) : !spaceId || read.loading ? (
        <TabLoading />
      ) : read.failed ? (
        <RetryNotice onRetry={() => setReload((value) => value + 1)}>
          <Trans>Could not load roles.</Trans>
        </RetryNotice>
      ) : selected ? (
        <RoleRecord
          key={selected.id}
          role={selected}
          noteId={params.get("note")}
          client={client(selected)}
          funnel={funnelOf(selected, statusOf(selected.id), overview.data)}
          status={statusOf(selected.id)}
          pending={pending}
          readCache={readCache}
          readCacheScope={readCacheScope}
          refreshSignal={refreshSignal + reload}
          onClose={() => closeRecord(selected.id)}
          onClosed={() => {
            select(null);
            rolesChanged();
          }}
          onOpenConversation={openConversation}
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {roles.length ? (
              <Trans>
                {offset + 1}–{offset + visible.length} of {roles.length}
              </Trans>
            ) : needle ? (
              <Trans>No roles match your search.</Trans>
            ) : (
              <Trans>No roles yet.</Trans>
            )}
          </p>
          {visible.length ? (
            <div className="max-w-full overflow-x-auto rounded-xl border border-border">
              <table className="w-full min-w-[880px] text-left text-sm">
                <thead className="bg-muted text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">
                      <Trans>Role</Trans>
                    </th>
                    <th className="px-3 py-2 text-end font-medium">
                      <Trans>Found</Trans>
                    </th>
                    <th className="px-3 py-2 text-end font-medium">
                      <Trans>Shortlisted</Trans>
                    </th>
                    <th className="px-3 py-2 text-end font-medium">
                      <Trans>Contacted</Trans>
                    </th>
                    <th className="px-3 py-2 text-end font-medium">
                      <Trans>Replied</Trans>
                    </th>
                    <th className="px-3 py-2 text-end font-medium">
                      <Trans>Interviews</Trans>
                    </th>
                    <th className="px-3 py-2 font-medium">
                      <Trans>Next step</Trans>
                    </th>
                    <th className="px-3 py-2 font-medium">
                      <Trans>Last activity</Trans>
                    </th>
                    <th className="w-10 px-2 py-2">
                      <span className="sr-only">
                        <Trans>Conversation</Trans>
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody className="rk-stagger divide-y divide-border">
                  {visible.map((role) => {
                    const href = recruitingRoleHref(role);
                    const status = statusOf(role.id);
                    const funnel = funnelOf(role, status, overview.data);
                    return (
                      <tr key={role.id} data-role-row={role.id} className="hover:bg-muted/60">
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            data-role-row-title
                            onClick={(event) =>
                              openRecord(role.id, event.currentTarget.closest("tr"))
                            }
                            className="block w-full min-w-0 break-words text-start font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                            dir="auto"
                          >
                            {role.title}
                            {client(role) ? (
                              <span className="block text-xs font-normal text-muted-foreground">
                                {client(role)}
                              </span>
                            ) : null}
                          </button>
                        </td>
                        {(
                          ["found", "shortlisted", "contacted", "replied", "interviews"] as const
                        ).map((stage) => (
                          <td key={stage} className="px-3 py-3 text-end tabular-nums">
                            {count(funnel[stage], pending)}
                          </td>
                        ))}
                        <td className="max-w-64 px-3 py-3">
                          {status?.waitingOnYou ? (
                            <span className="line-clamp-2 break-words" dir="auto">
                              {status.waitingOnYou.text}
                            </span>
                          ) : statuses.loading ? (
                            <Skeleton aria-hidden className="h-4 w-32" />
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap text-muted-foreground">
                          {status?.lastActivityAt ? (
                            formatRelativeTime(status.lastActivityAt)
                          ) : statuses.loading ? (
                            <Skeleton aria-hidden className="h-4 w-16" />
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-2 py-3">
                          {href ? (
                            <a
                              href={href}
                              aria-label={t`Open ${role.title}`}
                              onClick={(event) => openConversation(event, href)}
                              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                            >
                              <ArrowUpRight size={16} aria-hidden />
                            </a>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
          {pages > 1 ? (
            <nav aria-label={t`Role pages`} className="flex flex-wrap items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 0}
                onClick={() => remember(query, page - 1)}
              >
                <Trans>Previous</Trans>
              </Button>
              <span className="text-sm text-muted-foreground">
                <Trans>
                  Page {page + 1} of {pages}
                </Trans>
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page + 1 === pages}
                onClick={() => remember(query, page + 1)}
              >
                <Trans>Next</Trans>
              </Button>
            </nav>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Closed roles are the archived role conversations; reopening restores the conversation. */
function ClosedRoles({ onRestored }: { onRestored: () => void }) {
  const { t } = useLingui();
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [restoring, setRestoring] = useState<string>();
  const [failed, setFailed] = useState(false);
  const read = useKeyedRead(
    JSON.stringify(["closed-roles", page]),
    () =>
      rpc.groups.page({
        archived: true,
        rolesOnly: true,
        offset: page * CLOSED_PAGE_SIZE,
        limit: CLOSED_PAGE_SIZE,
      }),
    {},
    reload,
  );
  if (read.loading) return <TabLoading />;
  if (read.failed || !read.data)
    return (
      <RetryNotice onRetry={() => setReload((value) => value + 1)}>
        <Trans>Could not load roles.</Trans>
      </RetryNotice>
    );
  const total = read.data.total ?? read.data.items.length;
  const pages = Math.max(1, Math.ceil(total / CLOSED_PAGE_SIZE));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not reopen this role.</Trans>
        </p>
      ) : null}
      {read.data.items.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {read.data.items.map((group) => (
            <li key={group.id} className="flex items-center gap-3 px-4 py-3 text-sm">
              <span className="min-w-0 flex-1 break-words" dir="auto">
                {group.name}
              </span>
              {group.archivedAt ? (
                <span className="text-muted-foreground">
                  <Trans>Closed {formatRelativeTime(group.archivedAt)}</Trans>
                </span>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                disabled={restoring === group.id}
                aria-label={t`Reopen ${group.name}`}
                onClick={() => {
                  setRestoring(group.id);
                  setFailed(false);
                  void rpc.groups
                    .restore({ groupId: group.id })
                    .then(() => {
                      setReload((value) => value + 1);
                      onRestored();
                    })
                    .catch(() => setFailed(true))
                    .finally(() => setRestoring(undefined));
                }}
              >
                <Trans>Reopen</Trans>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          <Trans>No closed roles.</Trans>
        </p>
      )}
      {pages > 1 ? (
        <nav aria-label={t`Role pages`} className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            <Trans>Previous</Trans>
          </Button>
          <span className="text-sm text-muted-foreground">
            <Trans>
              Page {page + 1} of {pages}
            </Trans>
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page + 1 === pages}
            onClick={() => setPage(page + 1)}
          >
            <Trans>Next</Trans>
          </Button>
        </nav>
      ) : null}
    </div>
  );
}

function RecordSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function RoleRecord({
  role,
  noteId,
  client,
  funnel,
  status,
  pending,
  readCache,
  readCacheScope,
  refreshSignal,
  onClose,
  onClosed,
  onOpenConversation,
}: {
  role: Role;
  noteId: string | null;
  client?: string;
  funnel: Funnel;
  status?: RoleStatus;
  pending: boolean;
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
  refreshSignal: number;
  onClose: () => void;
  onClosed: () => void;
  onOpenConversation: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const { t } = useLingui();
  const href = recruitingRoleHref(role);
  const [closing, setClosing] = useState(false);
  const [closeFailed, setCloseFailed] = useState(false);
  const stages = [
    { key: "found", label: t`Found` },
    { key: "shortlisted", label: t`Shortlisted` },
    { key: "contacted", label: t`Contacted` },
    { key: "replied", label: t`Replied` },
    { key: "interviews", label: t`Interviews` },
  ] as const;
  return (
    <article
      aria-label={role.title}
      className="rk-stagger mx-auto flex w-full max-w-4xl flex-col gap-6"
    >
      <div className="flex flex-wrap items-start gap-2">
        <Button variant="ghost" size="icon-sm" aria-label={t`Back to roles`} onClick={onClose}>
          <ArrowLeft size={16} aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 data-role-record-title className="break-words text-lg font-semibold" dir="auto">
            {role.title}
          </h2>
          {client ? <p className="text-sm text-muted-foreground">{client}</p> : null}
        </div>
        {href ? (
          <a
            href={href}
            onClick={(event) => onOpenConversation(event, href)}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Trans>Open role</Trans>
          </a>
        ) : null}
        {role.groupId ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={closing}
            onClick={() => {
              setClosing(true);
              setCloseFailed(false);
              void rpc.groups
                .archive({ groupId: role.groupId! })
                .then(onClosed)
                .catch(() => {
                  setCloseFailed(true);
                  setClosing(false);
                });
            }}
          >
            <Trans>Close role</Trans>
          </Button>
        ) : null}
      </div>
      {closeFailed ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not close this role.</Trans>
        </p>
      ) : null}
      <dl
        data-role-record-funnel
        className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-5"
      >
        {stages.map((stage) => (
          <div key={stage.key} className="bg-background px-4 py-3 max-sm:last:col-span-2">
            <dt className="text-xs text-muted-foreground">{stage.label}</dt>
            <dd className="text-lg font-semibold tabular-nums">
              {/* Counts up as the numbers land from the row they grew out of. */}
              {funnel[stage.key] === null && pending ? (
                <Skeleton aria-hidden className="mt-1 h-5 w-8" />
              ) : (
                <CountUp value={funnel[stage.key]} delay={240} />
              )}
            </dd>
          </div>
        ))}
      </dl>
      {status?.waitingOnYou ? (
        <RecordSection title={t`Waiting on you`}>
          {href ? (
            <a
              href={href}
              onClick={(event) => onOpenConversation(event, href)}
              className="break-words rounded-lg border border-border px-4 py-3 text-sm hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring"
              dir="auto"
            >
              {status.waitingOnYou.text}
            </a>
          ) : (
            <p className="break-words text-sm" dir="auto">
              {status.waitingOnYou.text}
            </p>
          )}
        </RecordSection>
      ) : null}
      <RoleRequirements
        role={role}
        readCache={readCache}
        readCacheScope={readCacheScope}
        refreshSignal={refreshSignal}
        onClose={onClose}
      />
      {role.groupId ? (
        <RecordSection title={t`Role memory`}>
          <RoleMemorySection groupId={role.groupId} noteId={noteId} />
        </RecordSection>
      ) : null}
    </article>
  );
}

/** The role's requirements, search scope and facts, read and edited with the role panel's own editor. */
function RoleRequirements({
  role,
  readCache,
  readCacheScope,
  refreshSignal,
  onClose,
}: {
  role: Role;
  readCache?: RecruitingReadCache;
  readCacheScope?: string;
  refreshSignal: number;
  onClose: () => void;
}) {
  const model = useRecruitingWorkspace({
    threadId: role.threadId,
    ...(role.groupId ? { groupId: role.groupId } : { botId: role.botId }),
    readCache,
    readCacheScope: readCacheScope ? `${readCacheScope}:role-record:${role.id}` : undefined,
    refreshSignal,
    tab: "role",
    onClose,
  });
  return (
    <Tabs value="role">
      <RecruitingRoleTab model={model} record />
    </Tabs>
  );
}
