import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingAccountViewOutput } from "@rakazo/contracts";
import { Badge, Button, buttonVariants, Input } from "@rakazo/ui-web";
import { ArrowLeft, ArrowUpRight, PanelLeftOpen, Search } from "lucide-react";
import type { MouseEvent } from "react";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { formatRelativeTime } from "../../lib/relative-time";
import { rpc } from "../../lib/rpc";
import { RoleMemorySection } from "../KnowledgeSection";
import { RetryNotice } from "./RetryNotice";
import { TabLoading, useKeyedRead } from "./shared";

/** Each row's status costs a few reads, so a page stays well inside one status request. */
const PAGE_SIZE = 25;
type Role = RecruitingAccountViewOutput["roles"][number];
type RoleStatus = NonNullable<RecruitingAccountViewOutput["items"][number]["status"]>;

export function recruitingRoleHref(role: Role) {
  if (role.groupId) return `/app/g/${encodeURIComponent(role.groupId)}?view=conversation`;
  if (role.botId) return `/app/${encodeURIComponent(role.botId)}?view=conversation`;
  return null;
}

/** Remaining people of the role's current "find N" request, while it is still being collected. */
function openRequest(status: RoleStatus | undefined) {
  const progress = status?.progress;
  if (!progress?.target || progress.stopped || !progress.remaining) return null;
  return { found: progress.target - progress.remaining, target: progress.target };
}

/**
 * Every role with its state, like a CRM's job list: the complete catalog is searched and paged
 * here, and each visible page reads its saved counts. A selected role opens its record with the
 * role's own memory.
 */
export function RecruitingRolesDirectory({
  spaceId,
  onNavigate,
  onOpenNavigation,
  refreshSignal = 0,
  clientOf = () => undefined,
}: {
  spaceId?: string;
  onNavigate: (href: string) => void;
  onOpenNavigation?: () => void;
  refreshSignal?: number;
  /** The client a recruiter filed this role's conversation under, if any. */
  clientOf?: (groupId: string) => string | undefined;
}) {
  const { t } = useLingui();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [reload, setReload] = useState(0);
  const [pagination, setPagination] = useState({ query: "", page: 0 });
  const read = useKeyedRead(
    spaceId ? JSON.stringify(["roles-directory", spaceId, refreshSignal, reload]) : null,
    () => rpc.recruiting.accountView({ view: "roles", roleDirectoryOnly: true, limit: 1 }),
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
  const page = pagination.query === needle ? Math.min(pagination.page, pages - 1) : 0;
  const offset = page * PAGE_SIZE;
  const visible = roles.slice(offset, offset + PAGE_SIZE);
  const selectedId = params.get("detail");
  const selected = read.data?.roles.find((role) => role.id === selectedId);
  // The selected role keeps its status when a search filters it off the page.
  const statusIds = [
    ...new Set([...visible.map((role) => role.id), ...(selected ? [selected.id] : [])]),
  ];
  const statuses = useKeyedRead(
    spaceId && statusIds.length
      ? JSON.stringify(["roles-status", spaceId, refreshSignal, reload, statusIds])
      : null,
    (signal) =>
      rpc.recruiting.accountView(
        { view: "roles", roleIds: statusIds, limit: statusIds.length },
        { signal },
      ),
  );
  const statusOf = (roleId: string) =>
    statuses.data?.items.find((item) => item.roleId === roleId)?.status;
  const select = (roleId: string | null) => {
    const next = new URLSearchParams(params);
    if (roleId) next.set("detail", roleId);
    else next.delete("detail");
    setParams(next);
  };
  const openConversation = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    onNavigate(href);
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
      <div className={selected ? "max-md:hidden" : undefined}>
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
              setQuery(event.target.value);
              setPagination({ query: event.target.value.trim().toLocaleLowerCase(), page: 0 });
            }}
            className="ps-9"
          />
        </div>
      </div>
      {!spaceId || read.loading ? (
        <TabLoading />
      ) : read.failed ? (
        <RetryNotice onRetry={() => setReload((value) => value + 1)}>
          <Trans>Could not load roles.</Trans>
        </RetryNotice>
      ) : (
        <div
          className={
            selected
              ? "grid min-h-0 items-start gap-5 md:grid-cols-[minmax(0,1fr)_minmax(320px,400px)]"
              : "flex min-h-0 flex-col"
          }
        >
          <div className={`flex min-w-0 flex-col gap-3 ${selected ? "max-md:hidden" : ""}`}>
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
                <table className="w-full min-w-[640px] text-left text-sm">
                  <thead className="bg-muted text-xs text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2 font-medium">
                        <Trans>Role</Trans>
                      </th>
                      <th className="px-3 py-2 font-medium">
                        <Trans>Status</Trans>
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        <Trans>Found</Trans>
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        <Trans>Shortlisted</Trans>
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
                  <tbody className="divide-y divide-border">
                    {visible.map((role) => {
                      const href = recruitingRoleHref(role);
                      const status = statusOf(role.id);
                      return (
                        <tr
                          key={role.id}
                          aria-selected={role.id === selectedId}
                          className={role.id === selectedId ? "bg-muted" : "hover:bg-muted/60"}
                        >
                          <td className="px-4 py-3">
                            <button
                              type="button"
                              onClick={() => select(role.id)}
                              className="block w-full min-w-0 break-words text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              dir="auto"
                            >
                              {role.title}
                              {client(role) ? (
                                <span className="block text-xs text-muted-foreground">
                                  {client(role)}
                                </span>
                              ) : null}
                            </button>
                          </td>
                          <td className="px-3 py-3">
                            <StatusCell status={status} loading={statuses.loading} />
                          </td>
                          <td className="px-3 py-3 text-end tabular-nums">
                            {status?.savedPeople ?? "—"}
                          </td>
                          <td className="px-3 py-3 text-end tabular-nums">
                            {status ? status.shortlisted : "—"}
                          </td>
                          <td className="px-3 py-3 text-muted-foreground">
                            {status?.lastActivityAt
                              ? formatRelativeTime(status.lastActivityAt)
                              : "—"}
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
                  onClick={() => setPagination({ query: needle, page: page - 1 })}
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
                  onClick={() => setPagination({ query: needle, page: page + 1 })}
                >
                  <Trans>Next</Trans>
                </Button>
              </nav>
            ) : null}
          </div>
          {selected ? (
            <RoleRecord
              key={selected.id}
              role={selected}
              client={client(selected)}
              status={statusOf(selected.id)}
              statusLoading={statuses.loading}
              onClose={() => select(null)}
              onOpenConversation={openConversation}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

function StatusCell({ status, loading }: { status?: RoleStatus; loading: boolean }) {
  if (!status) return <span className="text-muted-foreground">{loading ? "…" : "—"}</span>;
  if (status.waitingOnYou)
    return (
      <Badge variant="secondary" title={status.waitingOnYou.text}>
        <Trans>Waiting on you</Trans>
      </Badge>
    );
  const request = openRequest(status);
  if (request)
    return (
      <span>
        <Trans>
          Finding {request.found} of {request.target}
        </Trans>
      </span>
    );
  return <span className="text-muted-foreground">—</span>;
}

function RoleRecord({
  role,
  client,
  status,
  statusLoading,
  onClose,
  onOpenConversation,
}: {
  role: Role;
  client?: string;
  status?: RoleStatus;
  statusLoading: boolean;
  onClose: () => void;
  onOpenConversation: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const { t } = useLingui();
  const href = recruitingRoleHref(role);
  const request = openRequest(status);
  const grades = Object.entries(status?.grades ?? {});
  return (
    <aside
      aria-label={role.title}
      className="flex min-w-0 flex-col gap-5 rounded-xl border border-border p-4"
    >
      <div className="flex items-start gap-2">
        <Button variant="ghost" size="icon-sm" aria-label={t`Back to roles`} onClick={onClose}>
          <ArrowLeft size={16} aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-base font-semibold" dir="auto">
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
      </div>
      {status ? (
        <dl className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">
              <Trans>Found</Trans>
            </dt>
            <dd className="tabular-nums">{status.savedPeople ?? "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">
              <Trans>Shortlisted</Trans>
            </dt>
            <dd className="tabular-nums">{status.shortlisted}</dd>
          </div>
          {grades.length ? (
            <div className="col-span-2">
              <dt className="text-xs text-muted-foreground">
                <Trans>Grades</Trans>
              </dt>
              <dd>{grades.map(([grade, count]) => `${grade} ${count}`).join(" · ")}</dd>
            </div>
          ) : null}
          {request ? (
            <div className="col-span-2">
              <dt className="text-xs text-muted-foreground">
                <Trans>Current request</Trans>
              </dt>
              <dd>
                <Trans>
                  Finding {request.found} of {request.target}
                </Trans>
              </dd>
            </div>
          ) : null}
          {status.waitingOnYou ? (
            <div className="col-span-2">
              <dt className="text-xs text-muted-foreground">
                <Trans>Waiting on you</Trans>
              </dt>
              <dd className="break-words" dir="auto">
                {status.waitingOnYou.text}
              </dd>
            </div>
          ) : null}
          {status.lastActivityAt ? (
            <div className="col-span-2">
              <dt className="text-xs text-muted-foreground">
                <Trans>Last activity</Trans>
              </dt>
              <dd>{formatRelativeTime(status.lastActivityAt)}</dd>
            </div>
          ) : null}
        </dl>
      ) : statusLoading ? (
        <TabLoading />
      ) : null}
      {role.groupId ? (
        <section aria-label={t`Role memory`} className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">
            <Trans>Role memory</Trans>
          </h3>
          <RoleMemorySection groupId={role.groupId} />
        </section>
      ) : null}
    </aside>
  );
}
