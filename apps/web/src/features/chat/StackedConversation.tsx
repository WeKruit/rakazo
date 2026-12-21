import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import type { AskAnswer, Bot, ThreadSnapshot } from "@rakazo/contracts";
import {
  ATTACHMENT_ACCEPT,
  addPendingUserMessage,
  attachmentsForThread,
  currentReplyDraft,
  openAskMessageIds,
  removePendingUserMessage,
  runThreadSubscription,
  sendThreadMessage,
  threadTailPhase,
  userVisibleMessages,
} from "@rakazo/core";
import { Button, cn, Textarea } from "@rakazo/ui-web";
import { ArrowDown, ArrowLeft, Maximize2, Paperclip, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingState, Shimmer } from "../../shared/components/ai/primitives";
import { createDraftFeedback, useDraftSuggestion } from "../../shared/components/DraftSuggestion";
import { lazyPanel } from "../../shared/components/ErrorBoundary";
import {
  type SelectionScope,
  useComposerDraft,
  settleComposerDraftSubmission,
  subscribeComposerDraftAccepted,
} from "../../shared/composer-draft";
import { newClientId } from "../../shared/client-id";
import { localTimezone } from "../../shared/local-timezone";
import { isRunPhase, threadTailLabel } from "../../shared/roster-status";
import { rpc } from "../../shared/rpc";
import { prepareConversation } from "../../shared/conversation-prepare";
import { withoutDraftPrediction } from "../../shared/saved-threads";
import { activeThreadRuns, isThreadSnapshotEvent, reduceThreadSnapshot } from "../../shared/thread-events";
import { transcriptIsNearEnd } from "../../shared/transcript-scroll";
import { errorText } from "../../shared/user-error";

import { pendingMessageFiles } from "../../shared/pending-attachments";
import { useRoleOpening } from "./useRoleOpening";
import type { useShellController } from "./useShellController";
import { SkippedAttachmentChips } from "./skipped-attachments";
type AttachmentControls = Pick<ReturnType<typeof useShellController>,
  "pendingAttachments" | "onAttachmentPick" | "removeAttachment" | "uploadMessageAttachments" |
  "attachmentNotice" | "removeSkippedAttachment"
>;

const MessageView = lazyPanel(() => import("./ShellMessage").then((module) => module.MessageView));

const noop = () => undefined;
const asyncNoop = async () => undefined;

/**
 * Another conversation stacked over the open workspace from the right, so a waiting card can be
 * answered without leaving the page. Back closes it and leaves the workspace as it was.
 * Docked, it is a labelled pane beside the open chat instead (Kruit beside a role chat).
 */
export function StackedConversation({
  groupId,
  selectionScope,
  attachments,
  visit = null,
  onRoleDelivered,
  messageId,
  title,
  subtitle,
  bots,
  docked = false,
  draftsDisabled = false,
  onBack,
  onOpenFull,
}: {
  groupId: string;
  selectionScope?: SelectionScope;
  attachments: AttachmentControls;
  visit?: string | null;
  onRoleDelivered?: (groupId: string) => void;
  /** Opens at this message instead of the latest ones, until the recruiter sends or answers. */
  messageId?: string;
  title: string;
  /** Says what this conversation is, under the title. */
  subtitle?: string;
  bots: Bot[];
  docked?: boolean;
  draftsDisabled?: boolean;
  onBack: () => void;
  onOpenFull: () => void;
}) {
  const { t } = useLingui();
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const followRoleOpening = useRoleOpening(visit, snapshot, onRoleDelivered);
  const acceptedSnapshot = useRef<ThreadSnapshot | null>(null);
  const [focused, setFocused] = useState(messageId);
  const [around, setAround] = useState<ThreadSnapshot["messages"] | null>(null);
  // A failed refresh clears on the next good one; a failed send or answer stays until retried.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const error = actionError ?? loadError;
  // From an answer until the run it resumes shows; a sent message shows as its own echo instead.
  const [answerInFlight, setAnswerInFlight] = useState(false);
  // The stacked and full views are two presentations of the same group conversation.
  const draftKey = `group:${groupId}`;
  const composer = useComposerDraft(draftKey, selectionScope);
  const { draft, clear } = composer;
  useEffect(
    () => subscribeComposerDraftAccepted(draftKey, (text) => {
      clear(text);
    }),
    [draftKey, clear],
  );
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const picked = attachmentsForThread(attachments.pendingAttachments, groupId);
  const editRevision = useRef(0);
  const following = useRef(!messageId);
  const [atEnd, setAtEnd] = useState(!messageId);
  const scroller = useRef<HTMLDivElement>(null);
  // A message typed right after a card click goes after the click's answer.
  const answering = useRef<Promise<unknown>>(Promise.resolve());
  const current = useRef(groupId);
  current.current = groupId;

  // Invalidate reads from a previous grant, including a read spanning revoke and re-grant.
  const grant = useMemo(() => ({ disabled: draftsDisabled }), [draftsDisabled]);
  const currentGrant = useRef(grant);
  useLayoutEffect(() => {
    currentGrant.current = grant;
    const previous = acceptedSnapshot.current;
    if (previous && grant.disabled) {
      acceptedSnapshot.current = withoutDraftPrediction(previous);
      setSnapshot(acceptedSnapshot.current);
    }
  }, [grant]);

  const commit = useCallback((next: ThreadSnapshot) => {
    if (grant !== currentGrant.current) return;
    if (grant.disabled) next = withoutDraftPrediction(next);
    acceptedSnapshot.current = next;
    setSnapshot(next);
    if (isRunPhase(threadTailPhase(next))) setAnswerInFlight(false);
  }, [grant]);

  const load = useCallback(async () => {
    const next = await rpc.threads.get({ groupId });
    if (current.current !== groupId) return next;
    // A read can land after events that are newer; the cursor is a durable event sequence.
    const accepted = acceptedSnapshot.current;
    if (accepted?.threadId === next.threadId && next.cursor < accepted.cursor) return accepted;
    commit(next);
    setLoadError(null);
    return next;
  }, [groupId, commit]);

  // A message shown around a link follows the live copy of it.
  useEffect(() => {
    if (!snapshot) return;
    const latest = new Map(snapshot.messages.map((message) => [message.id, message]));
    setAround((previous) => previous?.map((message) => latest.get(message.id) ?? message) ?? null);
  }, [snapshot]);

  useEffect(() => {
    if (!focused) return;
    let alive = true;
    rpc.threads
      .messages({ groupId, around: { messageId: focused } })
      .then((page) => {
        if (alive) setAround(page.messages);
      })
      .catch((err: unknown) => {
        if (alive) setLoadError(errorText(err, t`Could not load this conversation`));
      });
    return () => {
      alive = false;
    };
  }, [groupId, focused]);

  // One read, then the conversation's live updates from its cursor, like the full conversation.
  useEffect(() => {
    setSnapshot(null);
    acceptedSnapshot.current = null;
    setLoadError(null);
    setActionError(null);
    const abort = new AbortController();
    const read = () =>
      load().catch((err: unknown) => {
        if (!abort.signal.aborted)
          setLoadError(errorText(err, t`Could not load this conversation`));
        throw err;
      });
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: read,
      loadHead: () => rpc.threads.head({ groupId }, { signal: abort.signal }),
      refresh: read,
      currentSnapshot: () => acceptedSnapshot.current,
      subscribe: (cursor) => rpc.threads.subscribe({ groupId, cursor }, { signal: abort.signal }),
      applyEvent: (event) => {
        if (!isThreadSnapshotEvent(event)) return;
        const next = reduceThreadSnapshot(acceptedSnapshot.current, event);
        if (next && current.current === groupId) commit(next);
      },
      onEvent: (_event, _initial, sync) => {
        if (sync?.snapshotStale) void read().catch(noop);
      },
    });
    return () => abort.abort();
  }, [groupId, load, commit]);

  // Same filter as the full conversation: internal continuations and peer chatter stay hidden.
  const source = focused ? around : (snapshot?.messages ?? null);
  const shown = source && userVisibleMessages(source);
  // A link can target a hidden message, such as a handoff to a role; land on the nearest shown one.
  const anchor = focused ? nearestShownMessageId(around, shown, focused) : undefined;

  useLayoutEffect(() => {
    const box = scroller.current;
    if (!anchor || !box) return;
    const target = box.querySelector(`[data-message-id="${CSS.escape(anchor)}"]`);
    if (!target) return;
    const align = () => target.scrollIntoView({ block: "start" });
    align();
    // Earlier messages expand as their Markdown, cards and attachments finish rendering.
    // Keep the cited message in view until the recruiter starts navigating the transcript.
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(align);
    for (const row of box.querySelectorAll("[data-message-id]")) {
      resize.observe(row);
      if (row === target) break;
    }
    const release = () => resize.disconnect();
    const input = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const type of input) box.addEventListener(type, release, { passive: true });
    return () => {
      release();
      for (const type of input) box.removeEventListener(type, release);
    };
  }, [anchor]);

  useEffect(() => {
    if (docked) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack, docked]);

  // The server writes each card's state; the drawer shows it.
  const answerable = source ? openAskMessageIds(source) : [];
  const phase = snapshot ? threadTailPhase(snapshot, { sending: sending || answerInFlight }) : null;
  const workingLabel =
    isRunPhase(phase) || phase === "compacting" || phase === "retrying"
      ? threadTailLabel(phase)
      : null;
  const input = useRef<HTMLTextAreaElement>(null);
  const prediction =
    snapshot && !focused && !draftsDisabled && !answerable.length && !snapshot.suggestion?.card
      ? currentReplyDraft(snapshot, activeThreadRuns(snapshot), null)
      : null;
  const suggestionId = prediction?.messageId;
  const feedback = useMemo(
    () =>
      suggestionId
        ? createDraftFeedback(suggestionId, "chat", async (event) =>
            rpc.threads.reportDraftFeedback(event),
          )
        : null,
    [suggestionId],
  );
  function edit(text: string, caret?: number) {
    editRevision.current += 1;
    composer.edit(text, caret);
    if (text.trim()) prepareConversation(groupId);
  }
  const hint = useDraftSuggestion(
    !draft && !sending && !answerInFlight && !picked.length ? prediction?.text : null,
    suggestionId,
    input,
    edit,
    "composer",
    feedback,
  );
  const botName = (botId: string | undefined) => bots.find((bot) => bot.id === botId)?.name;

  useLayoutEffect(() => {
    const box = scroller.current;
    if (box && !focused && following.current) box.scrollTop = box.scrollHeight;
  }, [shown, focused, workingLabel]);

  function jumpToLatest() {
    following.current = true;
    setAtEnd(true);
    setFocused(undefined);
    const box = scroller.current;
    if (box) box.scrollTop = box.scrollHeight;
  }

  async function send() {
    const text = draft.trim();
    if ((!text && !picked.length) || sending) return;
    const revision = editRevision.current;
    const clientNonce = (!picked.length && composer.nonce) || newClientId();
    const submission = composer.begin(picked.length ? undefined : clientNonce);
    followRoleOpening(groupId, clientNonce);
    const echo = (change: (thread: ThreadSnapshot) => ThreadSnapshot) => {
      const accepted = acceptedSnapshot.current;
      if (accepted && current.current === groupId) commit(change(accepted));
    };
    setSending(true);
    setActionError(null);
    try {
      echo((thread) =>
        addPendingUserMessage(thread, { clientNonce, text, files: pendingMessageFiles(picked), createdAt: new Date().toISOString() }),
      );
      jumpToLatest();
      const artifactIds = await attachments.uploadMessageAttachments(picked, { groupId });
      await answering.current;
      await sendThreadMessage(
        rpc.threads.send,
        {
          groupId,
          clientNonce,
          text,
          artifactIds,
          ...(composer.selection ? { recruitingContext: { selection: composer.selection } } : {}),
          uiLocale: i18n.locale || undefined,
          timeZone: localTimezone(),
        },
        { keepTrying: () => current.current === groupId },
      );
      settleComposerDraftSubmission(draftKey, submission, true);
      for (const item of picked) attachments.removeAttachment(item);
      if (editRevision.current === revision) clear();
    } catch (err) {
      settleComposerDraftSubmission(draftKey, submission, false);
      echo((thread) => removePendingUserMessage(thread, clientNonce));
      setActionError(errorText(err, t`Could not send`));
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      aria-label={title}
      data-docked-conversation={docked ? "" : undefined}
      data-stacked-conversation-panel={docked ? undefined : ""}
      className={
        docked
          ? "flex w-96 shrink-0 flex-col border-e border-border bg-background"
          : "fixed inset-y-0 end-0 z-50 flex w-full max-w-xl flex-col border-s border-border bg-background shadow-2xl animate-in slide-in-from-right duration-200"
      }
    >
      <header
        className={cn(
          "flex items-center gap-2 border-b border-border px-3",
          docked ? "min-h-16" : "min-h-14",
        )}
      >
        {docked ? null : (
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeft aria-hidden="true" />
            <Trans>Back</Trans>
          </Button>
        )}
        <div className={docked ? "min-w-0 flex-1 px-1" : "min-w-0 flex-1"}>
          <h2 className="truncate text-sm font-semibold leading-snug" title={title} dir="auto">
            {title}
          </h2>
          {subtitle ? (
            <p className="truncate text-xs leading-snug text-muted-foreground">{subtitle}</p>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Open full conversation`}
          onClick={onOpenFull}
        >
          <Maximize2 />
        </Button>
      </header>
      <div className="relative flex min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={(event) => {
            const nearEnd = transcriptIsNearEnd(event.currentTarget);
            following.current = nearEnd;
            setAtEnd(nearEnd);
          }}
          className="rk-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4"
        >
          {shown === null && !error ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Loading…</Trans>
            </p>
          ) : null}
          {shown?.length === 0 && !sending && groupId.startsWith("recruiting-global-") ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Ask Kruit about any of your roles here, or paste another job description to open a new one.</Trans>
            </p>
          ) : null}
          {shown?.map((message) => (
            <div
              key={message.id}
              data-message-id={message.id}
              className={message.id === anchor ? "rounded-xl ring-2 ring-ring" : undefined}
            >
              <MessageView
                artifactTarget={{ groupId }}
                message={message}
                canAnswer={answerable.includes(message.id)}
                onAnswer={async (target, answer: AskAnswer, username?: string) => {
                  setAnswerInFlight(true);
                  const answered = rpc.threads.answer({
                    groupId,
                    runId: target.runId ?? "",
                    messageId: target.id,
                    answer,
                    ...(username ? { username } : {}),
                  });
                  answering.current = answered.catch(noop);
                  await answered.catch((err: unknown) => {
                    setAnswerInFlight(false);
                    throw err;
                  });
                  jumpToLatest();
                }}
                onOpenBot={noop}
                onOpenPeerMessages={noop}
                memberName={botName}
                peerBot={(botId) => {
                  const bot = bots.find((item) => item.id === botId);
                  return bot ? { name: bot.name, color: bot.color } : undefined;
                }}
                onRefresh={async () => {
                  await load();
                }}
                onBotChanged={asyncNoop}
                onAddRoutine={noop}
                voiceReady={false}
                speaking={false}
                onSpeak={noop}
                onOpenComputer={noop}
                showToolActivity={false}
              />
            </div>
          ))}
          {workingLabel && !focused ? (
            <LoadingState
              label={workingLabel}
              indicator={
                <span aria-hidden>
                  <Shimmer>{workingLabel}</Shimmer>
                </span>
              }
            />
          ) : null}
        </div>
        <button
          type="button"
          aria-label={t`Jump to latest`}
          aria-hidden={atEnd}
          tabIndex={atEnd ? -1 : 0}
          onClick={jumpToLatest}
          className={cn(
            "absolute bottom-4 left-1/2 z-20 grid size-9 -translate-x-1/2 place-items-center rounded-full border border-border bg-muted/95 text-foreground/75 shadow-md",
            atEnd && "pointer-events-none opacity-0",
          )}
        >
          <ArrowDown size={17} aria-hidden="true" />
        </button>
      </div>
      {error ? (
        <p role="alert" className="px-4 pb-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {picked.length > 0 ? (
        <ul className="flex flex-wrap gap-2 px-3 pt-2">
          {picked.map((item) => (
            <li key={item.id} className="flex max-w-full items-center gap-1 rounded-md bg-muted px-2 text-sm">
              <span className="truncate">{item.file.name}</span>
              <button type="button" aria-label={t`Remove ${item.file.name}`} disabled={sending}
                className="p-2" onClick={() => attachments.removeAttachment(item)}>
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <SkippedAttachmentChips items={attachments.attachmentNotice} onRemove={attachments.removeSkippedAttachment} />
      {hint.button ? <div className="px-3 pb-2">{hint.button}</div> : null}
      <form
        className="flex items-end gap-2 border-t border-border p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <input ref={fileInput} className="hidden" type="file" multiple accept={ATTACHMENT_ACCEPT}
          onChange={(event) => {
            attachments.onAttachmentPick(event.currentTarget.files, groupId);
            event.currentTarget.value = "";
          }} />
        <Button type="button" variant="outline" size="icon" aria-label={t`Attach file`}
          disabled={sending} className="size-11 shrink-0" onClick={() => fileInput.current?.click()}>
          <Paperclip size={18} aria-hidden />
        </Button>
        <Textarea
          ref={input}
          value={draft}
          onChange={(event) => edit(event.target.value, event.target.selectionStart)}
          onKeyDown={(event) => {
            if (hint.handleKey(event)) return;
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
          aria-label={t`Message`}
          placeholder={hint.text ?? t`Message…`}
          className="max-h-40 min-h-10 flex-1 resize-none"
        />
        <Button type="submit" disabled={(!draft.trim() && !picked.length) || sending}>
          <Trans>Send</Trans>
        </Button>
      </form>
    </section>
  );
}

function nearestShownMessageId(
  around: readonly { id: string; seq: number }[] | null,
  shown: readonly { id: string; seq: number }[] | null,
  messageId: string,
): string | undefined {
  if (!shown?.length) return undefined;
  if (shown.some((message) => message.id === messageId)) return messageId;
  const seq = around?.find((message) => message.id === messageId)?.seq;
  if (seq === undefined) return undefined;
  return (shown.findLast((message) => message.seq <= seq) ?? shown[0])?.id;
}
