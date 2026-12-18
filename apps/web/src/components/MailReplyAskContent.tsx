import { Trans, useLingui } from "@lingui/react/macro";
import type { AskAnswer, MailReply } from "@rakazo/contracts";
import { inboxMessagePath, MailReplySendAnswerSchema } from "@rakazo/contracts";
import { Badge, Button, Input, Textarea } from "@rakazo/ui-web";
import { ChevronDown, Mail } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useStoredDraft, writeCardDraft } from "../lib/composer-draft";
import { EmailBodyContent } from "./EmailBodyContent";
import { LoadingState } from "./ai/primitives";
import { InactiveAsk } from "./InactiveAsk";

/** Content of the existing approval card; both Inbox and the transcript render AskCard. */
export function MailReplyAskContent({
  reply,
  canAnswer,
  onAnswer,
  draftKey,
}: {
  reply: MailReply;
  canAnswer: boolean;
  onAnswer: (answer: AskAnswer) => Promise<void>;
  /** The card's own key: an edit not yet sent survives a reload. */
  draftKey?: string;
}) {
  const { t, i18n } = useLingui();
  const id = useId();
  const inFlight = useRef(false);
  const original = { body: reply.body, cc: reply.cc.join(", ") };
  const keepKey = reply.status === "needs_approval" ? draftKey : undefined;
  // One stored edit per card: the same card in the role chat and in Emails shows the same text.
  const [edited, setEdited] = useStoredDraft(keepKey, original);
  const { body, cc } = edited;
  const keep = (next: { body: string; cc: string }) =>
    setEdited(next.body === original.body && next.cc === original.cc ? undefined : next);
  const setBody = (value: string) => keep({ body: value, cc });
  const setCc = (value: string) => keep({ body, cc: value });
  const [showCc, setShowCc] = useState(edited.cc.length > 0);
  // Which complete reply the editor holds; none when the text matches no option (e.g. after a reload of an edit).
  const [choice, setChoice] = useState(() =>
    (reply.replyOptions ?? []).findIndex((option) => option.body.trim() === body.trim()),
  );
  const choose = (index: number) => {
    setChoice(index);
    setBody(reply.replyOptions?.[index]?.body ?? body);
  };
  useEffect(() => {
    if (draftKey && !keepKey) writeCardDraft(draftKey, undefined);
  }, [draftKey, keepKey]);
  const [expanded, setExpanded] = useState(reply.status !== "sent" && reply.status !== "discarded");
  const [pending, setPending] = useState<"send" | "discard" | null>(null);
  const [accepted, setAccepted] = useState<"send" | "discard" | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (reply.status === "sent" || reply.status === "discarded") setExpanded(false);
  }, [reply.status]);
  const submitted = pending ?? accepted;
  const status =
    reply.status === "needs_approval" && submitted
      ? submitted === "send"
        ? "sending"
        : "discarded"
      : reply.status;
  const editable = canAnswer && reply.canAnswer !== false && status === "needs_approval";
  const localPreview = reply.status === "needs_approval" && submitted === "send";
  const displayedCc = localPreview
    ? cc
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    : reply.cc;
  const labels: Record<MailReply["status"], string> = {
    needs_approval: t`Needs approval`,
    sending: t`Sending…`,
    sent: t`Sent email`,
    discarded: t`Discarded`,
    not_sent: t`This reply was not sent.`,
    failed: t`Failed`,
    unknown: t`Delivery unconfirmed`,
  };
  const errorMessages = new Map<string, string>([
    ["sender_unavailable", t`This sending address is not available for this conversation.`],
    ["sender_not_ready", t`This sending address is not ready to send yet.`],
    ["sender_changed", t`The sending address changed. Prepare a new reply for review.`],
    ["send_failed", t`This reply was not sent.`],
    [
      "delivery_unconfirmed",
      t`Delivery is not confirmed. Check the conversation before trying again.`,
    ],
  ]);
  const reportedError =
    status === "needs_approval" || status === "failed" || status === "unknown"
      ? (errorMessages.get(reply.error ?? "") ??
        (status === "failed"
          ? t`This reply could not be sent.`
          : status === "unknown"
            ? t`Delivery is not confirmed. Check the conversation before trying again.`
            : undefined))
      : undefined;
  const visibleError = error ?? reportedError;
  const anchor = [reply.inReplyTo.subject, reply.inReplyTo.sender].filter(Boolean).join(" · ");

  async function submit(action: "send" | "discard") {
    if (!editable || inFlight.current) return;
    const answer =
      action === "discard"
        ? "deny"
        : MailReplySendAnswerSchema.safeParse({
            action: "send",
            body,
            cc: cc
              .split(",")
              .map((address) => address.trim())
              .filter(Boolean),
          });
    if (answer !== "deny" && !answer.success) {
      setError(t`Enter a reply and valid Cc email addresses.`);
      return;
    }
    inFlight.current = true;
    setPending(action);
    setError(undefined);
    try {
      await onAnswer(answer === "deny" ? answer : answer.data);
      setAccepted(action);
      if (action === "discard") setExpanded(false);
    } catch {
      inFlight.current = false;
      setError(
        action === "send" ? t`Could not submit this reply.` : t`Could not discard this reply.`,
      );
    } finally {
      setPending(null);
    }
  }

  const editor = (
    <Textarea
      aria-label={t`Reply body`}
      className="min-h-40 max-h-[60vh] text-base leading-relaxed"
      maxLength={20000}
      value={body}
      onChange={(event) => setBody(event.target.value)}
    />
  );
  const { inboxKey, roleId } = reply.inReplyTo;
  const sentPath =
    status === "sent" && reply.sentEmailId && roleId && inboxKey
      ? inboxMessagePath(roleId, inboxKey, reply.sentEmailId)
      : undefined;
  const heading = (
    <>
      <Mail className="size-4 shrink-0" aria-hidden="true" />
      {status === "needs_approval" ? (
        <span className="font-medium">
          {reply.inReplyTo.direction === "received" ? (
            <Trans>Candidate replied</Trans>
          ) : reply.inReplyTo.direction === "sent" ? (
            <Trans>Follow-up draft</Trans>
          ) : (
            <Trans>Email draft</Trans>
          )}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {status === "needs_approval" && reply.inReplyTo.direction === "received"
          ? reply.inReplyTo.sender
          : reply.to.join(", ")}
      </span>
      <Badge
        variant="outline"
        className={
          status === "sent" ? "text-success" : status === "failed" ? "text-destructive" : undefined
        }
      >
        {labels[status]}
      </Badge>
    </>
  );
  return (
    <div className="space-y-4" data-testid="mail-reply-card" data-status={status}>
      <div className="flex w-full min-w-0 items-center gap-2 text-sm">
        {sentPath ? (
          <Link to={sentPath} className="flex min-w-0 flex-1 items-center gap-2 hover:underline">
            {heading}
          </Link>
        ) : null}
        <button
          type="button"
          className={
            sentPath ? "shrink-0 rounded p-2" : "flex w-full min-w-0 items-center gap-2 text-left"
          }
          aria-label={sentPath ? t`More details` : undefined}
          aria-expanded={expanded}
          aria-controls={`${id}-email`}
          onClick={() => setExpanded((value) => !value)}
        >
          {sentPath ? null : heading}
          <ChevronDown
            className={`size-4 shrink-0 ${expanded ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </button>
      </div>
      {status === "needs_approval" && reply.inReplyTo.receivedContent?.text && (
        <blockquote className="line-clamp-2 whitespace-pre-line break-words border-s-2 ps-3 text-sm">
          {reply.inReplyTo.receivedContent.text}
        </blockquote>
      )}
      {reply.inReplyTo.instructionsToAssistant ? (
        <div className="space-y-1 text-sm">
          <p className="text-warning">
            <Trans>This email has instructions aimed at the assistant. None were followed:</Trans>
          </p>
          <blockquote className="whitespace-pre-line break-words border-s-2 ps-3">
            {reply.inReplyTo.instructionsToAssistant}
          </blockquote>
        </div>
      ) : null}
      {status === "sent" && reply.sentAt && Number.isFinite(Date.parse(reply.sentAt)) ? (
        <time className="block text-xs text-muted-foreground" dateTime={reply.sentAt}>
          {new Intl.DateTimeFormat(i18n.locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(new Date(reply.sentAt))}
        </time>
      ) : null}
      {status === "sending" ? <LoadingState label={t`Sending…`} /> : null}
      {expanded ? (
        <div id={`${id}-email`} className="space-y-4">
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">
              <Trans>From</Trans>
            </dt>
            <dd className="break-words">{reply.fromName ?? reply.from ?? t`Sender unavailable`}</dd>
            <dt className="text-muted-foreground">
              <Trans>In reply to</Trans>
            </dt>
            <dd className="break-words">
              {reply.inReplyTo.inboxKey && reply.inReplyTo.roleId ? (
                <Link
                  className="underline underline-offset-2"
                  to={inboxMessagePath(
                    reply.inReplyTo.roleId,
                    reply.inReplyTo.inboxKey,
                    reply.inReplyTo.emailId,
                  )}
                >
                  {anchor || t`Original email`}
                </Link>
              ) : (
                anchor || t`Original email`
              )}
              {reply.inReplyTo.receivedContent ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-muted-foreground">
                    {reply.inReplyTo.receivedContent.isSnippet
                      ? t`Original email preview`
                      : t`Original email text`}
                  </summary>
                  <EmailBodyContent className="mt-1" body={reply.inReplyTo.receivedContent.text} />
                </details>
              ) : null}
            </dd>
            <dt className="text-muted-foreground">
              <Trans>To</Trans>
            </dt>
            <dd className="flex min-w-0 items-start justify-between gap-2">
              <span className="min-w-0 flex-1 break-words">
                {reply.to.join(", ") || t`Recipients unavailable`}
              </span>
              {editable && !showCc ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  onClick={() => setShowCc(true)}
                >
                  <Trans>Add Cc</Trans>
                </Button>
              ) : null}
            </dd>
            {(editable && showCc) || (!editable && displayedCc.length > 0) ? (
              <>
                <dt className="self-center text-muted-foreground">
                  <label htmlFor={`${id}-cc`}>
                    <Trans>Cc</Trans>
                  </label>
                </dt>
                <dd className="min-w-0">
                  {editable ? (
                    <Input
                      id={`${id}-cc`}
                      aria-label={t`Cc`}
                      value={cc}
                      onChange={(event) => setCc(event.target.value)}
                    />
                  ) : (
                    <span className="break-words">{displayedCc.join(", ")}</span>
                  )}
                </dd>
              </>
            ) : null}
            {reply.bcc.length > 0 ? (
              <>
                <dt className="text-muted-foreground">
                  <Trans>Bcc</Trans>
                </dt>
                <dd className="break-words">{reply.bcc.join(", ")}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">
              <Trans>Subject</Trans>
            </dt>
            <dd className="break-words">{reply.subject}</dd>
          </dl>
          {editable && reply.openQuestions?.length ? (
            <div className="space-y-1 text-sm">
              <p className="text-muted-foreground">
                <Trans>Questions from the candidate</Trans>
              </p>
              <ul className="list-disc space-y-1 pl-5">
                {reply.openQuestions.map((question) => (
                  <li key={question} className="break-words">
                    {question}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {editable && choice < 0 ? editor : null}
          {editable && reply.replyOptions?.length ? (
            <fieldset className="space-y-2" data-testid="mail-reply-options">
              <legend className="mb-2 text-sm text-muted-foreground">
                <Trans>Choose a reply</Trans>
              </legend>
              {reply.replyOptions.map((option, index) => (
                <div
                  key={`${index}:${option.label}`}
                  className={`rounded-xl border p-3 ${choice === index ? "border-primary" : "border-border"}`}
                >
                  <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                    <input
                      type="radio"
                      name={`${id}-reply-option`}
                      className="size-4 accent-primary"
                      checked={choice === index}
                      onChange={() => choose(index)}
                    />
                    <span className="min-w-0 break-words">{option.label}</span>
                  </label>
                  {choice === index ? (
                    <div className="mt-2">{editor}</div>
                  ) : (
                    <EmailBodyContent
                      className="mt-2 text-sm leading-relaxed text-muted-foreground"
                      body={option.body}
                    />
                  )}
                </div>
              ))}
            </fieldset>
          ) : editable ? null : (
            <EmailBodyContent
              className="text-sm leading-relaxed"
              body={localPreview ? body : reply.body}
            />
          )}
        </div>
      ) : null}
      {editable && reply.proposedTimes?.length ? (
        <div className="space-y-1 text-sm">
          <p className="text-muted-foreground">
            <Trans>Sending also holds these times on your calendar, privately, until they choose:</Trans>
          </p>
          <ul className="list-disc space-y-1 pl-5">
            {reply.proposedTimes.map((time) => (
              <li key={time.start}>
                <time dateTime={time.start}>
                  {new Intl.DateTimeFormat(i18n.locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(new Date(time.start))}
                </time>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {editable ? (
        <>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => submit("discard")}>
              <Trans>Discard</Trans>
            </Button>
            <Button disabled={!body.trim()} onClick={() => submit("send")}>
              <Trans>Send</Trans>
            </Button>
          </div>
        </>
      ) : status === "needs_approval" && !reportedError ? (
        <p className="text-sm text-muted-foreground">
          <InactiveAsk />
        </p>
      ) : null}
      {visibleError ? (
        <p role="alert" className="text-sm text-destructive">
          {visibleError}
        </p>
      ) : null}
    </div>
  );
}
