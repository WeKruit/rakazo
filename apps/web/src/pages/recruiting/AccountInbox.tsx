import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingAccountViewOutput, RecruitingRoleCandidate } from "@rakazo/contracts";
import { Badge, Button, Input } from "@rakazo/ui-web";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isTransientReadError, retryTransientRead } from "../../lib/read-retry";
import { rpc } from "../../lib/rpc";
import type { EmailConversationItem } from "./EmailConversation";
import { EmailConversation } from "./EmailConversation";
import { MailReplyCards } from "./MailReplyCards";
import { ProfileImage } from "./ProfileImage";
import { initials, storedProfileFields } from "./profile";
import { RetryNotice } from "./RetryNotice";
import { formatDate, TabLoading } from "./shared";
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
  requestedEmail?: string | null;
  query?: string;
  onQueryChange?: (value: string) => void;
  onFilterChange?: (value: string) => void;
  onOpenProfile?: (roleId: string, person: RecruitingRoleCandidate) => void;
};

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
  loadingMore,
  onLoadMore,
  onRetry,
  onOpenRole,
  onOpenProfile,
  serverThreads,
  serverRevision,
  requestedThread,
  requestedEmail,
  query,
  onQueryChange,
  onFilterChange,
}: Props) {
  const { t } = useLingui();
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
  const [filter, setFilter] = useState("all");
  const [chosen, setChosen] = useState<string>();
  const [selectedEmail, setSelectedEmail] = useState<string>();
  const [mobileDetail, setMobileDetail] = useState(Boolean(requestedThread));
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
  const activeDetail = useRef(detailKey);
  activeDetail.current = detailKey;
  const [detail, setDetail] = useState<{
    key: string;
    emails: EmailConversationItem[];
    nextCursor: string | null;
  }>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    if (serverThread && spaceId) {
      setDetailLoading(true);
      setDetailFailed(false);
      setHistoryFailed(false);
      void retryTransientRead(
        () =>
          rpc.recruiting.globalInbox(
            { spaceId, thread: { roleId: serverThread.roleId, key: serverThread.key }, limit: 50 },
            { signal: abort.signal },
          ),
        abort.signal,
      )
        .then((page) => {
          if (active && activeDetail.current === detailKey)
            setDetail({
              key: detailKey,
              emails: page.items.map((row) => ({
                ...row.email,
                threadId: row.email.providerThreadId,
                organizationId: row.email.crm?.organizationId ?? null,
                crmRoleId: row.email.crm?.crmRoleId,
                direction: row.email.direction ?? row.email.crm?.direction ?? null,
                partial: row.email.snippet,
              })),
              nextCursor: page.nextCursor,
            });
        })
        .catch((error: unknown) => {
          if (!active) return;
          if (!isTransientReadError(error)) setDetail(undefined);
          setDetailFailed(true);
        })
        .finally(() => {
          if (active) setDetailLoading(false);
        });
    }
    return () => {
      active = false;
      abort.abort();
    };
  }, [detailKey, serverRevision]);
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
  const visible = rows.filter(
    (row) => filter === "all" || row.emails.some((email) => readState.unread(email) === true),
  );
  const email =
    conversationEmails.find((item) => item.id === selectedEmail) ??
    selected?.emails.find((item) => item.id === selectedEmail) ??
    (requestedEmail
      ? conversationEmails.find(item => item.providerMessageId === requestedEmail || item.id === requestedEmail)
      : conversationEmails.find((item) => item.id === selected?.emails[0]?.id) ??
        conversationEmails[0] ?? selected?.emails[0]);
  const roleTitle = (id: string) =>
    roles.find((role) => role.id === id)?.title ?? t`Role unavailable`;
  return (
    <div
      data-testid="account-inbox"
      className="grid min-w-0 grid-cols-1 overflow-hidden rounded-xl border bg-card lg:h-[calc(100dvh-11rem)] lg:grid-cols-[minmax(20rem,31.25rem)_minmax(0,1fr)]"
    >
      <section
        aria-label={t`Inbox conversations`}
        className={`${mobileDetail ? "hidden lg:flex" : "flex"} min-h-0 min-w-0 flex-col bg-muted/20 lg:border-r`}
      >
        <div className="flex h-16 shrink-0 items-center gap-1 border-b bg-card px-5">
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={filter === "all"}
            onClick={() => {
              setFilter("all");
              onFilterChange?.("all");
            }}
          >
            <Trans>All</Trans>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={filter === "unread"}
            onClick={() => {
              setFilter("unread");
              onFilterChange?.("unread");
            }}
          >
            <Trans>Unread</Trans>
          </Button>
          {onQueryChange ? (
            <Input
              className="ml-2 min-w-0 flex-1"
              aria-label={t`Search saved mail`}
              placeholder={t`Search mail…`}
              value={query ?? ""}
              onChange={(event) => onQueryChange(event.target.value)}
            />
          ) : null}
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <ul aria-label={t`Email threads`} className="space-y-2.5 p-5">
            {visible.map((row) => {
              const latest = row.emails[0]!;
              const incoming =
                row.emails.find((message) => message.direction === "received") ?? latest;
              // Nobody has replied yet: the thread is the email Kruit sent, so name its recipient.
              const sentOnly = incoming.direction === "sent";
              const counterpart = conversationAddress(incoming);
              const unread = row.emails.some((message) => readState.unread(message) === true);
              const person = row.person;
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
                <li key={row.key}>
                  <button
                    type="button"
                    aria-pressed={selected?.key === row.key}
                    aria-label={`${counterpart || t`Sender unavailable`} · ${roleTitle(row.roleId)} · ${latest.subject || t`No subject`}`}
                    className="flex w-full items-start gap-3 rounded-2xl border border-border bg-card p-4 text-start focus-visible:outline-2 focus-visible:outline-ring hover:bg-muted/50 aria-pressed:bg-muted"
                    onClick={(event) => {
                      railTrigger.current = event.currentTarget;
                      setChosen(row.key);
                      setSelectedEmail(latest.id);
                      setMobileDetail(true);
                      requestAnimationFrame(() => {
                        if (back.current?.getClientRects().length) back.current.focus();
                      });
                    }}
                  >
                    <ProfileImage
                      src={profile?.profileImageUrl}
                      fallback={initials(person?.name || counterpart || "")}
                      photo
                      className="grid size-10 shrink-0 place-items-center rounded-full bg-muted text-sm font-medium text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 space-y-1">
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
                      {person?.location ? (
                        <span
                          className="block truncate text-xs text-muted-foreground"
                          title={person.location}
                        >
                          {person.location}
                        </span>
                      ) : null}
                      {work.length ? (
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
                      {school?.school_name ? (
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
                      <span className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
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
                      </span>
                      {latest.eaccount ? (
                        <span
                          className="block truncate text-xs text-muted-foreground"
                          title={latest.eaccount}
                        >
                          {latest.eaccount}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {!visible.length && rows.length ? (
            <p className="p-4 text-sm text-muted-foreground">
              <Trans>No unread conversations in loaded mail.</Trans>
            </p>
          ) : null}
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
          {pending.length ? (
            <div aria-busy="true" className="p-4">
              <TabLoading />
            </div>
          ) : null}
        </div>
      </section>
      <div
        className={`${mobileDetail ? "block" : "hidden lg:block"} min-h-0 min-w-0 overflow-y-auto overscroll-contain bg-muted/20`}
      >
        <Button
          ref={back}
          size="sm"
          variant="ghost"
          className="m-3 lg:hidden"
          onClick={() => {
            setMobileDetail(false);
            requestAnimationFrame(() => railTrigger.current?.focus());
          }}
        >
          <ArrowLeft size={14} aria-hidden />
          <Trans>Back to inbox</Trans>
        </Button>
        {selected && email ? (
          <>
            <div className="flex min-h-16 flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-3 text-xs text-muted-foreground">
              <span className="min-w-0 break-words">
                {roleTitle(selected.roleId)}
                {email.eaccount ? ` · ${email.eaccount}` : ""}
              </span>
              {ownRoles.find((role) => role.id === selected.roleId)?.groupId ? (
                <Button size="sm" variant="ghost" onClick={() => onOpenRole(selected.roleId)}>
                  <Trans>Open role</Trans>
                  <ArrowUpRight size={14} aria-hidden />
                </Button>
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
                  onClick={() => {
                    if (!spaceId) return;
                    setHistoryFailed(false);
                    setDetailLoading(true);
                    void rpc.recruiting
                      .globalInbox({
                        spaceId,
                        thread: { roleId: serverThread.roleId, key: serverThread.key },
                        cursor: detail.nextCursor!,
                        limit: 50,
                      })
                      .then((page) => {
                        if (activeDetail.current === detailKey)
                          setDetail((current) =>
                            current?.key === detailKey
                              ? {
                                  key: detailKey,
                                  emails: [
                                    ...current.emails,
                                    ...page.items.map((row) => ({
                                      ...row.email,
                                      threadId: row.email.providerThreadId,
                                      organizationId: row.email.crm?.organizationId ?? null,
                                      direction:
                                        row.email.direction ?? row.email.crm?.direction ?? null,
                                      partial: row.email.snippet,
                                    })),
                                  ],
                                  nextCursor: page.nextCursor,
                                }
                              : current,
                          );
                      })
                      .catch(() => {
                        if (activeDetail.current === detailKey) setHistoryFailed(true);
                      })
                      .finally(() => {
                        if (activeDetail.current === detailKey) setDetailLoading(false);
                      });
                  }}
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
