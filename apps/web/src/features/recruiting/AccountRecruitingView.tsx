import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, Group, RecruitingCorrespondenceReference } from "@rakazo/contracts";
import {
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  NativeSelect,
  NativeSelectOption,
} from "@rakazo/ui-web";
import { ArrowUpRight, Mail, PanelLeftOpen, ShieldCheck } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ListPager } from "../../shared/components/ListPager";
import { writeComposerDraft } from "../../shared/composer-draft";
import { localTimezone } from "../../shared/local-timezone";
import { isAccountRecruitingView } from "../../shared/recruiting-read-view";
import { rpc } from "../../shared/rpc";
import type { InboxReplyThread } from "./AccountInbox";
import { AccountInbox } from "./AccountInbox";
import { AdminPool } from "./AdminPool";
import { AllContacts } from "./AllContacts";
import { OPEN_PROFILE_FROM_ANOTHER_PAGE } from "./detail";
import { InterviewCalendar } from "./InterviewCalendar";
import { useInterviewOutcomes } from "./InterviewOutcome";
import { InterviewSchedule } from "./InterviewSchedule";
import { RecruitingRoutines } from "./RecruitingRoutines";
import { RetryNotice } from "./RetryNotice";
import { RoleEmailTabs } from "./RoleEmailTabs";
import { RoleFunnel } from "./RoleFunnel";
import { formatDate, RecruitingReadCacheContext, TabLoading, useKeyedRead } from "./shared";


// Each role reads its own CRM, mail and calendar records, so a page shows a few roles at a time.
const ROLES_PER_PAGE = 5;
const MAIL_PER_PAGE = 30;
/** Roles per read of the all-roles Interview list, which reads every role (one list of interviews). */
const INTERVIEW_ROLES_PER_READ = 50;
// The all-roles Inbox reads each role on its own and shows it when it arrives, so one role with a
// large CRM never holds back the others. It reads one fewer at a time than the shared recruiting
// read limit (RECRUITING_READ_LIMIT, 4): with every slot taken, the sidebar's role list waited 4 s
// for one (stage 12-09). Interview reads a page of roles in one request: the roles share the
// account calendar and the server reads them side by side (stage 12-10: five roles 3.9 s in one
// request, 7.3-12.2 s as one request per role behind the read slots).
const PER_ROLE_VIEWS = new Set(["inbox"]);
const PER_ROLE_READS = 3;

type AccountPage = Awaited<ReturnType<typeof rpc.recruiting.accountView>>;

type AccountItem = AccountPage["items"][number];

/** A role's next rows appended to the rows already shown, without repeating one. */
function withMoreRows(item: AccountItem, update: AccountItem): AccountItem {
  return {
    ...item,
    ...update,
    ...(item.candidates && update.candidates
      ? {
          candidates: {
            ...update.candidates,
            items: [
              ...new Map(
                [...item.candidates.items, ...update.candidates.items].map((person) => [
                  person.key,
                  person,
                ]),
              ).values(),
            ],
          },
        }
      : {}),
    ...(item.feedback && update.feedback
      ? {
          feedback: {
            ...update.feedback,
            feedback: [
              ...new Map(
                [...item.feedback.feedback, ...update.feedback.feedback].map((feedback) => [
                  feedback.id,
                  feedback,
                ]),
              ).values(),
            ],
          },
        }
      : {}),
    ...(item.correspondence && update.correspondence
      ? {
          correspondence: {
            ...update.correspondence,
            events: [
              ...new Map(
                [...item.correspondence.events, ...update.correspondence.events].map((event) => [
                  event.id,
                  event,
                ]),
              ).values(),
            ],
            emails: [...item.correspondence.emails, ...update.correspondence.emails],
            contacts: [...item.correspondence.contacts, ...update.correspondence.contacts],
          },
        }
      : {}),
  };
}

/** Which conversations the Emails page lists. */
export type MailState = "all" | "needs_reply" | "awaiting" | "scheduled" | "interested";
const MAIL_STATES: readonly MailState[] = [
  "all",
  "needs_reply",
  "awaiting",
  "scheduled",
  "interested",
];
/** The Emails page tab a link asks for (`mail=`), so a count elsewhere can open its list. */
function requestedMailState(value: string | null): MailState {
  return MAIL_STATES.find((state) => state === value) ?? "all";
}

/** One account-scoped server read; changing a role never opens its conversation. */
export function AccountRecruitingView({
  accountKey,
  spaceId,
  groups,
  bots,
  groupId,
  refreshSignal,
  onOpenNavigation,
  onOpenConnections,
  roleId,
  isAdmin = false,
}: {
  accountKey: string;
  spaceId?: string;
  groups: readonly Group[];
  bots: readonly Bot[];
  groupId?: string;
  refreshSignal: number;
  onOpenNavigation: () => void;
  onOpenConnections: () => void;
  /** The page opened from a role's own navigation: it shows only that role. */
  roleId?: string;
  /** WeKruit staff: the admin view of the internal pools is theirs. */
  isAdmin?: boolean;
}) {
  const { t, i18n } = useLingui();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const readCache = useContext(RecruitingReadCacheContext);
  const requested = params.get("view");
  // Staff's admin view of the internal pools reads none of the account's recruiting pages.
  const adminView = requested === "admin";
  // Sent emails and Inbox are one Emails page (decided 2026-12-14); old links still open it.
  const view =
    requested === "sequence"
      ? "inbox"
      : isAccountRecruitingView(requested) && requested !== "admin"
        ? requested
        : "shortlist";
  const role = params.get("role") ?? roleId ?? "all";
  const scopedGroupId = params.has("role") || roleId ? undefined : groupId;
  // Every role's people in one list, filtered and paged by the server.
  const globalInbox = view === "inbox";
  const mailAnchor =
    globalInbox && role !== "all" && params.get("mailThread") && params.get("mailMessage")
      ? { roleId: role, key: params.get("mailThread")!, emailId: params.get("mailMessage")! }
      : undefined;
  function clearMailAnchor() {
    if (!params.has("mailThread")) return;
    const next = new URLSearchParams(params);
    next.delete("mailThread");
    next.delete("mailMessage");
    setParams(next);
  }
  const urlQuery = params.get("query") ?? "";
  const [mailQuery, setMailQuery] = useState(urlQuery);
  const [mailSearch, setMailSearch] = useState(urlQuery.trim());
  useEffect(() => setMailQuery(urlQuery), [urlQuery]);
  const requestedMail = params.get("mail");
  const [mailState, setMailState] = useState<MailState>(requestedMailState(requestedMail));
  useEffect(() => setMailState(requestedMailState(requestedMail)), [requestedMail]);
  useEffect(() => {
    if (!location.state?.recruitingSearch) return;
    setMailQuery(urlQuery);
    setMailSearch(urlQuery.trim());
    setMailState("all");
  }, [location.key]);
  useEffect(() => {
    const timer = setTimeout(() => setMailSearch(mailQuery.trim()), 300);
    return () => clearTimeout(timer);
  }, [mailQuery]);
  const allContacts = view === "contacts" && role === "all" && !scopedGroupId;
  const [loadingMore, setLoadingMore] = useState<string>();
  const [moreFailed, setMoreFailed] = useState(false);
  const [taskError, setTaskError] = useState(false);
  const [reload, setReload] = useState(0);
  const pageKey = JSON.stringify([
    accountKey,
    view,
    role,
    scopedGroupId,
    globalInbox ? [mailSearch, mailState, mailAnchor] : null,
  ]);
  // One list of interviews across every role: an interview never hides on another page of roles.
  const allInterviews = view === "interview" && role === "all" && !scopedGroupId;
  // Mail and role lists page by number; routines keep their forward cursor.
  const numbered =
    (globalInbox && !mailAnchor) ||
    (view !== "routines" && !allInterviews && role === "all" && !scopedGroupId);
  const [pagination, setPagination] = useState<{ key: string; cursor?: string; page?: number }>();
  const cursor = pagination?.key === pageKey ? pagination.cursor : undefined;
  const pageIndex = pagination?.key === pageKey ? (pagination.page ?? 0) : 0;
  const revision = JSON.stringify([reload, refreshSignal]);
  const readKey = JSON.stringify([pageKey, cursor, pageIndex]);
  // The all-roles pages show each role as it arrives on their first read; a refresh keeps the
  // page on screen until the whole fresh read lands.
  const [arriving, setArriving] = useState<{ key: string; page: AccountPage; ids: string[] }>();
  const read = useKeyedRead<{
    page: AccountPage;
    mail?: Awaited<ReturnType<typeof rpc.recruiting.globalInbox>>;
  }>(
    view === "routines" ||
      allContacts ||
      adminView ||
      (globalInbox && !spaceId)
      ? null
      : readKey,
    async (signal) => {
      if (globalInbox) {
        const data = await rpc.recruiting.globalInbox(
          {
            spaceId: spaceId!,
            ...(mailAnchor
              ? { thread: mailAnchor }
              : {
                  ...(role !== "all" ? { roleId: role } : {}),
                  ...(mailSearch ? { query: mailSearch } : {}),
                  ...(mailState !== "all" ? { state: mailState } : {}),
                  ...(pageIndex ? { offset: pageIndex * MAIL_PER_PAGE } : {}),
                }),
            limit: MAIL_PER_PAGE,
          },
          { signal },
        );
        const items: AccountPage["items"] = [];
        for (const entry of data.items) {
          let item = items.find((item) => item.roleId === entry.roleId);
          if (!item) {
            item = {
              roleId: entry.roleId,
              correspondence: {
                roleId: entry.roleId,
                status: "ready",
                checkedAt: data.coverage.checkedAt,
                connectionChanged: false,
                connections: [],
                emails: [],
                events: [],
                contacts: [],
                partial: true,
                nextCursor: null,
              },
            };
            items.push(item);
          }
          item.correspondence!.emails.push(entry.email);
          if (entry.person) {
            item.candidates ??= {
              items: [],
              nextCursor: null,
              total: null,
              counts: { shortlisted: 0, replied: 0 },
              crmStatus: "ok",
              crmCountsComplete: false,
            };
            if (!item.candidates.items.some((person) => person.key === entry.person!.key))
              item.candidates.items.push(entry.person);
          }
        }
        return { page: { roles: data.roles, items, nextCursor: data.nextCursor }, mail: data };
      }
      if (PER_ROLE_VIEWS.has(view) && role === "all" && !scopedGroupId) {
        const list = await rpc.recruiting.accountView(
          {
            view: "roles",
            roleDirectoryOnly: true,
            ...(pageIndex ? { offset: pageIndex * ROLES_PER_PAGE } : {}),
            limit: ROLES_PER_PAGE,
          },
          { signal, context: { readPriority: "page" } },
        );
        const order = list.items.map((item) => item.roleId);
        const items: AccountPage["items"] = [];
        let pendingIds = order;
        const show = () =>
          setArriving({
            key: readKey,
            page: {
              ...list,
              items: [...items].sort((a, b) => order.indexOf(a.roleId) - order.indexOf(b.roleId)),
            },
            ids: pendingIds,
          });
        show();
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(PER_ROLE_READS, order.length) }, async () => {
            while (next < order.length && !signal?.aborted) {
              const roleId = order[next++]!;
              const result = await rpc.recruiting.accountView(
                { view, roleId, limit: 1 },
                { signal, context: { readPriority: "page" } },
              );
              const item = result.items[0];
              if (item) items.push(item);
              pendingIds = pendingIds.filter((id) => id !== roleId);
              show();
            }
          }),
        );
        return {
          page: {
            ...list,
            items: items.sort((a, b) => order.indexOf(a.roleId) - order.indexOf(b.roleId)),
          },
        };
      }
      if (allInterviews) {
        let all: AccountPage | undefined;
        do {
          const next: AccountPage = await rpc.recruiting.accountView(
            {
              view,
              ...(all?.nextCursor ? { cursor: all.nextCursor } : {}),
              limit: INTERVIEW_ROLES_PER_READ,
            },
            { signal, context: { readPriority: "page" } },
          );
          all = all
            ? {
                ...next,
                roles: [...all.roles, ...next.roles],
                items: [...all.items, ...next.items],
              }
            : next;
        } while (all.nextCursor && !signal?.aborted);
        return { page: all };
      }
      return {
        page: await rpc.recruiting.accountView(
          {
            view,
            ...(scopedGroupId ? { groupId: scopedGroupId } : role !== "all" ? { roleId: role } : {}),
            ...(numbered ? (pageIndex ? { offset: pageIndex * ROLES_PER_PAGE } : {}) : { cursor }),
            limit: ROLES_PER_PAGE,
          },
          { context: { readPriority: "page" } },
        ),
      };
    },
    {},
    [reload, refreshSignal],
  );
  const streaming = !read.data && arriving?.key === readKey ? arriving : undefined;
  const indexedMail = globalInbox ? read.data?.mail : undefined;
  // A page past the end carries no count; keep the last one for these filters.
  const [mailCount, setMailCount] = useState<{ key: string; total: number }>();
  useEffect(() => {
    if (indexedMail && indexedMail.total !== null)
      setMailCount({ key: pageKey, total: indexedMail.total });
  }, [indexedMail]);
  const mailTotal = mailCount?.key === pageKey ? mailCount.total : null;
  // Rows a role's "load more" appended, kept through a live refresh of the page they extend.
  const [appended, setAppended] = useState<{
    key: string;
    updates: Map<string, AccountPage["items"]>;
  }>();
  const updates = appended?.key === readKey ? appended.updates : undefined;
  const base = read.data?.page ?? streaming?.page;
  const page = base && {
    ...base,
    items: base.items.map((item) =>
      (updates?.get(item.roleId) ?? []).reduce(withMoreRows, item),
    ),
  };
  const pending = streaming?.ids ?? [];
  const loading = read.loading && !streaming;
  const failed = read.failed || moreFailed;
  useEffect(() => setMoreFailed(false), [readKey]);
  const loadMore = async (roleId: string, itemCursor: string) => {
    if (!page || view === "routines" || loadingMore) return;
    setLoadingMore(roleId);
    try {
      const next = await rpc.recruiting.accountView({ view, roleId, itemCursor, limit: 20 });
      const update = next.items[0];
      if (update)
        setAppended((current) => {
          const map = new Map(current?.key === readKey ? current.updates : []);
          map.set(roleId, [...(map.get(roleId) ?? []), update]);
          return { key: readKey, updates: map };
        });
    } catch {
      setMoreFailed(true);
    } finally {
      setLoadingMore(undefined);
    }
  };
  type CalendarEvent = NonNullable<AccountPage["items"][number]["correspondence"]>["events"][number];
  const calendarRows = new Map<
    string,
    { event: CalendarEvent; roles: Map<string, { roleId: string; booked: boolean }> }
  >();
  for (const item of page?.items ?? []) {
    const title = page?.roles.find((entry) => entry.id === item.roleId)?.title;
    for (const event of item.correspondence?.events ?? []) {
      const row = calendarRows.get(event.id) ?? { event, roles: new Map() };
      if (title)
        row.roles.set(title, { roleId: item.roleId, booked: event.roleAssociation === "booking" });
      // The candidate is the one the booking role names, else whichever role matched a guest.
      if (event.roleAssociation === "booking" || !row.event.candidateKey) row.event = event;
      calendarRows.set(event.id, row);
    }
  }
  const events = [...calendarRows.values()].map(({ event, roles }) => {
    // An interview booked from a role is that role's; a guest who is on other roles' lists too
    // does not make it theirs.
    const booked = [...roles].filter(([, entry]) => entry.booked);
    const owners = booked.length ? booked : [...roles];
    const roleTitle = owners.map(([title]) => title).join(" / ");
    return {
      ...event,
      roleAssociation: booked.length ? ("booking" as const) : event.roleAssociation,
      roleId: owners.length === 1 ? owners[0]![1].roleId : undefined,
      role: role === "all" && !scopedGroupId ? roleTitle : undefined,
      title:
        role === "all" && !scopedGroupId ? `${roleTitle} · ${event.title ?? ""}` : event.title,
    };
  });
  const openInterviewCandidate = (event: { roleId?: string; candidateKey?: string }) => {
    const groupId = page?.roles.find((entry) => entry.id === event.roleId)?.groupId;
    if (groupId && event.candidateKey)
      navigate(
        `/app/g/${encodeURIComponent(groupId)}?${new URLSearchParams({ view: "contacts", detail: `contact.sourced:${event.candidateKey}` })}`,
        OPEN_PROFILE_FROM_ANOTHER_PAGE,
      );
  };
  // Moving or cancelling happens in the role that owns the interview, at that event.
  const openInterviewInRole = (event: { roleId?: string; id: string }) => {
    const groupId = page?.roles.find((entry) => entry.id === event.roleId)?.groupId;
    if (groupId)
      navigate(
        `/app/g/${encodeURIComponent(groupId)}?${new URLSearchParams({ view: "interview", event: event.id })}`,
      );
  };
  const interviewOutcomes = useInterviewOutcomes(
    view === "interview" ? (page?.items ?? []).map((item) => item.roleId) : [],
    refreshSignal,
  );
  const interviewContactsIncomplete = page?.items.some((item) =>
    item.correspondence?.incompleteInterviewSources?.includes("role_contacts"),
  );
  const calendarFailed = page?.items.some((item) => {
    const correspondence = item.correspondence;
    const missing = correspondence?.connections.every(
      (connection) => connection.status === "needs_connection",
    );
    return (
      !missing &&
      (!["ready", "empty"].includes(correspondence?.status ?? "not_checked") ||
        correspondence?.incompleteInterviewSources?.includes("interview_records") ||
        correspondence?.connections.some(
          (connection) =>
            connection.checkIssue?.status === "failed" ||
            !["configured", "needs_connection"].includes(connection.status),
        ))
    );
  });
  // Name the calendars that could not be read, so the recruiter knows which one to fix.
  const failedCalendarList = [
    ...new Set(
      page?.items.flatMap(
        (item) =>
          item.correspondence?.connections
            .filter((connection) => connection.checkIssue?.status === "failed")
            .map((connection) => connection.name) ?? [],
      ) ?? [],
    ),
  ];
  const failedCalendars = failedCalendarList.join(", ");
  const expiredCalendars = [
    ...new Set(
      page?.items.flatMap(
        (item) =>
          item.correspondence?.connections
            .filter((connection) => connection.reconnect)
            .map((connection) => connection.name) ?? [],
      ) ?? [],
    ),
  ].join(", ");
  const calendarConnected = page?.items.some((item) =>
    item.correspondence?.connections.some((connection) => connection.status !== "needs_connection"),
  );
  const titles = {
    brief: t`Job Brief`,
    feedback: t`Client feedback`,
    shortlist: t`Shortlist`,
    contacts: t`Contacts`,
    sequence: t`Emails`,
    inbox: t`Emails`,
    interview: t`Interview`,
    tasks: t`Tasks`,
    routines: t`Routines`,
  };
  const workView = view === "tasks" || view === "routines";
  const globalChat = groups.find((group) => group.id.startsWith("recruiting-global-"));
  // Replies to several people are one request: in their role's chat when they share one, else in
  // Kruit's, which hands each role its part. The recruiter reviews and sends the draft.
  const replyTogether = (threads: readonly InboxReplyThread[]) => {
    const roleIds = [...new Set(threads.map((thread) => thread.roleId))];
    const roleGroup =
      roleIds.length === 1
        ? page?.roles.find((item) => item.id === roleIds[0])?.groupId
        : undefined;
    const groupId = roleGroup ?? globalChat?.id;
    if (!groupId) return;
    const titleOf = (id: string) => page?.roles.find((item) => item.id === id)?.title ?? "";
    const lines = threads.map((thread) =>
      [
        `- ${thread.name}`,
        thread.email ? `<${thread.email}>` : "",
        thread.subject ? `"${thread.subject}"` : "",
        roleGroup ? "" : `(${titleOf(thread.roleId)})`,
      ]
        .filter(Boolean)
        .join(" "),
    );
    writeComposerDraft(
      `group:${groupId}`,
      `${t`Draft replies to the latest emails from these people:`}\n${lines.join("\n")}`,
    );
    navigate(`/app/g/${encodeURIComponent(groupId)}?view=conversation`);
  };
  // A reply typed in an email thread is the recruiter's message to that role, carrying the email
  // it answers, as in the role chat; the role drafts it and its send card shows in the thread.
  const replyInThread = async (
    thread: InboxReplyThread,
    text: string,
    reference?: RecruitingCorrespondenceReference,
  ) => {
    const groupId = page?.roles.find((item) => item.id === thread.roleId)?.groupId;
    if (!groupId) return false;
    const heading = [
      t`Reply to ${thread.name}`,
      thread.email ? `<${thread.email}>` : "",
      thread.subject ? `"${thread.subject}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    await rpc.threads.send({
      groupId,
      clientNonce: crypto.randomUUID(),
      text: `${heading}:\n\n${text}`,
      uiLocale: i18n.locale || undefined,
      timeZone: localTimezone(),
      ...(reference ? { correspondenceReference: reference } : {}),
    });
    return true;
  };
  const candidateView = view === "contacts" || view === "shortlist";
  // A role's own Emails page shows the role's stage counts, as its other pages do.
  const roleGroupId = roleId ? groups.find((group) => group.roleId === roleId)?.id : undefined;
  const viewLink = (nextView: string) => {
    const next = new URLSearchParams(params);
    next.set("view", nextView);
    return { search: `?${next}` };
  };
  const Page = roleId ? "section" : "main";
  return (
    <Page
      className={`recruiting-workspace-main rk-scroll min-w-0 flex-1 overflow-y-auto p-4 md:p-8 ${view === "contacts" ? "hire-contacts-view" : ""}`}
      data-testid="account-recruiting-view"
    >
      <header className="mb-6 flex flex-wrap items-center gap-3">
        {adminView && isAdmin ? (
          <ShieldCheck size={20} className="text-muted-foreground" aria-hidden />
        ) : (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t`Show navigation`}
            onClick={onOpenNavigation}
          >
            <PanelLeftOpen size={18} />
          </Button>
        )}
        <h1 className="flex-1 text-xl font-semibold">
          {adminView ? (
            <Trans>Admin</Trans>
          ) : candidateView ? (
            <Trans>Candidates</Trans>
          ) : (
            titles[view]
          )}
        </h1>
        {view === "inbox" ? (
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link to={`/app?${new URLSearchParams({ view: "analytics", role })}`} />}
          >
            {t`View analytics`}
            <ArrowUpRight size={14} aria-hidden />
          </Button>
        ) : null}
        {view !== "routines" && !allContacts && !adminView && !roleId ? (
          <NativeSelect
            // A fixed width: sized to its longest role title, it grew when roles loaded and
            // moved the header (Emails CLS 0.27 on stage 12-15).
            className="w-64 max-w-full"
            aria-label={t`Role`}
            value={
              scopedGroupId
                ? (page?.roles.find((item) => item.groupId === scopedGroupId)?.id ?? "all")
                : role
            }
            onChange={(event) => {
              const next = new URLSearchParams(params);
              next.set("role", event.target.value);
              next.delete("mailThread");
              next.delete("mailMessage");
              setParams(next);
            }}
          >
            <NativeSelectOption value="all">{t`All roles`}</NativeSelectOption>
            {(page?.roles ?? []).map((item) => (
              <NativeSelectOption key={item.id} value={item.id}>
                {item.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : null}
      </header>
      {roleId && view === "inbox" && roleGroupId ? (
        <div className="-mt-3 mb-4">
          <RoleFunnel
            groupId={roleGroupId}
            groups={groups}
            readCache={readCache}
            readCacheScope={accountKey}
            refreshSignal={refreshSignal}
          />
        </div>
      ) : null}
      {roleId && view === "inbox" ? <RoleEmailTabs current="inbox" /> : null}
      {!adminView &&
      (candidateView || workView || ((role !== "all" || scopedGroupId) && !roleId)) ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          {candidateView ? (
            <nav aria-label={t`Candidate views`} className="flex gap-1">
              <Button
                size="sm"
                variant={view === "contacts" ? "secondary" : "ghost"}
                nativeButton={false}
                role="link"
                render={
                  <Link
                    to={viewLink("contacts")}
                    aria-current={view === "contacts" ? "page" : undefined}
                  />
                }
              >
                <Trans>Contacts</Trans>
              </Button>
              <Button
                size="sm"
                variant={view === "shortlist" ? "secondary" : "ghost"}
                nativeButton={false}
                role="link"
                render={
                  <Link
                    to={viewLink("shortlist")}
                    aria-current={view === "shortlist" ? "page" : undefined}
                  />
                }
              >
                <Trans>Shortlist</Trans>
              </Button>
            </nav>
          ) : workView ? (
            <nav aria-label={t`Work`} className="flex gap-1">
              {globalChat ? (
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  role="link"
                  render={
                    <Link to={`/app/g/${encodeURIComponent(globalChat.id)}?view=conversation`} />
                  }
                >
                  <Trans>Chat</Trans>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={view === "tasks" ? "secondary" : "ghost"}
                nativeButton={false}
                role="link"
                render={
                  <Link
                    to={viewLink("tasks")}
                    aria-current={view === "tasks" ? "page" : undefined}
                  />
                }
              >
                <Trans>Tasks</Trans>
              </Button>
              <Button
                size="sm"
                variant={view === "routines" ? "secondary" : "ghost"}
                nativeButton={false}
                role="link"
                render={
                  <Link
                    to={viewLink("routines")}
                    aria-current={view === "routines" ? "page" : undefined}
                  />
                }
              >
                <Trans>Routines</Trans>
              </Button>
            </nav>
          ) : (
            <span />
          )}
          {(role !== "all" || scopedGroupId) && !roleId ? (
            <nav aria-label={t`Role context`} className="flex gap-1">
              {!candidateView ? (
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  role="link"
                  render={<Link to={viewLink("contacts")} />}
                >
                  <Trans>Candidates</Trans>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                nativeButton={false}
                role="link"
                render={
                  <Link
                    to={viewLink("brief")}
                    aria-current={view === "brief" ? "page" : undefined}
                  />
                }
              >
                <Trans>Job brief</Trans>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                nativeButton={false}
                role="link"
                render={
                  <Link
                    to={viewLink("feedback")}
                    aria-current={view === "feedback" ? "page" : undefined}
                  />
                }
              >
                <Trans>Client feedback</Trans>
              </Button>
            </nav>
          ) : null}
        </div>
      ) : null}
      {adminView ? (
        isAdmin && spaceId ? (
          <AdminPool
            key={accountKey}
            accountKey={accountKey}
            spaceId={spaceId}
            refreshSignal={refreshSignal}
          />
        ) : (
          <p role="alert" className="text-sm text-muted-foreground">
            <Trans>Only WeKruit staff can open this view</Trans>
          </p>
        )
      ) : view === "routines" ? (
        <RecruitingRoutines accountKey={accountKey} groups={groups} bots={bots} />
      ) : allContacts ? (
        <AllContacts
          accountKey={accountKey}
          spaceId={spaceId}
          groups={groups}
          refreshSignal={refreshSignal}
        />
      ) : (
        <>
          {/* The inbox shows its own placeholder inside its list, so the page does not jump. */}
          {loading && view !== "inbox" ? <TabLoading /> : null}
          {taskError ? (
            <p role="alert" className="text-sm text-destructive">
              <Trans>Could not save the reminder.</Trans>
            </p>
          ) : null}
          {failed ? (
            <RetryNotice onRetry={() => setReload((value) => value + 1)}>
              <Trans>Could not load recruiting records.</Trans>
            </RetryNotice>
          ) : null}
          {!globalInbox &&
          page?.items.length === 0 &&
          !pending.length &&
          !page.unassignedReminders?.items.some((reminder) => reminder.status === "open") ? (
            <p className="text-sm text-muted-foreground">
              {view === "tasks" ? <Trans>No open tasks.</Trans> : <Trans>No roles yet.</Trans>}
            </p>
          ) : null}
          {view === "interview" && page ? (
            <>
              {expiredCalendars ? (
                <Button className="mb-4" variant="outline" onClick={onOpenConnections}>
                  <Trans>Reconnect {expiredCalendars}</Trans>
                </Button>
              ) : !calendarConnected && !calendarFailed ? (
                <Button className="mb-4" variant="outline" onClick={onOpenConnections}>
                  <Trans>Connect calendar</Trans>
                </Button>
              ) : null}
              {interviewContactsIncomplete ? (
                <p className="mb-3 text-sm text-muted-foreground">
                  <Trans>Some candidate contact lists are unavailable. Related interviews may be missing.</Trans>
                </p>
              ) : null}
              {calendarFailed ? (
                <RetryNotice onRetry={() => setReload((value) => value + 1)}>
                  {failedCalendarList.length ? (
                    <Trans>Could not read {failedCalendars}.</Trans>
                  ) : (
                    <Trans>Could not load calendar records.</Trans>
                  )}
                </RetryNotice>
              ) : null}
              {/* One calendar failing still shows what the other calendars returned. */}
              {(calendarConnected || events.length > 0) &&
              (!calendarFailed || events.length > 0 || failedCalendarList.length > 0) ? (
                <>
                  <InterviewSchedule
                    events={events.map(({ title, ...event }) => ({
                      ...event,
                      title: calendarRows.get(event.id)?.event.title ?? title,
                    }))}
                    onOpenCandidate={openInterviewCandidate}
                    onManage={openInterviewInRole}
                    outcomes={interviewOutcomes.outcomes}
                    onRecordOutcome={interviewOutcomes.record}
                  />
                  <InterviewCalendar events={events} />
                </>
              ) : null}
              {page.items
                .filter((item) => item.correspondence?.nextCursor)
                .map((item) => (
                  <div key={item.roleId} className="mt-3 flex items-center gap-3 text-sm">
                    <span>{page.roles.find((entry) => entry.id === item.roleId)?.title}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={Boolean(loadingMore)}
                      onClick={() => loadMore(item.roleId, item.correspondence!.nextCursor!)}
                    >
                      <Trans>Load more</Trans>
                    </Button>
                  </div>
                ))}
            </>
          ) : null}
          {view === "tasks" &&
          page?.unassignedReminders?.items.some((reminder) => reminder.status === "open") ? (
            <section
              aria-label={t`Tasks`}
              className="mb-6 space-y-3 rounded-xl border border-border p-4"
            >
              <h2 className="font-semibold">
                <Trans>Tasks</Trans>
              </h2>
              {page.unassignedReminders.items
                .filter((reminder) => reminder.status === "open")
                .map((reminder) => (
                  <div
                    key={reminder.id}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span>
                      {reminder.title}
                      <time
                        className="block text-xs text-muted-foreground"
                        dateTime={reminder.dueAt}
                      >
                        {formatDate(reminder.dueAt)}
                      </time>
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        rpc.recruiting.reminders
                          .update({ id: reminder.id, status: "done" })
                          .then(() => {
                            setTaskError(false);
                            setReload((value) => value + 1);
                          })
                          .catch(() => setTaskError(true))
                      }
                    >
                      <Trans>Done</Trans>
                    </Button>
                  </div>
                ))}
            </section>
          ) : null}
          <div className="@container/inbox space-y-6">
            {view === "inbox" ? (
              <>
                {indexedMail ? (
                  <div
                    data-dock-avoid
                    className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                  >
                    {!indexedMail.coverage.importsComplete ||
                    !indexedMail.coverage.crmComplete ? (
                      <span role="status">
                        <Trans>Older mail is still loading.</Trans>
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <AccountInbox
                  accountKey={accountKey}
                  key={pageKey}
                  roles={page?.roles ?? []}
                  conversations={
                    globalInbox && indexedMail
                      ? indexedMail.conversations
                      : undefined
                  }
                  items={page?.items ?? []}
                  spaceId={spaceId}
                  serverThreads={
                    globalInbox && indexedMail
                      ? indexedMail.items.map((row) => ({
                          key: row.key,
                          person: row.person,
                          roleId: row.roleId,
                          emailId: row.email.id,
                          sourceId: row.email.sourceId,
                          organizationId: row.email.crm?.organizationId ?? null,
                          mailbox: row.email.eaccount ?? null,
                          latestIncomingAt: row.latestIncomingAt,
                        }))
                      : undefined
                  }
                  serverRevision={revision}
                  requestedThread={params.get("mailThread")}
                  openedThread={
                    typeof location.state?.inboxThread === "string"
                      ? location.state.inboxThread
                      : undefined
                  }
                  onThreadOpened={(key) =>
                    navigate(
                      { search: location.search, hash: location.hash },
                      { replace: true, state: { inboxThread: key } },
                    )
                  }
                  requestedEmail={params.get("mailMessage")}
                  query={mailQuery}
                  onQueryChange={(value) => {
                    setMailQuery(value);
                    clearMailAnchor();
                  }}
                  filter={mailState}
                  onReplyTogether={replyTogether}
                  onReply={replyInThread}
                  onFilterChange={(value) => {
                    setMailState(value);
                    const next = new URLSearchParams(params);
                    next.delete("mailThread");
                    next.delete("mailMessage");
                    if (value === "all") next.delete("mail");
                    else next.set("mail", value);
                    setParams(next, { replace: true });
                  }}
                  empty={
                    indexedMail?.coverage.importsComplete &&
                    indexedMail.coverage.crmComplete ? (
                      <Empty className="py-16">
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <Mail aria-hidden />
                          </EmptyMedia>
                          <EmptyTitle>
                            {mailSearch
                              ? t`No matching emails`
                              : mailState === "needs_reply"
                                ? t`Nothing needs your reply`
                                : mailState === "awaiting"
                                  ? t`No one to hear back from`
                                  : mailState === "scheduled"
                                    ? t`Nothing waiting to send`
                                    : mailState === "interested"
                                      ? t`No one marked interested yet`
                                      : t`No emails yet`}
                          </EmptyTitle>
                          {!mailSearch && mailState === "scheduled" ? (
                            <EmptyDescription>
                              <Trans>Emails set to go out later show here until they are sent.</Trans>
                            </EmptyDescription>
                          ) : null}
                        </EmptyHeader>
                        {!mailSearch && mailState === "all" && globalChat && !roleId ? (
                          <Button
                            variant="outline"
                            onClick={() =>
                              navigate(
                                `/app/g/${encodeURIComponent(globalChat.id)}?view=conversation`,
                              )
                            }
                          >
                            <Trans>Find candidates with Kruit</Trans>
                          </Button>
                        ) : null}
                      </Empty>
                    ) : undefined
                  }
                  queued={indexedMail?.queued}
                  pending={pending}
                  loading={loading}
                  loadingMore={loadingMore}
                  onRetry={() => setReload((value) => value + 1)}
                  onLoadMore={(roleId, cursor) => void loadMore(roleId, cursor)}
                  onOpenProfile={(roleId, person) => {
                    const role = page?.roles.find((entry) => entry.id === roleId);
                    if (role?.groupId)
                      navigate(
                        `/app/g/${encodeURIComponent(role.groupId)}?${new URLSearchParams({ view: "contacts", detail: `contact.${person.crm?.candidateId ?? person.sourced?.candidateKey ?? person.key}` })}`,
                        OPEN_PROFILE_FROM_ANOTHER_PAGE,
                      );
                  }}
                  onOpenRole={(roleId) => {
                    const role = page?.roles.find((entry) => entry.id === roleId);
                    if (role?.groupId)
                      navigate(`/app/g/${encodeURIComponent(role.groupId)}?view=inbox`);
                  }}
                />
              </>
            ) : null}
            {(view === "interview" || view === "inbox" ? [] : (page?.items ?? [])).map((item) => {
              const info = page?.roles.find((entry) => entry.id === item.roleId);
              return (
                <section
                  key={item.roleId}
                  className="space-y-3 rounded-xl border border-border p-4"
                  aria-label={info?.title}
                >
                  <h2 className="font-semibold">{info?.title}</h2>
                  {view === "brief" ? (
                    <dl className="space-y-2">
                      {item.workspace?.revision.brief?.fields.map((field) => (
                        <div key={field.key}>
                          <dt className="text-sm text-muted-foreground">
                            {
                              (
                                {
                                  salary_range: t`Salary range`,
                                  location: t`Location`,
                                  company_deck: t`Company deck`,
                                } as Record<string, string>
                              )[field.key]
                            }
                          </dt>
                          <dd className="whitespace-pre-wrap text-sm">{field.value ?? "—"}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {view === "feedback" && !item.feedback?.feedback.length ? (
                    <p className="text-sm text-muted-foreground">
                      <Trans>No feedback yet.</Trans>
                    </p>
                  ) : null}
                  {view === "brief" && !item.workspace?.revision.brief?.fields.length ? (
                    <p className="text-sm text-muted-foreground">
                      <Trans>No job brief yet.</Trans>
                    </p>
                  ) : null}
                  {view === "tasks" &&
                  !item.reminders?.items.some((reminder) => reminder.status === "open") ? (
                    <p className="text-sm text-muted-foreground">
                      <Trans>No open tasks.</Trans>
                    </p>
                  ) : null}
                  {view === "feedback" ? (
                    <ul className="space-y-2">
                      {item.feedback?.feedback.map((feedback) => (
                        <li key={feedback.id} className="whitespace-pre-wrap text-sm">
                          {feedback.feedback.summary}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {view === "shortlist" || view === "contacts" ? (
                    <>
                      {item.candidates?.crmStatus === "unavailable" ? (
                        <RetryNotice onRetry={() => setReload((value) => value + 1)}>
                          <Trans>Could not load recruiting records.</Trans>
                        </RetryNotice>
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {item.candidates?.total != null
                            ? t`${item.candidates.total} people`
                            : item.candidates
                              ? t`${item.candidates.items.length} loaded`
                              : null}
                        </p>
                      )}
                      <ul className="divide-y divide-border">
                        {item.candidates?.items.map((candidate) => (
                          <li
                            key={candidate.key}
                            className="flex flex-wrap justify-between gap-2 py-3 text-sm"
                          >
                            <span>
                              {info?.groupId ? (
                                <button
                                  type="button"
                                  className="block text-start font-semibold underline-offset-2 hover:underline"
                                  onClick={() =>
                                    navigate(
                                      `/app/g/${encodeURIComponent(info.groupId!)}?${new URLSearchParams({ view: "contacts", detail: `contact.${candidate.crm?.candidateId ?? candidate.sourced?.candidateKey ?? candidate.key}` })}`,
                                      OPEN_PROFILE_FROM_ANOTHER_PAGE,
                                    )
                                  }
                                >
                                  {candidate.name}
                                </button>
                              ) : (
                                <strong className="block">{candidate.name}</strong>
                              )}
                              <span className="text-muted-foreground">{candidate.title}</span>
                            </span>
                            <span>{candidate.email}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                  {view === "feedback" && item.feedback?.nextCursor ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={Boolean(loadingMore)}
                      onClick={() => loadMore(item.roleId, item.feedback!.nextCursor!)}
                    >
                      <Trans>Load more</Trans>
                    </Button>
                  ) : null}
                  {(view === "shortlist" || view === "contacts") && item.candidates?.nextCursor ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={Boolean(loadingMore)}
                      onClick={() => loadMore(item.roleId, item.candidates!.nextCursor!)}
                    >
                      <Trans>Load more</Trans>
                    </Button>
                  ) : null}
                  {(view === "inbox" || view === "interview") && item.correspondence?.nextCursor ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={Boolean(loadingMore)}
                      onClick={() => loadMore(item.roleId, item.correspondence!.nextCursor!)}
                    >
                      <Trans>Load more</Trans>
                    </Button>
                  ) : null}
                  {view === "tasks" ? (
                    <ul className="divide-y divide-border">
                      {item.reminders?.items
                        .filter((reminder) => reminder.status === "open")
                        .map((reminder) => (
                          <li
                            key={reminder.id}
                            className="flex items-center justify-between gap-3 py-3 text-sm"
                          >
                            <span>
                              {reminder.title}
                              <time
                                className="block text-xs text-muted-foreground"
                                dateTime={reminder.dueAt}
                              >
                                {formatDate(reminder.dueAt)}
                              </time>
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                rpc.recruiting.reminders
                                  .update({ id: reminder.id, status: "done" })
                                  .then(() => {
                                    setTaskError(false);
                                    setReload((value) => value + 1);
                                  })
                                  .catch(() => setTaskError(true))
                              }
                            >
                              <Trans>Done</Trans>
                            </Button>
                          </li>
                        ))}
                    </ul>
                  ) : null}
                </section>
              );
            })}
            {view !== "interview" && view !== "inbox"
              ? pending.map((roleId) => {
                  const title = page?.roles.find((entry) => entry.id === roleId)?.title;
                  return (
                    <section
                      key={roleId}
                      className="space-y-3 rounded-xl border border-border p-4"
                      aria-label={title}
                      aria-busy="true"
                    >
                      <h2 className="font-semibold">{title}</h2>
                      <TabLoading />
                    </section>
                  );
                })
              : null}
          </div>
          {numbered ? (
            <div className="mt-4">
              <ListPager
                page={pageIndex}
                pageCount={
                  globalInbox
                    ? Math.ceil((mailTotal ?? 0) / MAIL_PER_PAGE)
                    : Math.ceil((page?.total ?? page?.roles.length ?? 0) / ROLES_PER_PAGE)
                }
                onPage={(next) => setPagination({ key: pageKey, page: next })}
                disabled={loading}
              />
            </div>
          ) : page?.nextCursor ? (
            <Button
              className="mt-4"
              variant="outline"
              onClick={() => setPagination({ key: pageKey, cursor: page.nextCursor! })}
            >
              <Trans>Next page</Trans>
            </Button>
          ) : null}
        </>
      )}
    </Page>
  );
}
