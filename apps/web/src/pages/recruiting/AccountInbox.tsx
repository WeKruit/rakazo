import { Trans, useLingui } from "@lingui/react/macro";
import type {
  RecruitingAccountViewOutput,
  RecruitingCorrespondenceReference,
  RecruitingRoleCandidate,
} from "@rakazo/contracts";
import { RecruitingCorrespondenceReferenceSchema } from "@rakazo/contracts";
import { Badge, Button, Checkbox, Input, Textarea } from "@rakazo/ui-web";
import { ArrowLeft, ArrowUpRight, Clock } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { authClient } from "../../lib/auth";
import { useStoredDraft } from "../../lib/composer-draft";
import { isTransientReadError } from "../../lib/read-retry";
import { rpc } from "../../lib/rpc";
import { useUnsavedChangesWarning } from "../../lib/unsaved-changes";
import type { EmailConversationItem } from "./EmailConversation";
import { EmailConversation } from "./EmailConversation";
import { MailReplyCards } from "./MailReplyCards";
import { NoReplyReminder } from "./NoReplyReminder";
import { ProfileImage } from "./ProfileImage";
import { initials, storedProfileFields } from "./profile";
import type { MailState } from "./AccountRecruitingView";
import { RetryNotice } from "./RetryNotice";
import { formatDate, TabLoading, useKeyedPages } from "./shared";
import { reminderCandidateKey } from "./TasksTab";
import { emailThreadIdentity, useInboxReadState } from "./useInboxReadState";

type AccountItem = RecruitingAccountViewOutput["items"][number];
type Props = {
  accountKey?: string;
  roles: RecruitingAccountViewOutput["roles"];
  /** Conversations whose mail sent outside a role is listed too, named like a role. */
  conversations?: RecruitingAccountViewOutput["roles"];
  items: AccountItem[];
  spaceId?: string;
  pending: readonly string[];
  /** The account's mail is still being read; the list holds its place instead of moving. */
  loading?: boolean;
  loadingMore?: string;
  onLoadMore: (roleId: string, cursor: string) => void;
  onRetry: () => void;
  onOpenRole: (roleId: string) => void;
  serverThreads?: readonly {
    person?: RecruitingRoleCandidate | null;
    key: string;
    roleId: string;
    emailId: string;
    sourceId: string;
    organizationId: string | null;
    mailbox: string | null;
    latestIncomingAt: string | null;
  }[];
  serverRevision?: string;
  requestedThread?: string | null;
  /** The thread this page had open before the recruiter left it (a profile opened from it). */
  openedThread?: string;
  /** Keeps the opened thread with the page, so coming back shows it (PM 12-15: Back lost the email). */
  onThreadOpened?: (key: string) => void;
  requestedEmail?: string | null;
  query?: string;
  onQueryChange?: (value: string) => void;
  /** The chosen tab; the page owns it so a re-read keeps it. */
  filter?: MailState;
  onFilterChange?: (value: MailState) => void;
  /** Shown in place of the conversations when the chosen list has none. */
  empty?: ReactNode;
  /** Scheduled people whose first email has not gone out yet: no thread to open. */
  queued?: readonly { roleId: string; email: string; nextAt: string | null }[];
  /** Sends the recruiter's reply to this thread to its role, which drafts it for confirmation. */
  onReply?: (thread: InboxReplyThread, text: string, reference?: RecruitingCorrespondenceReference) => Promise<boolean>;
  onOpenProfile?: (roleId: string, person: RecruitingRoleCandidate) => void;
  /** Asks for replies to the ticked threads together: one request for the role's agent. */
  onReplyTogether?: (threads: readonly InboxReplyThread[]) => void;
};

/** Our message's time when it is the newest in the thread; null when the person wrote last. */
function latestSentAt(emails: readonly EmailConversationItem[]) {
  const newest = [...emails]
    .filter((item) => item.date)
    .sort((a, b) => Date.parse(b.date!) - Date.parse(a.date!))[0];
  return newest?.direction === "sent" ? newest.date! : null;
}

/** A ticked thread, as the reply request names it. */
export type InboxReplyThread = { roleId: string; name: string; email: string | null; subject: string | null };

/** CRM evidence must match its exact binding; native mail may match one explicit email. */
export function accountInboxPerson(
  item: AccountItem,
  email: NonNullable<AccountItem["correspondence"]>["emails"][number],
) {
  const people = item.candidates?.items ?? [];
  if (email.crm) {
    const target = item.workspace?.crmTarget?.target;
    if (
      !target ||
      target.mcpServerId !== email.sourceId ||
      target.organizationId !== email.crm.organizationId ||
      target.crmRoleId !== email.crm.crmRoleId ||
      target.serverRevision !== email.crm.serverRevision
    )
      return undefined;
    return people.find(
      (person) =>
        person.crm?.candidateId === email.crm?.candidateId &&
        person.crm?.serverId === email.sourceId &&
        person.crm?.organizationId === email.crm?.organizationId,
    );
  }
  if (email.candidateKey)
    return people.find((person) => person.sourced?.candidateKey === email.candidateKey);
  if (email.direction !== "received") return undefined;
  const address = (email.sender?.trim().match(/^[^<>]*<([^<>]+)>$/)?.[1] ?? email.sender)
    ?.trim()
    .toLowerCase();
  const matches = address
    ? people.filter((person) => person.email?.trim().toLowerCase() === address)
    : [];
  return matches.length === 1 ? matches[0] : undefined;
}

function conversationAddress(email: EmailConversationItem) {
  return email.direction === "sent" ? email.recipients[0] : email.sender;
}

/** A list entry keeps its exact role/source/mailbox; missing provider threads stay single messages. */
export function accountInboxThreads(items: readonly AccountItem[]) {
  const rows = new Map<
    string,
    {
      key: string;
      roleId: string;
      emails: EmailConversationItem[];
      person?: RecruitingRoleCandidate;
      ambiguous?: boolean;
    }
  >();
  for (const item of items) {
    for (const email of item.correspondence?.emails ?? []) {
      const key = JSON.stringify([
        item.roleId,
        email.sourceId,
        email.crm?.organizationId,
        email.crm?.crmRoleId,
        email.crm?.candidateId,
        email.eaccount,
        email.campaignId,
        email.sourceId && email.eaccount && email.providerThreadId
          ? ["thread", email.providerThreadId]
          : ["message", email.id],
      ]);
      const row: NonNullable<ReturnType<typeof rows.get>> = rows.get(key) ?? {
        key,
        roleId: item.roleId,
        emails: [],
      };
      const person = accountInboxPerson(item, email);
      if (person && !row.ambiguous) {
        if (row.person && row.person.key !== person.key) {
          row.person = undefined;
          row.ambiguous = true;
        } else row.person = person;
      }
      const projected = {
        ...email,
        threadId: email.providerThreadId,
        organizationId: email.crm?.organizationId ?? null,
        crmRoleId: email.crm?.crmRoleId,
        candidateId: email.crm?.candidateId,
        direction: email.direction ?? email.crm?.direction ?? null,
        partial: email.snippet,
      };
      if (!row.emails.some((saved) => saved.id === projected.id)) row.emails.push(projected);
      rows.set(key, row);
    }
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      emails: row.emails.sort(
        (a, b) => (Date.parse(b.date ?? "") || 0) - (Date.parse(a.date ?? "") || 0),
      ),
    }))
    .sort(
      (a, b) =>
        (Date.parse(b.emails[0]?.date ?? "") || 0) - (Date.parse(a.emails[0]?.date ?? "") || 0),
    );
}

export function AccountInbox({
  accountKey,
  roles: ownRoles,
  conversations,
  items,
  spaceId,
  pending,
  loading = false,
  loadingMore,
  onLoadMore,
  onRetry,
  onOpenRole,
  onOpenProfile,
  serverThreads,
  serverRevision,
  requestedThread,
  requestedEmail,
  openedThread,
  onThreadOpened,
  query,
  onQueryChange,
  filter: chosenFilter = "all",
  onFilterChange,
  empty,
  queued = [],
  onReply,
  onReplyTogether,
}: Props) {
  const { t } = useLingui();
  const userId = authClient.useSession().data?.user.id;
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  // A conversation's mail shows its name and opens its reply cards; only a role opens a role.
  const roles = conversations?.length ? [...ownRoles, ...conversations] : ownRoles;
  const requestedServerThread = serverThreads?.find((item) => item.key === requestedThread);
  const rows = accountInboxThreads(items);
  for (const row of rows) {
    const saved = serverThreads?.find(
      (thread) =>
        thread.roleId === row.roleId &&
        row.emails.some(
          (email) =>
            email.id === thread.emailId &&
            email.sourceId === thread.sourceId &&
            (email.organizationId ?? null) === thread.organizationId &&
            (email.eaccount ?? null) === thread.mailbox,
        ),
    );
    if (saved?.person) row.person = saved.person;
  }
  const [filter, setFilter] = useState<MailState>(chosenFilter);
  useEffect(() => setFilter(chosenFilter), [chosenFilter]);
  const [chosen, setChosen] = useState<string | undefined>(openedThread);
  // A scheduled person with no thread yet: the detail says when the first email goes out.
  const [chosenQueued, setChosenQueued] = useState<string>();
  const queuedKey = (person: { roleId: string; email: string }) => `${person.roleId}\u0000${person.email}`;
  const selectedQueued = queued.find((person) => queuedKey(person) === chosenQueued);
  const [selectedEmail, setSelectedEmail] = useState<string>();
  const [mobileDetail, setMobileDetail] = useState(Boolean(requestedThread || chosen));
  useEffect(() => setSelectedEmail(undefined), [requestedThread, requestedEmail]);
  const railTrigger = useRef<HTMLButtonElement | null>(null);
  const back = useRef<HTMLButtonElement | null>(null);
  const requestedRow =
    requestedServerThread &&
    rows.find(
      (item) =>
        item.roleId === requestedServerThread.roleId &&
        item.emails.some(
          (email) =>
            email.id === requestedServerThread.emailId &&
            email.sourceId === requestedServerThread.sourceId &&
            (email.organizationId ?? null) === requestedServerThread.organizationId &&
            (email.eaccount ?? null) === requestedServerThread.mailbox,
        ),
    );
  const selected = rows.find((row) => row.key === chosen) ?? requestedRow ?? rows[0];
  useEffect(() => {
    const row = requestedRow;
    if (row) {
      setChosen(row.key);
      setMobileDetail(true);
    }
  }, [requestedThread, requestedRow?.key]);
  useEffect(() => {
    if (selected && selected.key !== chosen) setChosen(selected.key);
  }, [selected?.key, chosen]);
  const serverThread = serverThreads?.find(
    (thread) =>
      thread.roleId === selected?.roleId &&
      selected?.emails.some(
        (email) =>
          email.id === thread.emailId &&
          email.sourceId === thread.sourceId &&
          (email.organizationId ?? null) === thread.organizationId &&
          (email.eaccount ?? null) === thread.mailbox,
      ),
  );
  const detailKey = JSON.stringify([
    spaceId,
    serverThread?.roleId,
    serverThread?.key,
    accountKey,
    serverThread?.sourceId,
    serverThread?.organizationId,
    serverThread?.mailbox,
  ]);
  // The selected thread's messages page through the shared paged read; a new server revision
  // revalidates the loaded pages in place.
  const detailRead = useKeyedPages(
    serverThread && spaceId ? detailKey : null,
    (cursor: string | undefined, signal?: AbortSignal) =>
      rpc.recruiting.globalInbox(
        {
          spaceId: spaceId!,
          thread: { roleId: serverThread!.roleId, key: serverThread!.key },
          ...(cursor ? { cursor } : {}),
          limit: 50,
        },
        { signal },
      ),
    (page) => page.nextCursor,
    {},
    serverRevision,
  );
  const detailPages = detailRead.pages;
  // A refusal clears the thread; a network failure keeps what was read.
  const detailRefused = detailRead.failed && !isTransientReadError(detailRead.error);
  const detail =
    detailPages?.length && !detailRefused
      ? {
          key: detailKey,
          emails: detailPages.flatMap((page) =>
            page.items.map(
              (row): EmailConversationItem => ({
                ...row.email,
                threadId: row.email.providerThreadId,
                organizationId: row.email.crm?.organizationId ?? null,
                crmRoleId: row.email.crm?.crmRoleId,
                direction: row.email.direction ?? row.email.crm?.direction ?? null,
                partial: row.email.snippet,
              }),
            ),
          ),
          nextCursor: detailPages.at(-1)!.nextCursor,
        }
      : undefined;
  const detailLoading = detailRead.loading || detailRead.loadingMore;
  const detailFailed = detailRead.failed;
  const historyFailed = detailRead.moreFailed;
  const detailEmails = detail?.key === detailKey ? detail.emails : [];
  const conversationEmails = serverThreads
    ? requestedEmail
      ? [
          ...new Map(
            [...(selected?.emails ?? []), ...detailEmails].map((email) => [email.id, email]),
          ).values(),
        ]
      : detailEmails
    : (selected?.emails ?? []);
  const authoritativeThreads = serverThreads?.flatMap((thread) => {
    const email = rows
      .find(
        (row) =>
          row.roleId === thread.roleId &&
          row.emails.some(
            (email) =>
              email.id === thread.emailId &&
              email.sourceId === thread.sourceId &&
              (email.organizationId ?? null) === thread.organizationId &&
              (email.eaccount ?? null) === thread.mailbox,
          ),
      )
      ?.emails.find((email) => email.id === thread.emailId);
    const identity = email && emailThreadIdentity(email);
    return identity
      ? [
          {
            ...identity,
            latestIncomingAt:
              thread.latestIncomingAt && Date.parse(thread.latestIncomingAt) <= Date.now()
                ? thread.latestIncomingAt
                : null,
          },
        ]
      : [];
  });
  const readState = useInboxReadState(
    spaceId,
    [...rows.flatMap((row) => row.emails), ...detailEmails],
    authoritativeThreads,
  );
  const visible = rows;
  // An empty list takes the whole card: there is no conversation to open.
  const waiting = loading || pending.length > 0;
  const fullWidth = !rows.length && !queued.length && !waiting && !requestedEmail;
  const email =
    conversationEmails.find((item) => item.id === selectedEmail) ??
    selected?.emails.find((item) => item.id === selectedEmail) ??
    (requestedEmail
      ? conversationEmails.find(item => item.providerMessageId === requestedEmail || item.id === requestedEmail)
      : conversationEmails.find((item) => item.id === selected?.emails[0]?.id) ??
        conversationEmails[0] ?? selected?.emails[0]);
  // The row key already distinguishes role, source, mailbox and provider thread.
  const replyScope =
    accountKey ?? (userId && spaceId ? JSON.stringify([userId, spaceId]) : undefined);
  const replyKey =
    selected && replyScope ? JSON.stringify(["inbox-reply", replyScope, selected.key]) : undefined;
  const roleTitle = (id: string) =>
    roles.find((role) => role.id === id)?.title ?? t`Role unavailable`;
  // Splits by the width its page gives it (the `inbox` container around it), not the window's:
  // beside the role chat at 1363 px the email body was squeezed to one letter a line (PM 12-15).
  return (
    <div
      data-testid="account-inbox"
      className={`grid min-w-0 grid-cols-1 overflow-hidden rounded-xl border bg-card lg:h-[calc(100dvh-11rem)] ${fullWidth ? "" : "@3xl/inbox:grid-cols-[minmax(20rem,31.25rem)_minmax(0,1fr)]"}`}
    >
      <section
        aria-label={t`Email conversations`}
        className={`${mobileDetail && !fullWidth ? "hidden @3xl/inbox:flex" : "flex"} min-h-0 min-w-0 flex-col bg-muted/20 ${fullWidth ? "" : "@3xl/inbox:border-r"}`}
      >
        <div className="shrink-0 space-y-2 border-b bg-card px-3 py-2">
          <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
            {(
              [
                ["all", t`All`],
                ["needs_reply", t`Needs your reply`],
                ["awaiting", t`Waiting for reply`],
                ["scheduled", t`Scheduled`],
                ["interested", t`Interested`],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                className="shrink-0 px-2"
                size="sm"
                variant={filter === value ? "secondary" : "ghost"}
                aria-pressed={filter === value}
                onClick={() => {
                  setFilter(value);
                  onFilterChange?.(value);
                }}
              >
                {label}
              </Button>
            ))}
          </div>
          {onQueryChange ? (
            <Input
              className="w-full"
              aria-label={t`Search saved mail`}
              placeholder={t`Search mail…`}
              value={query ?? ""}
              onChange={(event) => onQueryChange(event.target.value)}
            />
          ) : null}
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          {!rows.length && !queued.length && !waiting ? empty : null}
          {onReplyTogether && ticked.size ? (
            <div className="flex flex-wrap items-center gap-2 border-b bg-card px-5 py-2 text-sm">
              <span>
                <Trans>{ticked.size} selected</Trans>
              </span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onReplyTogether(
                    rows
                      .filter((row) => ticked.has(row.key))
                      .map((row) => {
                        const incoming =
                          row.emails.find((message) => message.direction === "received") ??
                          row.emails[0]!;
                        const address = conversationAddress(incoming);
                        return {
                          roleId: row.roleId,
                          name: row.person?.name || address || t`Sender unavailable`,
                          email: address ?? null,
                          subject: incoming.subject ?? null,
                        };
                      }),
                  );
                  setTicked(new Set());
                }}
              >
                <Trans>Reply together</Trans>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setTicked(new Set())}>
                <Trans>Clear selection</Trans>
              </Button>
            </div>
          ) : null}
          <ul aria-label={t`Email threads`} className="space-y-1 p-2" hidden={!visible.length}>
            {visible.map((row) => {
              const latest = row.emails[0]!;
              const incoming =
                row.emails.find((message) => message.direction === "received") ?? latest;
              // Nobody has replied yet: the thread is the email Kruit sent, so name its recipient.
              const sentOnly = incoming.direction === "sent";
              const counterpart = conversationAddress(incoming);
              const unread = row.emails.some((message) => readState.unread(message) === true);
              const person = row.person;
              const active = !selectedQueued && selected?.key === row.key;
              const profile = person?.sourced?.savedProfile;
              const work =
                profile?.experience
                  .slice(0, 2)
                  .map((job) =>
                    [
                      job.title,
                      job.company_name,
                      [job.start_date, job.end_date].filter(Boolean).join(" – "),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  ) ??
                storedProfileFields(person?.crm?.profile)
                  .find((field) => field.label === "Experience")
                  ?.timelineEntries?.slice(0, 2)
                  .map((job) =>
                    [job.primary, job.secondary, job.dateLabel].filter(Boolean).join(" · "),
                  ) ??
                [];
              const school = profile?.education[0];
              const ranking = person?.sourced?.ranking;
              const grade =
                ranking?.source === "exa" && ranking.state === "current" ? ranking.grade : null;
              const attachmentCount = row.emails.reduce(
                (count, message) => count + (message.attachments?.length ?? 0),
                0,
              );
              return (
                <li key={row.key} className={onReplyTogether ? "flex items-start gap-2" : undefined}>
                  {onReplyTogether ? (
                    <Checkbox
                      className="mt-5"
                      aria-label={t`Select ${counterpart || t`Sender unavailable`}`}
                      checked={ticked.has(row.key)}
                      onCheckedChange={(checked) =>
                        setTicked((current) => {
                          const next = new Set(current);
                          if (checked) next.add(row.key);
                          else next.delete(row.key);
                          return next;
                        })
                      }
                    />
                  ) : null}
                  <button
                    type="button"
                    aria-pressed={active}
                    aria-label={`${counterpart || t`Sender unavailable`} · ${roleTitle(row.roleId)} · ${latest.subject || t`No subject`}`}
                    className="flex w-full min-w-0 items-start gap-2 rounded-lg border border-transparent p-2.5 text-start hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-foreground/30 aria-pressed:bg-card aria-pressed:shadow-sm"
                    onClick={(event) => {
                      railTrigger.current = event.currentTarget;
                      setChosenQueued(undefined);
                      setChosen(row.key);
                      setSelectedEmail(latest.id);
                      setMobileDetail(true);
                      onThreadOpened?.(row.key);
                      requestAnimationFrame(() => {
                        if (back.current?.getClientRects().length) back.current.focus();
                      });
                    }}
                  >
                    <ProfileImage
                      src={profile?.profileImageUrl}
                      fallback={initials(person?.name || counterpart || "")}
                      photo
                      className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-sm font-medium text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <strong className="truncate text-sm" title={counterpart ?? undefined}>
                          {person?.name || counterpart || t`Sender unavailable`}
                        </strong>
                        {grade ? <Badge variant="outline">{grade}</Badge> : null}
                        {person?.sourced?.origin === "recruiter_outreach" ? (
                          <span className="text-xs text-muted-foreground">
                            <Trans>Recruiter-provided · contacted</Trans>
                          </span>
                        ) : null}
                      </span>
                      {person?.title ? (
                        <span className="block truncate text-sm" title={person.title}>
                          {person.title}
                        </span>
                      ) : null}
                      {active && person?.location ? (
                        <span
                          className="block truncate text-xs text-muted-foreground"
                          title={person.location}
                        >
                          {person.location}
                        </span>
                      ) : null}
                      {active && work.length ? (
                        <span className="block space-y-1 border-l pl-2 text-xs text-muted-foreground">
                          {work.map((entry, index) => (
                            <span
                              key={`${index}:${entry}`}
                              className="line-clamp-1 block"
                              title={entry}
                            >
                              {entry}
                            </span>
                          ))}
                        </span>
                      ) : null}
                      {active && school?.school_name ? (
                        <span
                          className="block truncate text-xs text-muted-foreground"
                          title={[school.school_name, school.degree].filter(Boolean).join(" · ")}
                        >
                          {[school.school_name, school.degree].filter(Boolean).join(" · ")}
                        </span>
                      ) : null}
                      <span
                        className="block truncate text-xs text-muted-foreground"
                        title={roleTitle(row.roleId)}
                      >
                        {roleTitle(row.roleId)}
                      </span>
                      <span
                        className="block truncate text-sm font-medium"
                        title={latest.subject ?? undefined}
                      >
                        {latest.subject || t`No subject`}
                      </span>
                      <span className="line-clamp-1 break-words text-xs text-muted-foreground">
                        {latest.body}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        <span className="flex flex-wrap items-center gap-2">
                          {unread ? (
                            <Badge>
                              <Trans>Unread</Trans>
                            </Badge>
                          ) : incoming.direction === "received" ? (
                            <span>
                              <Trans>Received</Trans>
                            </span>
                          ) : sentOnly ? (
                            <span>
                              <Trans>Sent</Trans>
                            </span>
                          ) : null}
                          {latest.date && Number.isFinite(Date.parse(latest.date)) ? (
                            <time dateTime={latest.date}>{formatDate(latest.date)}</time>
                          ) : null}
                        </span>
                        {person?.crm?.resumeReceived || attachmentCount ? (
                          <span className="flex flex-wrap gap-1">
                            {person?.crm?.resumeReceived ? (
                              <Badge variant="secondary">
                                <Trans>Resume provided</Trans>
                              </Badge>
                            ) : null}
                            {attachmentCount ? (
                              <Badge variant="secondary">
                                <Trans>{attachmentCount} attachments</Trans>
                              </Badge>
                            ) : null}
                          </span>
                        ) : null}
                        {latest.eaccount ? (
                          <span className="min-w-24 flex-1 truncate" title={latest.eaccount}>
                            {latest.eaccount}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <ul aria-label={t`Not sent yet`} className="space-y-2.5 px-5 pb-5" hidden={!queued.length}>
            {queued.map((person) => (
              <li key={queuedKey(person)}>
                <button
                  type="button"
                  aria-pressed={chosenQueued === queuedKey(person)}
                  className="flex w-full min-w-0 items-start gap-2 rounded-lg border border-transparent p-2.5 text-start hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-foreground/30 aria-pressed:bg-card aria-pressed:shadow-sm"
                  onClick={(event) => {
                    railTrigger.current = event.currentTarget;
                    setChosenQueued(queuedKey(person));
                    setMobileDetail(true);
                  }}
                >
                  <ProfileImage
                    fallback={initials(person.email)}
                    photo
                    className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-sm font-medium text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <strong className="block truncate text-sm">{person.email}</strong>
                    <span className="block truncate text-xs text-muted-foreground">
                      {roleTitle(person.roleId)}
                    </span>
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Clock size={12} aria-hidden />
                      {person.nextAt ? formatDate(person.nextAt) : t`Going out now`}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {!serverThreads &&
            items.map((item) => {
              const mail = item.correspondence;
              const replies =
                mail?.emails.filter(
                  (message) => (message.direction ?? message.crm?.direction) === "received",
                ) ?? [];
              const uncertain =
                !["ready", "empty"].includes(mail?.status ?? "not_checked") ||
                mail?.emails.some((message) => !(message.direction ?? message.crm?.direction));
              const unknown = !replies.length && (uncertain || (mail?.partial && !mail.nextCursor));
              const incomplete = uncertain || mail?.partial || mail?.nextCursor;
              return (
                <div
                  key={item.roleId}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t px-4 py-3 text-xs text-muted-foreground"
                >
                  <span className="min-w-0 truncate" title={roleTitle(item.roleId)}>
                    {roleTitle(item.roleId)}
                  </span>
                  {unknown ? (
                    <RetryNotice onRetry={onRetry}>
                      <Trans>Could not load replies.</Trans>
                    </RetryNotice>
                  ) : (
                    <span>
                      {!replies.length && !incomplete ? (
                        <Trans>No replies yet.</Trans>
                      ) : (
                        t`${replies.length}${incomplete ? "+" : ""} replies`
                      )}
                    </span>
                  )}
                  {mail?.nextCursor ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!!loadingMore}
                      onClick={() => onLoadMore(item.roleId, mail.nextCursor!)}
                    >
                      <Trans>Load more</Trans>
                    </Button>
                  ) : null}
                </div>
              );
            })}
          {waiting ? (
            <div aria-busy="true" className="p-4">
              <TabLoading />
            </div>
          ) : null}
        </div>
      </section>
      <div
        hidden={fullWidth}
        className={`${mobileDetail ? "block" : "hidden @3xl/inbox:block"} min-h-0 min-w-0 overflow-y-auto overscroll-contain bg-muted/20`}
      >
        <Button
          ref={back}
          size="sm"
          variant="ghost"
          className="m-3 @3xl/inbox:hidden"
          onClick={() => {
            setMobileDetail(false);
            requestAnimationFrame(() => railTrigger.current?.focus());
          }}
        >
          <ArrowLeft size={14} aria-hidden />
          <Trans>Back to emails</Trans>
        </Button>
        {selectedQueued ? (
          <div className="space-y-3 p-6 text-sm">
            <p className="font-medium">{selectedQueued.email}</p>
            <p className="text-muted-foreground">
              {selectedQueued.nextAt ? (
                <Trans>First email not sent yet. It goes out {formatDate(selectedQueued.nextAt)}.</Trans>
              ) : (
                <Trans>First email not sent yet. It goes out in the next sending window.</Trans>
              )}
            </p>
            {ownRoles.find((role) => role.id === selectedQueued.roleId)?.groupId ? (
              <Button size="sm" variant="outline" onClick={() => onOpenRole(selectedQueued.roleId)}>
                <Trans>Open role</Trans>
                <ArrowUpRight size={14} aria-hidden />
              </Button>
            ) : null}
          </div>
        ) : selected && email ? (
          <>
            <div className="flex min-h-16 flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-3 text-xs text-muted-foreground">
              <span className="min-w-0 break-words">
                {roleTitle(selected.roleId)}
                {email.eaccount ? ` · ${email.eaccount}` : ""}
              </span>
              {ownRoles.find((role) => role.id === selected.roleId)?.groupId ? (
                <span className="flex flex-wrap items-center gap-2">
                  {serverThread && conversationEmails.length ? (
                    <NoReplyReminder
                      key={`${serverThread.roleId}:${serverThread.key}`}
                      roleId={serverThread.roleId}
                      threadKey={serverThread.key}
                      personName={
                        selected.person?.name ||
                        conversationAddress(conversationEmails[0]!) ||
                        t`this person`
                      }
                      candidateKey={
                        reminderCandidateKey(
                          selected.person?.sourced?.candidateKey,
                          selected.person?.crm?.candidateId,
                        ) ?? undefined
                      }
                      sentAt={latestSentAt(conversationEmails)}
                    />
                  ) : null}
                  <Button size="sm" variant="ghost" onClick={() => onOpenRole(selected.roleId)}>
                    <Trans>Open role</Trans>
                    <ArrowUpRight size={14} aria-hidden />
                  </Button>
                </span>
              ) : null}
            </div>
            <div className="p-3 md:p-4">
              <h2 className="sr-only">
                <Trans>Selected conversation</Trans>
              </h2>
              {detailLoading ? <TabLoading /> : null}
              {detailFailed ? (
                <p role="alert" className="text-sm text-destructive">
                  <Trans>Could not load this conversation. Refresh to retry.</Trans>
                </p>
              ) : null}
              {(!serverThreads || conversationEmails.length > 0) &&
              (!detailFailed || detail?.key === detailKey) ? (
                <EmailConversation
                  spaceId={spaceId}
                  roleId={selected.roleId}
                  roleTitle={roles.find(role => role.id === selected.roleId)?.title}
                  key={selected.key}
                  artifactTarget={
                    roles.find((role) => role.id === selected.roleId)?.groupId
                      ? { groupId: roles.find((role) => role.id === selected.roleId)!.groupId! }
                      : undefined
                  }
                  items={conversationEmails}
                  selectedId={email.id}
                  candidateName={
                    selected.person?.name ||
                    conversationAddress(
                      selected.emails.find((message) => message.direction === "received") ?? email,
                    )
                  }
                  candidateTitle={selected.person?.title}
                  candidatePhotoUrl={selected.person?.sourced?.savedProfile?.profileImageUrl}
                  onOpenProfile={
                    selected.person &&
                    onOpenProfile &&
                    ownRoles.find((role) => role.id === selected.roleId)?.groupId
                      ? () => onOpenProfile(selected.roleId, selected.person!)
                      : undefined
                  }
                  onSelect={(message) => setSelectedEmail(message.id)}
                  readState={readState}
                  onDraftReply={
                    onReplyTogether &&
                    ownRoles.find((role) => role.id === selected.roleId)?.groupId
                      ? (message) => {
                          // A reply to one thread is the same request as replying to several.
                          const address = conversationAddress(
                            selected.emails.find((item) => item.direction === "received") ??
                              message,
                          );
                          onReplyTogether([
                            {
                              roleId: selected.roleId,
                              name: selected.person?.name || address || t`Sender unavailable`,
                              email: address ?? null,
                              subject: message.subject ?? null,
                            },
                          ]);
                        }
                      : undefined
                  }
                />
              ) : null}
              {onReply &&
              conversationEmails.length > 0 &&
              ownRoles.find((role) => role.id === selected.roleId)?.groupId ? (
                <ThreadReply
                  key={replyKey ?? selected.key}
                  draftKey={replyKey}
                  onSend={(text) => {
                    const incoming =
                      conversationEmails.find((item) => item.direction === "received") ?? email;
                    const address = conversationAddress(incoming);
                    const role = ownRoles.find((item) => item.id === selected.roleId);
                    // The email the reply answers, as the role chat carries a selected email.
                    const original = detailPages
                      ?.flatMap((page) => page.items)
                      .find((row) => row.email.id === incoming.id)?.email;
                    const reference = role?.threadId && original
                      ? RecruitingCorrespondenceReferenceSchema.safeParse({
                          threadId: role.threadId,
                          roleId: selected.roleId,
                          emailId: original.id,
                          sourceId: original.sourceId,
                          providerMessageId: original.providerMessageId,
                          savedRead: original.savedRead ?? null,
                          ...(original.providerThreadId !== undefined
                            ? { providerThreadId: original.providerThreadId }
                            : {}),
                          ...(original.campaignId !== undefined ? { campaignId: original.campaignId } : {}),
                          ...(original.eaccount !== undefined ? { eaccount: original.eaccount } : {}),
                          ...(original.crm ? { crm: original.crm } : {}),
                          sourceName: (original.sourceName ?? "").slice(0, 160),
                          sender: original.sender?.slice(0, 320) ?? null,
                          subject: (original.subject ?? "").slice(0, 1000),
                          date: original.date ?? null,
                          snippet: Boolean(original.snippet),
                        })
                      : undefined;
                    return onReply(
                      {
                        roleId: selected.roleId,
                        name: selected.person?.name || address || t`Sender unavailable`,
                        email: address ?? null,
                        subject: incoming.subject ?? null,
                      },
                      text,
                      reference?.success ? reference.data : undefined,
                    );
                  }}
                />
              ) : null}
              {email.sourceId &&
              email.eaccount?.trim() &&
              roles.find((role) => role.id === selected.roleId)?.groupId ? (
                <MailReplyCards
                  key={JSON.stringify([
                    selected.key,
                    email.sourceId,
                    email.threadId ?? email.providerMessageId ?? email.id,
                  ])}
                  conversation={{
                    groupId: roles.find((role) => role.id === selected.roleId)!.groupId!,
                  }}
                  readCacheScope={accountKey}
                  filter={{
                    sourceId: email.sourceId,
                    mailbox: email.eaccount,
                    ...(email.threadId ? { threadId: email.threadId } : {}),
                    emailIds: [email.providerMessageId ?? email.id],
                  }}
                />
              ) : email.sourceId &&
                email.eaccount?.trim() &&
                roles.find((role) => role.id === selected.roleId)?.botId ? (
                <MailReplyCards
                  key={JSON.stringify([
                    selected.key,
                    email.sourceId,
                    email.threadId ?? email.providerMessageId ?? email.id,
                  ])}
                  conversation={{
                    botId: roles.find((role) => role.id === selected.roleId)!.botId!,
                  }}
                  readCacheScope={accountKey}
                  filter={{
                    sourceId: email.sourceId,
                    mailbox: email.eaccount,
                    ...(email.threadId ? { threadId: email.threadId } : {}),
                    emailIds: [email.providerMessageId ?? email.id],
                  }}
                />
              ) : null}
              {historyFailed ? (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  <Trans>Could not load earlier messages. Try again.</Trans>
                </p>
              ) : null}
              {serverThread && detail?.key === detailKey && detail.nextCursor ? (
                <Button
                  className="mt-3"
                  size="sm"
                  variant="outline"
                  disabled={detailLoading}
                  onClick={detailRead.loadMore}
                >
                  <Trans>Load earlier messages</Trans>
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <p className="p-8 text-sm text-muted-foreground">
            {requestedEmail ? (detailLoading ? <Trans>Loading original email…</Trans> : <Trans>The requested original email is unavailable.</Trans>) : <Trans>Select a conversation.</Trans>}
          </p>
        )}
      </div>
    </div>
  );
}

/** The recruiter's reply, typed in the thread; its confirmation card shows below once drafted. */
function ThreadReply({
  draftKey,
  onSend,
}: {
  draftKey?: string;
  onSend: (text: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const [text, setText] = useStoredDraft<string>(draftKey, "");
  const currentText = useRef(text);
  currentText.current = text;
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  useUnsavedChangesWarning(Boolean(text.trim()));
  const send = async () => {
    if (!text.trim() || state === "sending") return;
    setState("sending");
    const sent = await onSend(text.trim()).catch(() => false);
    setState(sent ? "sent" : "failed");
    if (sent && currentText.current === text) setText(undefined);
  };
  return (
    <div className="mt-3 space-y-2 rounded-xl border bg-card p-3">
      <Textarea
        aria-label={t`Reply`}
        placeholder={t`Write a reply…`}
        value={text}
        onChange={(event) => {
          setText(event.target.value || undefined);
          if (state !== "sending") setState("idle");
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send();
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
        {state === "sent" ? (
          <span role="status">
            <Trans>Confirm the email below to send it.</Trans>
          </span>
        ) : state === "failed" ? (
          <span role="alert" className="text-destructive">
            <Trans>Could not send. Try again.</Trans>
          </span>
        ) : null}
        <Button size="sm" disabled={!text.trim() || state === "sending"} onClick={() => send()}>
          <Trans>Reply</Trans>
        </Button>
      </div>
    </div>
  );
}
