import { Trans, useLingui } from "@lingui/react/macro";
import type { Group, RecruitingOverviewRole } from "@rakazo/contracts";
import { RecruitingOverviewRoleSchema } from "@rakazo/contracts";
import { mergeOverviewRole } from "@rakazo/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  NativeSelect,
  Skeleton,
} from "@rakazo/ui-web";
import { Check, ChevronRight, PanelLeftOpen } from "lucide-react";
import { useRef, useState } from "react";
import { ListPager } from "../../components/ListPager";
import { CountUp, STAGGER_MS } from "../../lib/motion";
import type { RecruitingReadCache } from "../../lib/recruiting-read-cache";
import { rememberRecruitingRead, savedRecruitingRead } from "../../lib/recruiting-read-cache";
import { isRoleConversation } from "../../lib/role-conversation";
import { rpc } from "../../lib/rpc";
import type { DashboardRoleView, FunnelStageKey, RoleSummary } from "./dashboard";
import {
  bucketByWeek,
  dashboardStageView,
  firstName,
  openTasks,
  outreachFunnel,
  recentRoles,
  weekStart,
} from "./dashboard";
import type { ShortlistWeekFilter } from "./dashboard-drilldown";
import { KruitWorkMenu } from "./KruitWorkMenu";
import { RecruitingAnalyticsPanel as RecruitingAnalytics } from "./RecruitingAnalyticsPanel";
import { RetryNotice } from "./RetryNotice";
import { SetupChecklist } from "./SetupChecklist";
import { useKeyedRead } from "./shared";

/** Roles listed at once in a Home breakdown. */
const ROLES_PER_PAGE = 10;
type ObservedBooking = { groupId: string; event: RecruitingOverviewRole["bookings"][number] };
type Overview = {
  roles: RoleSummary[];
  incompleteGroups: string[];
  missingGroups: string[];
  /** Active roles the current read has not reported yet; totals stay partial until it ends. */
  pendingGroups: string[];
  bookings: ObservedBooking[];
  bookingUnknownGroups: string[];
};
/** Each reported role's latest read, or "failed" when its own numbers could not be read. */
type RoleReads = ReadonlyMap<string, RecruitingOverviewRole | "failed">;
type OverviewState = { scope?: string; reads: RoleReads; done: boolean; failed?: boolean };

/**
 * The latest Home numbers for this account, kept in the browser so the page opens with them at
 * once while the fresh read streams in. Only counts are kept, never calendar events.
 */
const storedOverviewKey = (scope: string) => `rakazo:home-overview:${scope}`;
function storedOverview(scope: string | undefined): RoleReads | undefined {
  if (!scope) return undefined;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storedOverviewKey(scope)) ?? "null");
    if (!Array.isArray(value)) return undefined;
    const reads = new Map<string, RecruitingOverviewRole>();
    for (const entry of value) {
      const role = RecruitingOverviewRoleSchema.safeParse(entry);
      if (role.success) reads.set(role.data.groupId, role.data);
    }
    return reads;
  } catch {
    return undefined;
  }
}
function storeOverview(scope: string | undefined, reads: RoleReads) {
  if (!scope) return;
  try {
    localStorage.setItem(
      storedOverviewKey(scope),
      JSON.stringify(
        [...reads.values()].flatMap((read) =>
          read === "failed" ? [] : [{ ...read, bookings: [], bookingUnknown: true }],
        ),
      ),
    );
  } catch {
    // A full or blocked browser store only means the next visit starts empty.
  }
}

function overviewFrom(
  rolesByGroup: ReadonlyMap<string, string>,
  state: OverviewState,
): Overview | undefined {
  const groupIds = [...rolesByGroup.keys()];
  const known = groupIds.flatMap((id) => {
    const read = state.reads.get(id);
    return read === "failed" || (read && read.roleId === rolesByGroup.get(id)) ? [read] : [];
  });
  if (!known.length && !state.done) return undefined;
  const roles = known.filter((read) => read !== "failed");
  const missingGroups = groupIds.filter((id) => state.reads.get(id) === "failed");
  const reported = new Set(roles.map((role) => role.groupId));
  const pendingGroups = state.done
    ? []
    : groupIds.filter((id) => !reported.has(id) && state.reads.get(id) !== "failed");
  return {
    roles,
    missingGroups,
    pendingGroups,
    // Saved numbers arrive first marked incomplete; only a finished read can report a failure.
    incompleteGroups: [
      ...(state.done ? roles.filter((role) => role.incomplete).map((role) => role.groupId) : []),
      ...missingGroups,
    ],
    bookings: roles.flatMap((role) =>
      role.bookings.map((event) => ({ groupId: role.groupId, event })),
    ),
    bookingUnknownGroups: [
      ...roles.filter((role) => role.bookingUnknown).map((role) => role.groupId),
      ...missingGroups,
      ...pendingGroups,
    ],
  };
}

/**
 * Every role's numbers from one streamed server read, shown as each role arrives and kept in the
 * Shell's display cache. A refresh keeps the numbers on screen until each role's new read
 * replaces them.
 */
export function useOverview(
  groups: readonly Group[],
  cache: RecruitingReadCache | undefined,
  scope: string | undefined,
  refreshSignal: number,
  loadingRoles: boolean,
) {
  const [retry, setRetry] = useState(0);
  // The sidebar reorders roles as they get busy; only which roles exist matters here.
  const rolesByGroup = new Map(
    groups.flatMap((group) => (group.roleId ? [[group.id, group.roleId] as const] : [])),
  );
  const slot = scope ? `${scope}:home` : undefined;
  const saved = (): OverviewState => ({
    scope,
    reads:
      (slot ? (savedRecruitingRead(cache, slot) as RoleReads | undefined) : undefined) ??
      storedOverview(scope) ??
      new Map(),
    done: false,
  });
  const [state, setState] = useState<OverviewState>(saved);
  const latest = useRef(state);
  latest.current = state;
  // The shared keyed read owns the request: a live refresh revalidates it, and a stream in flight
  // finishes before it is read once more. Each role is shown as the stream reports it.
  const read = useKeyedRead(
    loadingRoles ? null : JSON.stringify([scope, [...rolesByGroup].sort(), retry]),
    async (signal?: AbortSignal) => {
      const previous = latest.current.scope === scope ? latest.current.reads : saved().reads;
      let reads = new Map(
        [...previous].filter(
          ([id, read]) =>
            rolesByGroup.has(id) && (read === "failed" || rolesByGroup.get(id) === read.roleId),
        ),
      );
      const fresh = new Set<string>();
      const show = (done: boolean) => {
        if (!signal?.aborted) setState({ scope, reads, done });
      };
      show(false);
      const events = await rpc.recruiting.overview({}, { signal });
      for await (const event of events) {
        if (signal?.aborted) break;
        if (event.kind === "done") {
          // Roles this read did not report are no longer bound to a role.
          reads = new Map([...reads].filter(([id]) => fresh.has(id)));
          rememberRecruitingRead(cache, slot, reads, cache?.epoch);
          storeOverview(scope, reads);
          show(true);
          return reads;
        }
        const id = event.kind === "role" ? event.role.groupId : event.groupId;
        fresh.add(id);
        // A failed refresh keeps the numbers that were already read.
        if (event.kind === "failed" && reads.has(id) && reads.get(id) !== "failed") continue;
        const shown = reads.get(id);
        reads = new Map(reads).set(
          id,
          event.kind === "role"
            ? mergeOverviewRole(shown === "failed" ? undefined : shown, event.role)
            : "failed",
        );
        // Kept as each role arrives, so leaving Home before the read ends still helps next time.
        storeOverview(scope, reads);
        show(false);
      }
      return reads;
    },
    {},
    refreshSignal,
  );
  const shown = state.scope === scope ? state : saved();
  // A read that failed after its retries keeps the numbers already shown.
  const current = read.failed ? { ...shown, done: true } : shown;
  const failed = read.failed && current.reads.size === 0;
  const data = failed ? undefined : overviewFrom(rolesByGroup, current);
  return {
    data,
    loading: !data && !failed,
    failed,
    retry: () => setRetry((value) => value + 1),
  };
}

type DashboardDrilldown = {
  roleGroups: ReadonlyMap<string, Group>;
  onOpenRole: (
    groupId: string,
    view?: DashboardRoleView,
    filter?: ShortlistWeekFilter,
    eventId?: string,
  ) => void;
};

function RoleBreakdown({
  items,
  view,
  filterForRole,
  genericNavigation,
  roleGroups,
  onOpenRole,
}: DashboardDrilldown & {
  items: readonly { role: RoleSummary; count: number | null; partial?: boolean }[];
  view: DashboardRoleView;
  filterForRole?: (role: RoleSummary) => ShortlistWeekFilter;
  genericNavigation?: boolean;
}) {
  const { t } = useLingui();
  const [page, setPage] = useState(0);
  const pageCount = Math.ceil(items.length / ROLES_PER_PAGE);
  const shown = Math.min(page, Math.max(0, pageCount - 1));
  return (
    <>
      <ul className="mt-3 space-y-1 border-t pt-2" aria-label={t`Projects`} aria-live="polite">
        {items
          .slice(shown * ROLES_PER_PAGE, (shown + 1) * ROLES_PER_PAGE)
          .map(({ role, count, partial }) => {
            const group = roleGroups.get(role.roleId);
            return group ? (
              <li key={role.roleId}>
                <Button
                  variant="ghost"
                  className="h-auto w-full justify-between gap-3 px-2 py-2 text-start font-normal"
                  onClick={() =>
                    filterForRole
                      ? onOpenRole(group.id, view, filterForRole(role))
                      : onOpenRole(group.id, view)
                  }
                >
                  <span className="min-w-0 truncate">
                    {group.name}
                    {genericNavigation ? (
                      <span className="block text-xs text-muted-foreground">
                        <Trans>View role records</Trans>
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {count === null ? "—" : `${partial ? "≥" : ""}${count}`}
                  </span>
                  <ChevronRight size={14} aria-hidden />
                </Button>
              </li>
            ) : null;
          })}
      </ul>
      <ListPager page={shown} pageCount={pageCount} onPage={setPage} />
    </>
  );
}

function WeeklyShortlist({
  roles,
  ...drilldown
}: { roles: readonly RoleSummary[] } & DashboardDrilldown) {
  const { t } = useLingui();
  const [period, setPeriod] = useState(4);
  const [selected, setSelected] = useState<number>();
  const dates = roles.flatMap((role) => role.shortlistedDates);
  const weeks = bucketByWeek(dates, new Date(), period);
  const max = Math.max(1, ...weeks.map((week) => week.count));
  const recorded = weeks.reduce((sum, week) => sum + week.count, 0);
  const undated = dates.filter((date) => !date || !Number.isFinite(Date.parse(date))).length;
  const selectedWeek = weeks.find((week) => week.start.getTime() === selected);
  const labelIndexes = new Set(
    Array.from({ length: 4 }, (_, index) => Math.round((index * (period - 1)) / 3)),
  );
  return (
    <section aria-label={t`Shortlisted profiles`} className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">
            <Trans>Shortlisted profiles</Trans>
          </h3>
          <p
            data-testid="weekly-shortlist-total"
            className="mt-1 text-3xl font-semibold tabular-nums"
          >
            <CountUp value={recorded} />
          </p>
        </div>
        <NativeSelect
          aria-label={t`Shortlist period`}
          value={period}
          onChange={(event) => setPeriod(Number(event.target.value))}
        >
          {[4, 8, 12].map((count) => (
            <option key={count} value={count}>{t`Last ${count} weeks`}</option>
          ))}
        </NativeSelect>
      </div>
      <ol
        className="mt-4 grid h-44 items-end gap-2 px-3"
        style={{ gridTemplateColumns: `repeat(${period}, minmax(0, 1fr))` }}
      >
        {weeks.map((week, index) => {
          const label = week.start.toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
          });
          const showLabel = labelIndexes.has(index);
          return (
            <li
              key={week.start.toISOString()}
              aria-label={t`Week of ${label}: ${week.count}`}
              className="flex h-full min-w-0 flex-col items-center justify-end gap-1"
            >
              <Button
                variant="ghost"
                className="flex h-full w-full flex-col items-center justify-end gap-1 rounded-md p-0 font-normal"
                aria-label={t`Inspect week of ${label}`}
                aria-pressed={selectedWeek === week}
                onClick={() =>
                  setSelected(selectedWeek === week ? undefined : week.start.getTime())
                }
              >
                <span className="text-xs tabular-nums">{week.count}</span>
                <span aria-hidden="true" className="flex h-32 w-full max-w-12 items-end">
                  <span
                    className="rk-rise w-full rounded-t-md bg-primary"
                    style={{
                      height: `${(week.count / max) * 100}%`,
                      minHeight: 2,
                      animationDelay: `${index * STAGGER_MS}ms`,
                    }}
                  />
                </span>
                <span
                  aria-hidden="true"
                  className="relative block h-4 w-full text-xs text-muted-foreground"
                >
                  {showLabel ? (
                    <span
                      data-testid="weekly-shortlist-tick"
                      className="absolute start-1/2 -translate-x-1/2 whitespace-nowrap"
                    >
                      {label}
                    </span>
                  ) : null}
                </span>
              </Button>
            </li>
          );
        })}
      </ol>
      {selectedWeek ? (
        <RoleBreakdown
          {...drilldown}
          view="contacts"
          filterForRole={(role) => {
            const before = new Date(selectedWeek.start);
            before.setDate(before.getDate() + 7);
            return {
              kind: "shortlisted-week",
              roleId: role.roleId,
              from: selectedWeek.start.toISOString(),
              before: before.toISOString(),
              observedThrough: new Date().toISOString(),
            };
          }}
          items={roles.map((role) => ({
            role,
            count: role.shortlistedDates.filter((value) => {
              const time = value ? Date.parse(value) : Number.NaN;
              return (
                Number.isFinite(time) &&
                time <= Date.now() &&
                weekStart(new Date(time)).getTime() === selectedWeek.start.getTime()
              );
            }).length,
          }))}
        />
      ) : null}
      {undated ? (
        <p className="mt-3 text-xs text-muted-foreground">
          <Trans>{undated} without a recorded date</Trans>
        </p>
      ) : null}
    </section>
  );
}

function OutreachFunnel({
  roles,
  incomplete,
  ...drilldown
}: {
  roles: readonly RoleSummary[];
  incomplete: boolean;
} & DashboardDrilldown) {
  const { t } = useLingui();
  const [selected, setSelected] = useState<FunnelStageKey>();
  const labels: Record<FunnelStageKey, string> = {
    shortlisted: t`Shortlisted`,
    contacted: t`Contacted`,
    replied: t`Replied`,
    interested: t`Interested`,
  };
  const stages = outreachFunnel(roles);
  return (
    <section aria-label={t`Outreach funnel`} className="min-w-0 rounded-xl bg-muted/40 p-4">
      <h3 className="text-sm font-medium">
        <Trans>Outreach funnel</Trans>
      </h3>
      <ol className="mt-3 divide-y divide-border">
        {stages.map((stage) => {
          const partial = stage.count !== null && (stage.partial || incomplete);
          return (
            <li key={stage.key} className="min-w-0">
              <Button
                variant="ghost"
                className="h-auto w-full justify-between gap-3 rounded-none px-0 py-2 text-start whitespace-normal font-normal"
                aria-label={t`Inspect ${labels[stage.key]}`}
                aria-pressed={selected === stage.key}
                onClick={() => setSelected(selected === stage.key ? undefined : stage.key)}
              >
                <span className="break-words text-sm text-muted-foreground">
                  {labels[stage.key]}
                </span>
                <span className="text-lg font-semibold tabular-nums">
                  <CountUp value={stage.count} prefix={partial ? "≥" : ""} />
                </span>
                <span className="sr-only">
                  {stage.count === null ? (
                    <Trans>Unknown</Trans>
                  ) : partial ? (
                    <Trans>Partial data</Trans>
                  ) : (
                    " "
                  )}
                </span>
              </Button>
            </li>
          );
        })}
      </ol>
      {selected ? (
        <RoleBreakdown
          {...drilldown}
          view={dashboardStageView(selected)}
          genericNavigation={selected !== "shortlisted"}
          items={roles.map((role) => ({
            role,
            count: role[selected],
          }))}
        />
      ) : null}
      {selected && selected !== "shortlisted" ? (
        <p className="mt-2 text-xs text-muted-foreground">
          <Trans>
            Opens this role’s records. The destination is not filtered to this metric’s exact
            candidates.
          </Trans>
        </p>
      ) : null}
      <p className="mt-3 text-xs text-muted-foreground">
        <Trans>Current totals · all dates</Trans>
      </p>
    </section>
  );
}

/** The signed-in recruiter's open reminders, with Done. */
function YourTasks({
  scope,
  refreshSignal,
  roleGroups,
  onOpenRole,
  project,
}: {
  scope: string | undefined;
  refreshSignal: number;
  /** Role id → its conversation and name, for reminders tied to a role. */
  roleGroups: ReadonlyMap<string, Group>;
  onOpenRole: (
    groupId: string,
    view?: DashboardRoleView,
    filter?: ShortlistWeekFilter,
    eventId?: string,
  ) => void;
  project: string | null;
}) {
  const { t } = useLingui();
  const [reload, setReload] = useState(0);
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState<string>();
  const [saveFailed, setSaveFailed] = useState(false);
  const read = useKeyedRead(
    JSON.stringify([scope]),
    () => rpc.recruiting.reminders.list({ status: "open" }),
    {},
    [refreshSignal, reload],
  );
  const tasks = openTasks(read.data?.items ?? [], new Date()).filter(
    ({ reminder }) =>
      !done.has(reminder.id) &&
      (!project || Boolean(reminder.roleId && roleGroups.get(reminder.roleId)?.id === project)),
  );
  async function complete(id: string) {
    setSaving(id);
    setSaveFailed(false);
    try {
      await rpc.recruiting.reminders.update({ id, status: "done" });
      setDone((current) => new Set(current).add(id));
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(undefined);
    }
  }
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>
          <h2>
            <Trans>Your tasks</Trans>
          </h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-2">
        {read.failed ? (
          <div className="px-2">
            <RetryNotice onRetry={() => setReload((value) => value + 1)}>
              <Trans>Could not load your tasks.</Trans>
            </RetryNotice>
          </div>
        ) : read.loading ? (
          <div role="status" aria-label={t`Loading…`} className="space-y-2 px-2">
            {[0, 1].map((row) => (
              <Skeleton key={row} className="h-9 w-full" />
            ))}
          </div>
        ) : tasks.length ? (
          <ul aria-label={t`Your tasks`}>
            {tasks.map(({ reminder, overdue }) => {
              const role = reminder.roleId ? roleGroups.get(reminder.roleId) : undefined;
              const due = new Date(reminder.dueAt).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              });
              return (
                <li key={reminder.id} className="flex items-center gap-2 px-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm" dir="auto">
                      {reminder.title}
                    </p>
                    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                      {overdue ? (
                        <Badge variant="destructive">
                          <Trans>Overdue</Trans>
                        </Badge>
                      ) : null}
                      <span>{due}</span>
                      {role ? (
                        <button
                          type="button"
                          className="truncate underline-offset-2 hover:underline"
                          dir="auto"
                          onClick={() => onOpenRole(role.id)}
                        >
                          {role.name}
                        </button>
                      ) : null}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={saving === reminder.id}
                    aria-label={t`Mark ${reminder.title} done`}
                    onClick={() => void complete(reminder.id)}
                  >
                    <Check size={15} aria-hidden="true" />
                    <Trans>Done</Trans>
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="px-2 text-sm text-muted-foreground">
            <Trans>No open tasks.</Trans>
          </p>
        )}
        {saveFailed ? (
          <p role="alert" className="px-2 pt-2 text-xs text-destructive">
            <Trans>Could not update this task. Try again.</Trans>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function OverviewSkeleton() {
  const { t } = useLingui();
  return (
    <div role="status" aria-label={t`Loading…`} className="grid items-start gap-6 md:grid-cols-2">
      {[0, 1].map((item) => (
        <div key={item} className="space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-40 w-full" />
        </div>
      ))}
    </div>
  );
}

/**
 * The roles waiting on the recruiter: a send to approve or a question to answer, from the same
 * pending-card fact the role list and the Kruit dock read (PM fieldbook 12-14: Home should show
 * what needs a decision). Each row opens the role, where the original card is answered.
 */
function NeedsAttention({
  groups,
  onOpenRole,
}: {
  groups: readonly Group[];
  onOpenRole: (groupId: string) => void;
}) {
  const { t } = useLingui();
  const waiting = groups.filter((group) => group.attention ?? group.needsInput);
  if (!waiting.length) return null;
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>
          <h2>
            <Trans>Needs your attention</Trans>
          </h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-2">
        <ul aria-label={t`Needs your attention`}>
          {waiting.map((group) => (
            <li key={group.id}>
              <Button
                variant="ghost"
                className="h-auto w-full justify-start gap-3 px-2 py-2 text-start font-normal"
                onClick={() => onOpenRole(group.id)}
              >
                <span className="min-w-0 flex-1 truncate" dir="auto">
                  {group.name}
                </span>
                <Badge variant="secondary" className="shrink-0 font-normal">
                  {group.attention === "approval" ? (
                    <Trans>Needs approval</Trans>
                  ) : (
                    <Trans>Needs your response</Trans>
                  )}
                </Badge>
                <ChevronRight size={15} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/** The recruiting Home: a greeting, shortlist and outreach numbers, and recent roles. */
export function HomeDashboard({
  userName,
  loadingRoles = false,
  groups,
  readCache,
  readCacheScope,
  refreshSignal = 0,
  onOpenRole,
  onOpenWork,
  onOpenNavigation,
  navigationCollapsed = false,
}: {
  userName?: string | null;
  loadingRoles?: boolean;
  groups: readonly Group[];
  readCache?: RecruitingReadCache;
  /** User and Space the cached overview belongs to. */
  readCacheScope?: string;
  refreshSignal?: number;
  onOpenRole: (
    groupId: string,
    view?: DashboardRoleView,
    filter?: ShortlistWeekFilter,
    eventId?: string,
  ) => void;
  onOpenNavigation?: () => void;
  onOpenWork?: (view: "tasks" | "routines") => void;
  navigationCollapsed?: boolean;
}) {
  const { t } = useLingui();
  const activeGroups = groups.filter((group) => !group.archivedAt && isRoleConversation(group));
  const overview = useOverview(activeGroups, readCache, readCacheScope, refreshSignal, loadingRoles);
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [selection, setSelection] = useState<{ scope: string | undefined; id: string | null }>({
    scope: readCacheScope,
    id: null,
  });
  const project =
    selection.scope === readCacheScope && activeGroups.some((group) => group.id === selection.id)
      ? selection.id
      : null;
  const selectedGroups = project
    ? activeGroups.filter((group) => group.id === project)
    : activeGroups;
  const selectedRoles = (overview.data?.roles ?? []).filter((role) =>
    selectedGroups.some((group) => group.id === role.groupId),
  );
  const incomplete =
    overview.data?.incompleteGroups.some((id) => !project || id === project) ?? false;
  const missing = overview.data?.missingGroups.some((id) => !project || id === project) ?? false;
  const pending = overview.data?.pendingGroups.some((id) => !project || id === project) ?? false;
  const recents = recentRoles(selectedGroups);
  const name = firstName(userName);
  const roleGroups = new Map(
    activeGroups.flatMap((group) => (group.roleId ? [[group.roleId, group] as const] : [])),
  );
  if (analyticsOpen)
    return (
      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto bg-background">
        <div className="mx-auto w-full max-w-5xl p-4 md:p-8">
          <Button variant="ghost" onClick={() => setAnalyticsOpen(false)}>
            <Trans>Back to overview</Trans>
          </Button>
          <RecruitingAnalytics
            accountKey={readCacheScope ?? "current"}
            load={rpc.recruiting.analytics}
          />
        </div>
      </div>
    );
  return (
    <div className="rk-scroll min-h-0 flex-1 overflow-y-auto bg-background">
      <div className="rk-stagger mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:px-8 md:py-10">
        <div className="flex flex-wrap items-center gap-2">
          {onOpenNavigation ? (
            <Button
              variant="ghost"
              size="icon-sm"
              className={navigationCollapsed ? undefined : "md:hidden"}
              aria-label={t`Open navigation`}
              onClick={onOpenNavigation}
            >
              <PanelLeftOpen size={19} aria-hidden="true" />
            </Button>
          ) : null}
          <h1
            data-testid="home-greeting"
            className="text-2xl font-semibold tracking-tight"
            dir="auto"
          >
            {name ? <Trans>Hello, {name}</Trans> : <Trans>Hello</Trans>}
          </h1>
          {onOpenWork ? <KruitWorkMenu onOpen={onOpenWork} /> : null}
          <Button variant="outline" className="ms-auto" onClick={() => setAnalyticsOpen(true)}>
            <Trans>View analytics</Trans>
          </Button>
          <div className="w-full min-w-0 sm:w-64">
            <NativeSelect
              aria-label={t`Project`}
              className="w-full"
              value={project ?? ""}
              onChange={(event) =>
                setSelection({ scope: readCacheScope, id: event.target.value || null })
              }
            >
              <option value="">
                <Trans>All projects</Trans>
              </option>
              {activeGroups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>
        <SetupChecklist />
        <NeedsAttention groups={selectedGroups} onOpenRole={onOpenRole} />
        <div className="grid items-start gap-6 md:grid-cols-2">
          <Card size="sm">
            <CardHeader>
              <CardTitle>
                <h2>
                  <Trans>Recents</Trans>
                </h2>
              </CardTitle>
            </CardHeader>
            <CardContent className="px-2">
              {loadingRoles ? (
                <OverviewSkeleton />
              ) : recents.length ? (
                <ul aria-label={t`Recents`} className="rk-stagger">
                  {recents.map((group) => (
                    <li key={group.id}>
                      <Button
                        variant="ghost"
                        className="h-auto w-full justify-start gap-3 px-2 py-2 text-start font-normal"
                        onClick={() => onOpenRole(group.id)}
                      >
                        <span className="min-w-0 flex-1 truncate" dir="auto">
                          {group.name}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {new Date(group.updatedAt).toLocaleDateString()}
                        </span>
                        <ChevronRight size={15} aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-2 text-sm text-muted-foreground">
                  <Trans>No roles yet.</Trans>
                </p>
              )}
            </CardContent>
          </Card>
          {loadingRoles ? (
            <OverviewSkeleton />
          ) : (
            <YourTasks
              key={readCacheScope}
              scope={readCacheScope}
              refreshSignal={refreshSignal}
              roleGroups={roleGroups}
              onOpenRole={onOpenRole}
              project={project}
            />
          )}
        </div>
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>
                <Trans>Overview</Trans>
              </h2>
            </CardTitle>
          </CardHeader>
          <CardContent
            data-testid="home-overview"
            data-state={
              loadingRoles
                ? "loading"
                : overview.failed ||
                    (overview.data && selectedRoles.length === 0 && !pending && missing)
                  ? "error"
                  : !overview.data || (selectedRoles.length === 0 && pending)
                    ? "loading"
                    : "ready"
            }
          >
            {loadingRoles ? (
              <OverviewSkeleton />
            ) : overview.failed ? (
              <RetryNotice onRetry={overview.retry}>
                <Trans>Could not load your overview.</Trans>
              </RetryNotice>
            ) : !overview.data ? (
              <OverviewSkeleton />
            ) : selectedRoles.length === 0 ? (
              pending ? (
                <OverviewSkeleton />
              ) : missing ? (
                <RetryNotice onRetry={overview.retry}>
                  <Trans>Could not load your overview.</Trans>
                </RetryNotice>
              ) : (
                <p className="py-6 text-sm text-muted-foreground">
                  <Trans>No roles yet. Paste a job description in Kruit to start one.</Trans>
                </p>
              )
            ) : (
              <>
                <div className="grid gap-8 md:grid-cols-2">
                  <WeeklyShortlist
                    roles={selectedRoles}
                    roleGroups={roleGroups}
                    onOpenRole={onOpenRole}
                  />
                  <OutreachFunnel
                    roles={selectedRoles}
                    incomplete={missing || pending}
                    roleGroups={roleGroups}
                    onOpenRole={onOpenRole}
                  />
                </div>
                {incomplete ? (
                  <RetryNotice onRetry={overview.retry}>
                    <Trans>Some roles could not be read.</Trans>
                  </RetryNotice>
                ) : null}
              </>
            )}
          </CardContent>
        </Card>
        {overview.data ? (
          <Card size="sm">
            <CardHeader>
              <CardTitle>
                <h2>
                  <Trans>Upcoming interviews</Trans>
                </h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2" aria-label={t`Upcoming interviews`}>
                {overview.data.bookings
                  .filter((booking) => !project || booking.groupId === project)
                  .sort(
                    (left, right) => Date.parse(left.event.start) - Date.parse(right.event.start),
                  )
                  .slice(0, 6)
                  .map((booking) => {
                    const group = groups.find((group) => group.id === booking.groupId);
                    return group ? (
                      <li key={JSON.stringify([booking.groupId, booking.event.id])}>
                        <Button
                          variant="ghost"
                          className="h-auto w-full justify-between gap-3 whitespace-normal text-start"
                          onClick={() =>
                            onOpenRole(booking.groupId, "interview", undefined, booking.event.id)
                          }
                        >
                          <span>
                            <span className="block">{booking.event.title || t`Interview`}</span>
                            <span className="block text-xs text-muted-foreground">
                              {group.name}
                            </span>
                          </span>
                          <time dateTime={booking.event.start} className="text-xs">
                            {new Date(booking.event.start).toLocaleString()}
                          </time>
                        </Button>
                      </li>
                    ) : null;
                  })}
              </ul>
              {!overview.data.bookings.some(
                (booking) => !project || booking.groupId === project,
              ) ? (
                <p className="text-sm text-muted-foreground">
                  <Trans>No interviews booked yet.</Trans>
                </p>
              ) : null}
              {overview.data.bookingUnknownGroups.some((id) => !project || id === project) ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  <Trans>Some calendars are unavailable.</Trans>
                </p>
              ) : null}
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
