import { Trans, useLingui } from "@lingui/react/macro";
import { inboxMessagePath, inboxThreadKey, needsInboxAttachmentRead } from "@rakazo/contracts";
import { Badge, Button, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { ChevronDown, Mail, Reply, UserRound } from "lucide-react";
import { Fragment, useContext, useEffect, useId, useRef, useState } from "react";
import { ArtifactFileCard } from "../../shared/components/ArtifactFileCard";
import { EmailBodyContent } from "../../shared/components/EmailBodyContent";
import type { ArtifactTarget } from "../../shared/artifact-open";
import { rpc } from "../../shared/rpc";
import type { RecruitingInboxEmail } from "./InboxTab";
import { ProfileImage } from "./ProfileImage";
import { initials } from "./profile";
import { RetryNotice } from "./RetryNotice";
import { formatDate, RecruitingReadCacheContext, TabLoading, useKeyedRead } from "./shared";
import type { InboxReadControls } from "./useInboxReadState";
import { emailThreadIdentity, incomingThreadEvidence } from "./useInboxReadState";

/** Exact saved messages; candidateId is present on the existing role-wide mail projection. */
export type EmailConversationItem = RecruitingInboxEmail["email"] & { candidateId?: string };

export type EmailConversationProps = {
  spaceId?: string;
  roleId?: string;
  roleTitle?: string;
  readState?: InboxReadControls;
  artifactTarget?: ArtifactTarget;
  /** Caller owns the source read, message order, and any real thread scope. */
  items: readonly EmailConversationItem[];
  candidateId?: string;
  selectedId?: string;
  linkToInbox?: boolean;
  onSelect: (email: EmailConversationItem) => void;
  candidateName?: string | null;
  candidateTitle?: string | null;
  candidatePhotoUrl?: string | null;
  onOpenProfile?: () => void;
  /** Requests a draft for this exact message; this component has no send action. */
  onDraftReply?: (email: EmailConversationItem) => void;
};

/**
 * The recruiter's own sending address reads as "You": they never see which address or domain
 * sends for them (user 12-18), only that it is theirs.
 */
function ownAddressShown(email: EmailConversationItem, address: string, you: string) {
  const own = email.eaccount?.trim().toLowerCase();
  return own && address.toLowerCase().includes(own) ? you : address;
}

function MessageTime({ date }: { date: string | null }) {
  return date && Number.isFinite(Date.parse(date)) ? (
    <time dateTime={date} className="text-xs text-muted-foreground">
      {formatDate(date)}
    </time>
  ) : (
    <span className="text-xs text-muted-foreground">
      <Trans>Time not recorded</Trans>
    </span>
  );
}

function MessageBody({
  email,
  artifactTarget,
}: {
  email: EmailConversationItem;
  artifactTarget?: ArtifactTarget;
}) {
  const { t } = useLingui();
  const shown = (address: string) =>
    ownAddressShown(email, address, t`You`);
  return (
    <div className="space-y-4 px-4 pb-4">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">
          <Trans>From</Trans>
        </dt>
        <dd className="break-words">
          {email.sender ? shown(email.sender) : t`Sender unavailable`}
        </dd>
        <dt className="text-muted-foreground">
          <Trans>To</Trans>
        </dt>
        <dd className="break-words">
          {email.recipients.length
            ? email.recipients.map(shown).join(", ")
            : t`Recipients unavailable`}
        </dd>
        {[
          { label: t`Cc`, addresses: email.cc },
          { label: t`Bcc`, addresses: email.bcc },
        ]
          .filter((header) => header.addresses?.length)
          .map((header) => (
            <Fragment key={header.label}>
              <dt className="text-muted-foreground">{header.label}</dt>
              <dd className="break-words">{header.addresses!.map(shown).join(", ")}</dd>
            </Fragment>
          ))}
      </dl>
      {email.partial ? (
        <p className="text-xs text-muted-foreground">
          <Trans>Only the start of this email is shown.</Trans>
        </p>
      ) : null}
      {email.body ? (
        <EmailBodyContent body={email.body} className="text-sm leading-relaxed" />
      ) : (
        <p className="text-sm leading-relaxed">{t`Message body unavailable`}</p>
      )}
      {artifactTarget
        ? email.attachments?.map((file) => (
            <ArtifactFileCard
              key={file.id}
              target={artifactTarget}
              artifactId={file.id}
              name={file.name}
              mimeType={file.mimeType}
              size={file.size}
            />
          ))
        : null}
    </div>
  );
}

function MessageHeading({ email }: { email: EmailConversationItem }) {
  const { t } = useLingui();
  const shown = (address: string) =>
    ownAddressShown(email, address, t`You`);
  return (
    <span className="min-w-0 flex-1 space-y-1">
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 break-words text-sm font-medium">
          {email.sender ? shown(email.sender) : t`Sender unavailable`}
        </span>
        <MessageTime date={email.date} />
      </span>
      {email.recipients.length > 0 && (
        <span className="block break-words text-xs text-muted-foreground">
          {t`To`} {email.recipients.map(shown).join(", ")}
        </span>
      )}
      <span className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words text-sm">{email.subject || t`No subject`}</span>
        {email.direction === "sent" ? (
          <Badge variant="outline">
            <Trans>Sent</Trans>
          </Badge>
        ) : email.direction === "received" ? (
          <Badge variant="outline">
            <Trans>Received</Trans>
          </Badge>
        ) : null}
      </span>
    </span>
  );
}

/**
 * A presentational history of supplied messages. It does not infer reply relationships, group
 * unrelated subjects into a thread, or claim delivery/read status beyond the saved direction.
 */
export function EmailConversation({
  spaceId,
  roleId,
  roleTitle,
  readState,
  artifactTarget,
  items,
  candidateId,
  selectedId,
  linkToInbox,
  onSelect,
  candidateName,
  candidateTitle,
  candidatePhotoUrl,
  onOpenProfile,
  onDraftReply,
}: EmailConversationProps) {
  const { t } = useLingui();
  const headingId = useId();
  const openedFromHistory = useRef<string | null>(null);
  const selectedArticle = useRef<HTMLElement>(null);
  const root = useRef<HTMLElement>(null);
  const opened = useRef<string | null>(null);
  const cache = useContext(RecruitingReadCacheContext);
  const [retryBody, setRetryBody] = useState(0);
  const supplied = candidateId
    ? items.filter((email) => email.candidateId === undefined || email.candidateId === candidateId)
    : items;
  const chosen = supplied.find((email) => email.id === selectedId) ?? supplied[0];
  const chosenIdentity = chosen ? emailThreadIdentity(chosen) : null;
  const bodyKey = JSON.stringify([
    spaceId,
    roleId,
    chosen?.sourceId,
    chosen?.providerMessageId,
    chosen?.eaccount,
    chosen?.campaignId,
    chosen?.date,
    chosen?.body,
    chosen?.receivedFiles,
    chosen?.attachments,
  ]);
  const needsBody = chosen && (chosen.partial || needsInboxAttachmentRead(chosen));
  const canReadBody = Boolean(
    needsBody && chosenIdentity && chosen?.providerMessageId && spaceId && roleId,
  );
  // The complete message through the shared keyed read; its saved copy shows on return.
  const bodyRead = useKeyedRead<EmailConversationItem>(
    canReadBody ? `mail-body:${bodyKey}` : null,
    async () => {
      const page = await rpc.recruiting.globalInbox({
        spaceId: spaceId!,
        thread: {
          roleId: roleId!,
          key: inboxThreadKey(chosenIdentity!),
          emailId: chosen!.providerMessageId!,
        },
        limit: 1,
      });
      const email = page.items[0]?.email;
      if (!email || email.providerMessageId !== chosen!.providerMessageId || email.snippet)
        throw new Error("Incomplete message");
      return { ...chosen!, ...email, id: chosen!.id, partial: false };
    },
    // An email's complete body never changes once read.
    { cache, key: `mail-body:${bodyKey}`, staleTime: Number.POSITIVE_INFINITY },
    retryBody,
  );
  const fullBody = bodyRead.data;
  const bodyStatus =
    canReadBody && !fullBody && (bodyRead.loading || bodyRead.failed)
      ? { key: bodyKey, failed: bodyRead.failed }
      : undefined;
  const messages = supplied.map((email) =>
    email.id === chosen?.id && fullBody ? { ...email, ...fullBody } : email,
  );
  const selected = messages.find((email) => email.id === selectedId) ?? messages[0];
  // Only provider-supplied thread IDs group emails; an unthreaded message is its own choice.
  const hasThreads = messages.some((email) => email.threadId);
  const groupKey = (email: EmailConversationItem) =>
    email.threadId && email.sourceId && email.eaccount
      ? JSON.stringify([
          "thread",
          email.sourceId,
          email.organizationId,
          email.crmRoleId,
          email.candidateId,
          email.eaccount,
          email.campaignId,
          email.threadId,
        ])
      : `message:${email.id}`;
  const threads = new Map<string, EmailConversationItem>();
  for (const email of messages)
    if (!threads.has(groupKey(email))) threads.set(groupKey(email), email);
  const visibleMessages =
    hasThreads && selected
      ? messages.filter((email) => groupKey(email) === groupKey(selected))
      : messages;
  const selectedIdentity = selected ? emailThreadIdentity(selected) : null;
  const selectedEvidence = selectedIdentity
    ? incomingThreadEvidence(visibleMessages).find(
        (thread) => inboxThreadKey(thread) === inboxThreadKey(selectedIdentity),
      )
    : undefined;
  const observed = selectedEvidence?.latestIncomingAt;
  const openKey =
    selectedEvidence && observed
      ? JSON.stringify([inboxThreadKey(selectedEvidence), observed])
      : null;
  useEffect(() => {
    if (
      !root.current ||
      !selectedEvidence ||
      !observed ||
      !readState?.ready ||
      !openKey ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    let visible = false;
    const readVisible = () => {
      if (document.visibilityState !== "visible") {
        opened.current = null;
        return;
      }
      if (!visible || opened.current === openKey) return;
      opened.current = openKey;
      void readState.mark(selectedEvidence, observed, false);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      if (!visible) opened.current = null;
      readVisible();
    });
    document.addEventListener("visibilitychange", readVisible);
    observer.observe(root.current);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", readVisible);
      opened.current = null;
    };
  }, [openKey, readState?.ready, readState?.mark]);
  useEffect(() => {
    if (openedFromHistory.current !== selected?.id) return;
    openedFromHistory.current = null;
    selectedArticle.current?.focus({ preventScroll: true });
  }, [selected?.id]);
  return (
    <section
      ref={root}
      aria-labelledby={headingId}
      data-testid="email-conversation"
      className="min-w-0 rounded-xl border bg-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
        <div className="flex min-w-0 basis-64 grow items-center gap-3">
          <ProfileImage
            key={candidateId ?? candidateName}
            src={candidatePhotoUrl}
            fallback={candidateName ? initials(candidateName) : <Mail size={20} />}
            photo
            className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-full bg-muted text-sm font-medium text-muted-foreground"
          />
          <div className="min-w-0">
            <h3 id={headingId} className="break-words font-semibold">
              {candidateName || t`Saved emails`}
            </h3>
            {candidateTitle ? (
              <p className="mt-0.5 break-words text-sm text-muted-foreground">{candidateTitle}</p>
            ) : null}
          </div>
        </div>
        {readState && selected && selectedEvidence && observed ? (
          <div className="flex items-center gap-2">
            {readState.unread(selected) === true ? (
              <Badge>
                <Trans>Unread</Trans>
              </Badge>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={!readState.ready || readState.pending}
              onClick={() =>
                readState.mark(selectedEvidence, observed, readState.unread(selected) !== true)
              }
            >
              {readState.unread(selected) === true ? (
                <Trans>Mark read</Trans>
              ) : (
                <Trans>Mark unread</Trans>
              )}
            </Button>
          </div>
        ) : null}
        {readState?.failed ? (
          <span role="alert" className="text-xs text-muted-foreground">
            <Trans>Read status unavailable.</Trans>
          </span>
        ) : null}
        {onOpenProfile || (onDraftReply && selected) ? (
          <div className="flex flex-wrap gap-2">
            {onOpenProfile ? (
              <Button size="sm" variant="outline" onClick={onOpenProfile}>
                <UserRound size={14} aria-hidden />
                <Trans>Profile</Trans>
              </Button>
            ) : null}
            {onDraftReply && selected ? (
              <Button size="sm" onClick={() => onDraftReply(selected)}>
                <Reply size={14} aria-hidden />
                <Trans>Draft reply</Trans>
              </Button>
            ) : null}
          </div>
        ) : null}
      </header>
      {hasThreads && threads.size > 1 && selected ? (
        <div className="border-b p-3">
          <NativeSelect
            aria-label={t`Email thread or message`}
            value={groupKey(selected)}
            className="w-full"
            onChange={(event) => {
              const email = threads.get(event.target.value);
              if (email) onSelect(email);
            }}
          >
            {[...threads].map(([key, email]) => (
              <NativeSelectOption key={key} value={key}>
                {email.threadId ? t`Thread` : t`Message`} · {email.subject || t`No subject`}
                {email.date && Number.isFinite(Date.parse(email.date))
                  ? ` · ${formatDate(email.date)}`
                  : ""}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      ) : null}
      {!hasThreads && candidateName ? (
        <p className="border-b px-4 py-2 text-xs text-muted-foreground">
          <Trans>Saved emails</Trans>
        </p>
      ) : null}
      {visibleMessages.length ? (
        <ol aria-label={t`Emails`} className="space-y-3 p-3">
          {visibleMessages.map((email) => (
            <li key={email.id}>
              {email.id === selected?.id ? (
                <article
                  ref={selectedArticle}
                  tabIndex={-1}
                  aria-label={email.subject || t`No subject`}
                  className="rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex gap-3 p-4">
                    <MessageHeading email={email} />
                  </div>
                  {linkToInbox && selectedIdentity && roleId && email.providerMessageId ? (
                    <a
                      className="mx-4 mb-3 inline-block text-sm underline underline-offset-2"
                      href={inboxMessagePath(
                        roleId,
                        inboxThreadKey(selectedIdentity),
                        email.providerMessageId,
                      )}
                    >
                      {[
                        email.direction === "sent" ? t`Sent email` : t`Open original email`,
                        email.subject,
                        roleTitle,
                        email.date &&
                          Number.isFinite(Date.parse(email.date)) &&
                          formatDate(email.date),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </a>
                  ) : null}
                  {bodyStatus?.key === bodyKey ? (
                    bodyStatus.failed ? (
                      <RetryNotice onRetry={() => setRetryBody((value) => value + 1)}>
                        <Trans>Could not load the complete message.</Trans>
                      </RetryNotice>
                    ) : (
                      <TabLoading />
                    )
                  ) : null}
                  <MessageBody email={email} artifactTarget={artifactTarget} />
                </article>
              ) : (
                <details
                  className="group rounded-lg border bg-muted/30"
                  onToggle={(event) => {
                    if (event.currentTarget.open) {
                      openedFromHistory.current = email.id;
                      onSelect(email);
                    }
                  }}
                >
                  <summary className="flex cursor-pointer list-none items-start gap-3 rounded-lg p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <MessageHeading email={email} />
                    <ChevronDown
                      size={16}
                      aria-hidden
                      className="mt-0.5 shrink-0 text-muted-foreground group-open:rotate-180"
                    />
                  </summary>
                  <MessageBody email={email} artifactTarget={artifactTarget} />
                </details>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">
          <Trans>No replies yet.</Trans>
        </p>
      )}
    </section>
  );
}
