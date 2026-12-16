import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Group, RecruitingTodayItem, RecruitingTodayOutput } from "@rakazo/contracts";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Skeleton } from "@rakazo/ui-web";
import { Check, ChevronRight } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../lib/rpc";
import { RetryNotice } from "./RetryNotice";
import { useKeyedRead } from "./shared";

type Reminder = Extract<RecruitingTodayItem, { kind: "reminder" }>;

/** Where an email thread opens: the Emails page on that role's thread. */
export function emailThreadHref(roleId: string, threadKey: string, messageId?: string | null) {
  return `/app?${new URLSearchParams({
    view: "inbox",
    role: roleId,
    mailThread: threadKey,
    ...(messageId ? { mailMessage: messageId } : {}),
  })}`;
}

const when = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * One list of what needs the recruiter (PM review 12-15): due reminders, replies to answer and
 * cards to decide, counted once each, with reminders that are not due yet below. Kruit reads the
 * same list. A source that could not be read is said so; the count is never shown as complete then.
 */
export function TodayList({
  scope,
  refreshSignal,
  roleGroups,
  project,
  onNavigate,
}: {
  scope: string | undefined;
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
  const read = useKeyedRead(
    JSON.stringify(["today", scope]),
    () => rpc.recruiting.today.read(),
    {},
    [refreshSignal, reload],
  );
  const inProject = (roleId: string | null | undefined, groupId?: string) =>
    !project || groupId === project || Boolean(roleId && roleGroups.get(roleId)?.id === project);
  const keyOf = (item: RecruitingTodayItem) =>
    item.kind === "reminder"
      ? item.reminder.id
      : item.kind === "reply"
        ? `reply:${item.roleId}:${item.threadKey}`
        : `card:${item.messageId}`;
  const shown = (items: readonly RecruitingTodayItem[]) =>
    items.filter(
      (item) =>
        !cleared.has(keyOf(item)) &&
        (item.kind === "card"
          ? inProject(item.roleId, item.groupId)
          : inProject(item.kind === "reminder" ? item.reminder.roleId : item.roleId)),
    );
  const data: RecruitingTodayOutput | undefined = read.data;
  const now = shown(data?.now ?? []);
  const later = shown(data?.later ?? []) as Reminder[];
  const unavailable = data?.unavailable ?? [];

  async function save(key: string, write: () => Promise<unknown>) {
    setSaving(key);
    setSaveFailed(false);
    try {
      await write();
      setCleared((current) => new Set(current).add(key));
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
          <Button
            variant="ghost"
            className="h-auto w-full justify-start gap-3 px-2 py-2 text-start font-normal"
            onClick={() =>
              onNavigate(
                `/app/g/${encodeURIComponent(item.groupId)}?view=conversation&m=${encodeURIComponent(item.messageId)}`,
              )
            }
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm" dir="auto">
                {item.title ?? item.groupName}
              </span>
              <span className="block truncate text-xs text-muted-foreground" dir="auto">
                {item.groupName}
              </span>
            </span>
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
    const key = keyOf(item);
    const from = item.from || t`Someone`;
    return (
      <li key={key} className="flex items-center gap-2 px-2 py-1.5">
        <button
          type="button"
          className="min-w-0 flex-1 text-start"
          onClick={() =>
            onNavigate(emailThreadHref(item.roleId, item.threadKey, item.providerMessageId))
          }
        >
          <p className="truncate text-sm" dir="auto">
            <Trans>{from} wrote back</Trans>
            {item.subject ? <span className="text-muted-foreground"> · {item.subject}</span> : null}
          </p>
          <p className="truncate text-xs text-muted-foreground" dir="auto">
            {when(item.at)} · {item.roleTitle}
          </p>
        </button>
        <Button
          variant="outline"
          size="sm"
          disabled={saving === key}
          onClick={() =>
            save(key, () =>
              rpc.recruiting.today.markHandled({
                threadKey: item.threadKey,
                throughIncomingAt: item.at,
              }),
            )
          }
        >
          <Trans>No reply needed</Trans>
        </Button>
      </li>
    );
  }

  const sourceNames = {
    reminders: t`reminders`,
    mail: t`email`,
    cards: t`cards to decide`,
  } as const;
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>
          <h2>
            <Trans>Today</Trans>
            {data ? <span className="ms-2 text-muted-foreground">{now.length}</span> : null}
          </h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-2">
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
              <ul aria-label={t`Today`}>{now.map(row)}</ul>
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
