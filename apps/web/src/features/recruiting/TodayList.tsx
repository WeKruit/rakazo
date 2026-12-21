import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Group, RecruitingTodayItem, RecruitingTodayOutput } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Skeleton,
} from "@rakazo/ui-web";
import { Check, ChevronRight, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ListPager } from "../../shared/components/ListPager";
import { hasCardDraft, listStartedDrafts, type StartedDraft } from "../../shared/composer-draft";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { todayReadKey } from "../../shared/recruiting-read-cache";
import { rpc } from "../../shared/rpc";
import { PersonAvatar } from "./ProfileImage";
import { RetryNotice } from "./RetryNotice";
import { roleCandidateProfilePath } from "./roleCandidates";
import { useKeyedPages, useKeyedRead } from "./shared";

type Reminder = Extract<RecruitingTodayItem, { kind: "reminder" }>;
type Starred = RecruitingTodayOutput["starredWithoutNextStep"][number];

/** Where an email thread opens: the Emails page on that role's thread. */
export function emailThreadHref(roleId: string, threadKey: string, messageId?: string | null) {
  return `/app?${new URLSearchParams({
    view: "inbox",
    role: roleId,
    mailThread: threadKey,
    ...(messageId ? { mailMessage: messageId } : {}),
  })}`;
}

type Reply = Extract<RecruitingTodayItem, { kind: "reply" }>;
// Handling a message only covers that arrival. A later reply reopens the same thread.
const replyKey = (item: Reply) => `reply:${item.roleId}:${item.threadKey}:${item.at}`;

/** Preserve the server's oldest-first order without pushing pending decisions off screen. */
function ReplyQueue({
  standalone,
  pageKey,
  replies,
  more,
  saving,
  onNavigate,
  onHandle,
}: {
  standalone: boolean;
  pageKey?: string;
  replies: Reply[];
  more?: { load: () => void; loading: boolean; failed: boolean };
  saving?: string;
  onNavigate: (href: string) => void;
  onHandle: (reply: Reply) => Promise<void>;
}) {
  const { t } = useLingui();
  const [page, setPage] = useState(() => {
    if (!pageKey) return 0;
    try {
      const saved = Number(sessionStorage.getItem(pageKey));
      return Number.isSafeInteger(saved) && saved > 0 ? saved : 0;
    } catch {
      return 0;
    }
  });
  const [expanded, setExpanded] = useState<string>();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const matching = needle
    ? replies.filter((reply) =>
        [reply.from, reply.subject, reply.roleTitle].some((value) =>
          value?.toLocaleLowerCase().includes(needle),
        ),
      )
    : replies;
  const perPage = standalone ? 15 : 5;
  const pageCount = Math.max(1, Math.ceil(matching.length / perPage));
  const shown = Math.min(page, pageCount - 1);
  if (page !== shown && !more?.loading) setPage(shown);
  // Store only the page number, never a sender, message or thread identifier.
  useEffect(() => {
    if (!pageKey) return;
    try {
      if (shown > 0) sessionStorage.setItem(pageKey, String(shown));
      else sessionStorage.removeItem(pageKey);
    } catch {
      // The queue still works in memory when browser storage is unavailable.
    }
  }, [pageKey, shown]);
  const start = shown * perPage;
  const Heading = standalone ? "h2" : "h3";
  return (
    <li className={standalone ? "@container/replies min-w-0 space-y-3 py-3" : "min-w-0 py-2"}>
      <div className={standalone ? "flex flex-wrap items-center justify-between gap-3" : undefined}>
        <Heading
          className={
            standalone
              ? "flex flex-wrap items-baseline gap-x-3 text-base font-semibold"
              : "flex flex-wrap items-baseline justify-between gap-x-2 px-2 text-sm font-semibold"
          }
        >
          {needle ? (
            <Trans>Showing {matching.length} of {replies.length} loaded replies</Trans>
          ) : more ? (
            <Plural value={replies.length} one="# reply loaded" other="# replies loaded" />
          ) : (
            <Plural value={matching.length} one="# reply to review" other="# replies to review" />
          )}
          <span className="text-xs font-normal text-muted-foreground">
            <Trans>Received · oldest first</Trans>
          </span>
        </Heading>
        {standalone ? (
          <div className="relative w-full @2xl/replies:w-72">
            <Search
              aria-hidden
              className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              className="ps-9"
              value={query}
              aria-label={t`Search loaded replies…`}
              placeholder={t`Search loaded replies…`}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
            />
          </div>
        ) : null}
      </div>
      <ul
        className={
          standalone
            ? "divide-y overflow-hidden rounded-xl border bg-card"
            : "divide-y divide-border"
        }
      >
        {!matching.length ? (
          <li role="status" className="py-8 text-center text-sm text-muted-foreground">
            <Trans>No results in loaded replies</Trans>
          </li>
        ) : null}
        {matching.slice(start, start + perPage).map((item) => {
          const key = replyKey(item);
          const from = item.from || t`Someone`;
          const open = expanded === key;
          const openThread = () =>
            onNavigate(emailThreadHref(item.roleId, item.threadKey, item.providerMessageId));
          if (standalone)
            return (
              <li
                key={key}
                className="flex min-w-0 items-center gap-2 pe-2 hover:bg-muted/50 focus-within:bg-muted/50"
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-2.5 text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  onClick={openThread}
                >
                  <PersonAvatar name={from} size="sm" />
                  <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 @2xl/replies:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]">
                    <span className="truncate text-sm font-semibold" dir="auto" title={from}>
                      {from}
                    </span>
                    <span
                      className="col-span-full row-start-2 truncate text-sm @2xl/replies:col-span-1 @2xl/replies:col-start-2 @2xl/replies:row-span-2 @2xl/replies:row-start-1"
                      dir="auto"
                      title={item.subject ?? undefined}
                    >
                      {item.subject || t`No subject`}
                    </span>
                    <span
                      className="col-span-full row-start-3 truncate text-xs text-muted-foreground @2xl/replies:col-span-1 @2xl/replies:col-start-1 @2xl/replies:row-start-2"
                      dir="auto"
                      title={item.roleTitle}
                    >
                      {item.roleTitle}
                    </span>
                    <time
                      dateTime={item.at}
                      title={when(item.at)}
                      className="col-start-2 row-start-1 text-xs tabular-nums text-muted-foreground @2xl/replies:col-start-3 @2xl/replies:row-span-2"
                    >
                      <span className="@2xl/replies:hidden">
                        {new Date(item.at).toLocaleDateString(undefined, {
                          month: "short",
                          day: "numeric",
                        })}
                      </span>
                      <span className="hidden @2xl/replies:inline">{when(item.at)}</span>
                    </time>
                  </span>
                </button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground"
                  title={t`No reply needed`}
                  aria-label={`${t`No reply needed`} · ${from}`}
                  disabled={saving === key}
                  onClick={() => onHandle(item)}
                >
                  <Check aria-hidden />
                  <span className="sr-only @4xl/replies:not-sr-only">
                    <Trans>No reply needed</Trans>
                  </span>
                </Button>
              </li>
            );
          return (
            <li key={key} className="min-w-0">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-2 text-start hover:bg-muted sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]"
                  onClick={openThread}
                >
                  <span className={open ? "wrap-anywhere text-sm font-medium" : "truncate text-sm font-medium"} dir="auto" title={from}>
                    {from}
                  </span>
                  <span
                    className={`col-span-full row-start-2 wrap-anywhere text-sm text-muted-foreground sm:col-span-1 sm:row-start-auto ${open ? "" : "line-clamp-2 sm:line-clamp-1"}`}
                    dir="auto"
                    title={item.roleTitle}
                  >
                    {item.roleTitle}
                  </span>
                  <time dateTime={item.at} title={when(item.at)} className="text-xs tabular-nums text-muted-foreground">
                    <span className="sm:hidden">
                      {new Date(item.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                    </span>
                    <span className="hidden sm:inline">{when(item.at)}</span>
                  </time>
                </button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={t`Reply details for ${from}`}
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? undefined : key)}
                >
                  <ChevronRight className={open ? "rotate-90" : undefined} aria-hidden="true" />
                </Button>
              </div>
              {open ? (
                <div className="flex flex-col items-start gap-2 rounded-md bg-muted px-2 py-2 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 wrap-anywhere sm:flex-1">
                    {item.subject ? <p dir="auto">{item.subject}</p> : null}
                    <time dateTime={item.at} className="text-xs text-muted-foreground sm:hidden">
                      {when(item.at)}
                    </time>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={saving === key}
                    onClick={() => onHandle(item)}
                  >
                    <Trans>No reply needed</Trans>
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {more ? (
        <Button
          variant="outline"
          size="sm"
          disabled={more.loading}
          onClick={() => {
            setExpanded(undefined);
            setPage(Math.floor(matching.length / perPage));
            more.load();
          }}
        >
          {more.failed ? <Trans>Retry loading more replies</Trans> : <Trans>Load more replies</Trans>}
        </Button>
      ) : null}
      <ListPager
        page={shown}
        pageCount={pageCount}
        onPage={(next) => {
          setExpanded(undefined);
          setPage(next);
        }}
      />
    </li>
  );
}

const when = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * One list of what needs the recruiter (PM review 12-15): due reminders, replies to answer and
 * cards to decide, counted once each, with reminders that are not due yet below. Kruit reads the
 * same list. A source that could not be read is said so; the count is never shown as complete then.
 */
export function TodayList({
  standalone = false,
  scope,
  readCache,
  refreshSignal,
  roleGroups,
  project,
  onNavigate,
}: {
  standalone?: boolean;
  scope: string | undefined;
  /** The Shell's shared cache: the navigation's To-do count shows this same read. */
  readCache?: RecruitingReadCache;
  refreshSignal: number;
  /** Role id → its conversation, for naming and the project filter. */
  roleGroups: ReadonlyMap<string, Group>;
  project: string | null;
  onNavigate: (href: string) => void;
}) {
  const { t } = useLingui();
  const [reload, setReload] = useState(0);
  const [cleared, setCleared] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState<string>();
  const [saveFailed, setSaveFailed] = useState(false);
  const account = useKeyedRead(
    JSON.stringify(["today", scope]),
    () => rpc.recruiting.today.read(),
    { cache: readCache, key: todayReadKey(scope) },
    [refreshSignal, reload],
  );
  // A complete account read already contains every project. A full queue can hide
  // a project's first reply behind older threads from another role.
  const selected = project && account.data?.nextReplyCursor
    ? [...roleGroups].find(([, group]) => group.id === project)?.[0]
    : undefined;
  const scoped = useKeyedRead(
    selected ? JSON.stringify(["today", scope, selected]) : null,
    () => rpc.recruiting.today.read({ roleId: selected }),
    { cache: readCache },
    [refreshSignal, reload],
  );
  const read = selected ? scoped : account;
  const inProject = (roleId: string | null | undefined, groupId?: string) =>
    !project || groupId === project || Boolean(roleId && roleGroups.get(roleId)?.id === project);
  const keyOf = (item: RecruitingTodayItem) =>
    item.kind === "reminder"
      ? item.reminder.id
      : item.kind === "reply"
        ? replyKey(item)
        : item.kind === "failed_send"
          ? `failed_send:${item.effectId}`
          : `card:${item.messageId}`;
  const shown = (items: readonly RecruitingTodayItem[]) =>
    items.filter(
      (item) =>
        !cleared.has(keyOf(item)) &&
        (item.kind === "card" || item.kind === "failed_send"
          ? inProject(item.roleId, item.groupId)
          : inProject(item.kind === "reminder" ? item.reminder.roleId : item.roleId)),
    );
  const data: RecruitingTodayOutput | undefined = read.data;
  // Keep the first read shared with the sidebar. Only fetch continuations on demand.
  const cursor = data?.nextReplyCursor;
  const queue = JSON.stringify(["today-replies", scope, selected]);
  const [requested, setRequested] = useState<string>();
  const [retry, setRetry] = useState(0);
  const extra = useKeyedPages(
    cursor && requested === queue ? JSON.stringify([queue, cursor]) : null,
    (replyCursor: string | undefined) =>
      rpc.recruiting.today.read({ roleId: selected, replyCursor: replyCursor ?? cursor! }),
    (page) => page.nextReplyCursor,
    { cache: readCache },
    [refreshSignal, reload, retry],
  );
  const failed = extra.failed || extra.pages?.at(-1)?.unavailable.includes("mail");
  const more = cursor && (!extra.pages || extra.hasMore || failed)
    ? {
        load: () => {
          if (failed) setRetry((value) => value + 1);
          else if (requested === queue) extra.loadMore();
          else setRequested(queue);
        },
        loading: extra.loading || extra.fetching,
        failed: !!failed || extra.moreFailed,
      }
    : undefined;
  const now = shown([...(data?.now ?? []), ...(extra.pages ?? []).flatMap(page => page.now)]);
  const replies = now.filter((item) => item.kind === "reply");
  const later = shown(data?.later ?? []) as Reminder[];
  const unavailable = data?.unavailable ?? [];
  const starred = (data?.starredWithoutNextStep ?? []).filter(
    (person) => !project || person.roleId === null || inProject(person.roleId),
  );
  // Drafts live on this device (the pages keep them); read again whenever Today reloads.
  const drafts = useMemo(
    () => listStartedDrafts().filter((draft) => inProject(draft.roleId)),
    [data, project],
  );
  const conversationHref = (groupId: string, messageId?: string) =>
    `/app/g/${encodeURIComponent(groupId)}?${new URLSearchParams({
      view: "conversation",
      ...(messageId ? { m: messageId } : {}),
    })}`;
  const personHref = (groupId: string, candidateKey: string) =>
    candidateKey.startsWith("sourced:")
      ? roleCandidateProfilePath(groupId, candidateKey.slice("sourced:".length))
      : conversationHref(groupId);

  async function save(key: string, write: () => Promise<unknown>) {
    setSaving(key);
    setSaveFailed(false);
    try {
      await write();
      setCleared((current) => new Set(current).add(key));
      setReload((value) => value + 1);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(undefined);
    }
  }

  function reminderRow(item: Reminder) {
    const { reminder } = item;
    const role = reminder.roleId ? roleGroups.get(reminder.roleId) : undefined;
    const overdue = Date.parse(reminder.dueAt) < Date.now();
    const thread = reminder.noReply;
    return (
      <li key={reminder.id} className="flex items-center gap-2 px-2 py-1.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm" dir="auto">
            {reminder.title}
          </p>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {reminder.outcome === "bounced" ? (
              <Badge variant="destructive">
                <Trans>Email bounced · check the address</Trans>
              </Badge>
            ) : thread ? (
              <Badge variant="secondary">
                {overdue ? <Trans>No reply yet</Trans> : <Trans>If no reply</Trans>}
              </Badge>
            ) : overdue ? (
              <Badge variant="destructive">
                <Trans>Overdue</Trans>
              </Badge>
            ) : null}
            <span>{when(reminder.dueAt)}</span>
            {role ? (
              <span className="truncate" dir="auto">
                {role.name}
              </span>
            ) : null}
          </p>
        </div>
        {thread && reminder.roleId ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onNavigate(emailThreadHref(reminder.roleId!, thread.threadKey))}
          >
            <Trans>Open email</Trans>
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={saving === reminder.id}
          aria-label={t`Mark ${reminder.title} done`}
          onClick={() =>
            save(reminder.id, () =>
              rpc.recruiting.reminders.update({ id: reminder.id, status: "done" }),
            )
          }
        >
          <Check size={15} aria-hidden="true" />
          <Trans>Done</Trans>
        </Button>
      </li>
    );
  }

  function row(item: RecruitingTodayItem) {
    if (item.kind === "reminder") return reminderRow(item);
    if (item.kind === "card")
      return (
        <li key={keyOf(item)}>
          {/* The card itself opens stacked from the right (Shell), answered there as in its chat. */}
          <Button
            variant="ghost"
            className="h-auto w-full justify-start gap-3 px-2 py-2 text-start font-normal"
            render={
              <a
                href={`/app/g/${encodeURIComponent(item.groupId)}?${new URLSearchParams({ m: item.messageId })}`}
                data-stacked-conversation=""
              />
            }
            nativeButton={false}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm" dir="auto">
                {item.title ?? item.groupName}
              </span>
              <span className="block truncate text-xs text-muted-foreground" dir="auto">
                {item.groupName}
              </span>
            </span>
            {hasCardDraft(item.messageId) ? (
              <Badge variant="outline" className="shrink-0 font-normal">
                <Trans>Draft</Trans>
              </Badge>
            ) : null}
            <Badge variant="secondary" className="shrink-0 font-normal">
              {item.card === "approval" ? (
                <Trans>Needs approval</Trans>
              ) : (
                <Trans>Needs your response</Trans>
              )}
            </Badge>
            <ChevronRight size={15} aria-hidden="true" />
          </Button>
        </li>
      );
    if (item.kind === "failed_send") {
      const key = keyOf(item);
      return (
        <li key={key} className="flex items-center gap-2 px-2 py-1.5">
          <button
            type="button"
            className="min-w-0 flex-1 text-start"
            onClick={() => onNavigate(conversationHref(item.groupId, item.messageId))}
          >
            <p className="truncate text-sm" dir="auto">
              {item.title ?? item.groupName}
            </p>
            <p
              className="flex items-center gap-2 truncate text-xs text-muted-foreground"
              dir="auto"
            >
              <Badge variant="destructive">
                <Trans>Didn't send · see why</Trans>
              </Badge>
              <span className="truncate">
                {when(item.at)} · {item.groupName}
              </span>
            </p>
          </button>
          <Button
            variant="outline"
            size="sm"
            disabled={saving === key}
            aria-label={t`Clear ${item.title ?? item.groupName}`}
            onClick={() =>
              save(key, () => rpc.recruiting.today.clearFailedSend({ effectId: item.effectId }))
            }
          >
            <Check size={15} aria-hidden="true" />
            <Trans>Done</Trans>
          </Button>
        </li>
      );
    }
    // The read model supplies one contiguous block of replies between reminders and failures.
    if (item !== replies[0]) return null;
    return (
      <ReplyQueue
        key={JSON.stringify([scope, project])}
        standalone={standalone}
        pageKey={
          scope
            ? `rakazo:${standalone ? "todo" : "today"}:page:${JSON.stringify([scope, project])}`
            : undefined
        }
        replies={replies}
        more={more}
        saving={saving}
        onNavigate={onNavigate}
        onHandle={(reply) =>
          save(replyKey(reply), () =>
            rpc.recruiting.today.markHandled({
              threadKey: reply.threadKey,
              throughIncomingAt: reply.at,
            }),
          )
        }
      />
    );
  }

  const sourceNames = {
    reminders: t`reminders`,
    mail: t`email`,
    cards: t`cards to decide`,
    sends: t`failed sends`,
    starred: t`starred people`,
  } as const;

  function starredRow(person: Starred) {
    const name = person.name ?? t`A starred person`;
    const body = (
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm" dir="auto">
          {name}
        </span>
        <span className="block truncate text-xs text-muted-foreground" dir="auto">
          {person.roleId === null ? <Trans>Keep warm</Trans> : person.roleTitle}
          {person.reason ? ` · ${person.reason}` : null}
        </span>
      </span>
    );
    return (
      <li key={`${person.roleId ?? "account"}:${person.candidateKey}`}>
        {person.groupId ? (
          <Button
            variant="ghost"
            className="h-auto w-full justify-start gap-3 px-2 py-2 text-start font-normal"
            onClick={() => onNavigate(personHref(person.groupId!, person.candidateKey))}
          >
            {body}
            <ChevronRight size={15} aria-hidden="true" />
          </Button>
        ) : (
          <div className="px-2 py-2">{body}</div>
        )}
      </li>
    );
  }

  function draftRow(draft: StartedDraft, index: number) {
    const role = roleGroups.get(draft.roleId);
    if (!role) return null;
    const href =
      draft.kind === "review" ? conversationHref(role.id) : personHref(role.id, draft.candidateKey);
    return (
      <li key={`${draft.kind}:${draft.roleId}:${index}`}>
        <Button
          variant="ghost"
          className="h-auto w-full justify-start gap-3 px-2 py-2 text-start font-normal"
          onClick={() => onNavigate(href)}
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm">
              {draft.kind === "review" ? (
                <Plural
                  value={draft.marked}
                  one="Review of the first people · # marked"
                  other="Review of the first people · # marked"
                />
              ) : draft.kind === "note" ? (
                <Trans>A note you started</Trans>
              ) : (
                <Trans>A reminder you started</Trans>
              )}
            </span>
            <span className="block truncate text-xs text-muted-foreground" dir="auto">
              {role.name}
            </span>
          </span>
          <ChevronRight size={15} aria-hidden="true" />
        </Button>
      </li>
    );
  }
  return (
    <Card size="sm" className={standalone ? "gap-1 bg-transparent py-0 ring-0" : undefined}>
      {!standalone || now.length > replies.length ? (
        <CardHeader className={standalone ? "px-2" : undefined}>
          <CardTitle>
            <h2 className="flex flex-wrap items-baseline gap-x-2 text-lg font-semibold">
              <Trans>Today</Trans>
              {data && (replies.length === 0 || replies.length !== now.length) ? (
                <span className="text-sm font-medium tabular-nums">
                  {now.length}{more || unavailable.length ? "+" : ""} <Trans>awaiting action</Trans>
                </span>
              ) : null}
            </h2>
          </CardTitle>
        </CardHeader>
      ) : null}
      <CardContent className={standalone ? "px-0" : "px-2"}>
        {read.failed && !data ? (
          <div className="px-2">
            <RetryNotice onRetry={() => setReload((value) => value + 1)}>
              <Trans>Could not load Today.</Trans>
            </RetryNotice>
          </div>
        ) : !data ? (
          <div role="status" aria-label={t`Loading…`} className="space-y-2 px-2">
            {[0, 1].map((item) => (
              <Skeleton key={item} className="h-9 w-full" />
            ))}
          </div>
        ) : (
          <>
            {unavailable.length ? (
              <p role="alert" className="px-2 pb-2 text-xs text-destructive">
                <Trans>
                  Could not read {unavailable.map((source) => sourceNames[source]).join(", ")}. The
                  list may be missing items.
                </Trans>
              </p>
            ) : null}
            {now.length ? (
              <ul aria-label={t`Today`} className="divide-y divide-border">
                {standalone ? (
                  <>
                    {now.filter((item) => item.kind !== "reply").map(row)}
                    {replies[0] ? row(replies[0]) : null}
                  </>
                ) : (
                  now.map(row)
                )}
              </ul>
            ) : unavailable.length ? null : (
              <p className="px-2 text-sm text-muted-foreground">
                <Trans>Nothing needs you right now.</Trans>
              </p>
            )}
            {later.length ? (
              <section className="mt-3">
                <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">
                  <Plural
                    value={later.length}
                    one="Later · # reminder"
                    other="Later · # reminders"
                  />
                </h3>
                <ul aria-label={t`Later`}>{later.map(reminderRow)}</ul>
              </section>
            ) : null}
            {starred.length ? (
              <section className="mt-3">
                <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">
                  <Plural
                    value={starred.length}
                    one="Starred, no next step · #"
                    other="Starred, no next step · #"
                  />
                </h3>
                <ul aria-label={t`Starred, no next step`}>{starred.map(starredRow)}</ul>
              </section>
            ) : null}
            {drafts.some((draft) => roleGroups.has(draft.roleId)) ? (
              <section className="mt-3">
                <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">
                  <Trans>Continue where you left off</Trans>
                </h3>
                <ul aria-label={t`Continue where you left off`}>{drafts.map(draftRow)}</ul>
              </section>
            ) : null}
          </>
        )}
        {saveFailed ? (
          <p role="alert" className="px-2 pt-2 text-xs text-destructive">
            <Trans>Could not save. Try again.</Trans>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
