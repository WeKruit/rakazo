import type { AgentSkillSelection, RecruitingCandidateSelection } from "@rakazo/contracts";
import { pendingMessageFiles } from "../../shared/pending-attachments";
import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import type {
  AskAnswer,
  Bot,
  Me,
  MessageFeedbackDetail,
  MessageReaction,
  RecruitingCorrespondenceReference,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { ComposerMention } from "@rakazo/core";
import {
  addPendingUserMessage,
  attachmentsForThread,
  inferAttachmentMimeType,
  isXlsxFileName,
  pendingUserMessageId,
  removePendingUserMessage,
  resolveComposerSendPlan,
  sendThreadMessage,
} from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useRef } from "react";
import type { NavigateFunction } from "react-router-dom";
import { requestBrowserNotificationPermission } from "../../shared/browser-notifications";
import { newClientId } from "../../shared/client-id";
import { localTimezone } from "../../shared/local-timezone";
import {
  createAttachmentUploads,
  revokePendingAttachmentPreviews,
} from "../../shared/pending-attachments";
import type { Panel } from "../../shared/right-panel-state";
import { rpc, selectedSpaceId } from "../../shared/rpc";
import { applyThreadSendReceipt } from "../../shared/thread-events";
import { turnTimer } from "../../shared/turn-timing";
import { errorText } from "../../shared/user-error";
import type { ComposerHandle, PendingAttachment } from "./Composer";
import type { StackPick } from "../../shared/components/QuestionStack";
import type { RecruitingChatContact } from "./recruiting-chat-context";
import { recruitingChatContext } from "./recruiting-chat-context";
import type { SkippedAttachment } from "./skipped-attachments";

/** How long a sent message may wait for its durable event before the thread is re-read. */
const SEND_ECHO_GRACE_MS = 3_000;

export function attachmentUploadKey(attachment: Pick<PendingAttachment, "id" | "threadKey">) {
  return `${attachment.threadKey}:${attachment.id}`;
}

export function useShellMessages({
  followRoleOpening,
  navigate,
  loadOlderMessagesRef,
  jumpGeneration,
  setScrollRequest,
  activeGroupId,
  pendingGroupCreations,
  jumpToMessageRef,
  activeBotId,
  snapshotRef,
  validatedThreadEpoch,
  historyEpoch,
  refreshGroupThreadRef,
  refreshThreadRef,
  setSendError,
  pendingAttachments,
  setPendingAttachments,
  setAttachmentNotice,
  fileInputRef,
  sending,
  composerRef,
  botsRefreshUser,
  selectedCorrespondence,
  chatRoleTitle,
  selectedContact,
  currentRecruitingCacheScope,
  selectedSchedulingPlan,
  knownThreadId,
  currentCorrespondenceScope,
  discussionScope,
  botsRef,
  flushPendingBrowserNotifications,
  sendingRef,
  setSending,
  updateSnapshot,
  activeReplyTarget,
  activeReplyQuote,
  focusPromptBotIdRef,
  cancelFocusPrompt,
  clearReply,
  bootstrapMe,
  terminalRunReceipts,
  refreshBots,
}: {
  followRoleOpening: (groupId: string, nonce: string) => void;
  navigate: NavigateFunction;
  loadOlderMessagesRef: RefObject<() => Promise<void>>;
  jumpGeneration: RefObject<number>;
  setScrollRequest: Dispatch<SetStateAction<{ messageId: string; nonce: number } | null>>;
  activeGroupId: RefObject<string | undefined>;
  pendingGroupCreations: RefObject<Map<string, Promise<unknown>>>;
  jumpToMessageRef: RefObject<
    (target: { botId?: string; groupId?: string; messageId: string }) => Promise<void>
  >;
  activeBotId: RefObject<string | undefined>;
  snapshotRef: RefObject<ThreadSnapshot | null>;
  validatedThreadEpoch: RefObject<number | null>;
  historyEpoch: RefObject<number>;
  refreshGroupThreadRef: RefObject<
    (id: string, signal?: AbortSignal, opening?: boolean) => Promise<ThreadSnapshot>
  >;
  refreshThreadRef: RefObject<
    (id: string, signal?: AbortSignal, opening?: boolean) => Promise<ThreadSnapshot>
  >;
  setSendError: Dispatch<SetStateAction<string | null>>;
  pendingAttachments: PendingAttachment[];
  setPendingAttachments: Dispatch<SetStateAction<PendingAttachment[]>>;
  setAttachmentNotice: Dispatch<SetStateAction<SkippedAttachment[]>>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  sending: boolean;
  composerRef: RefObject<ComposerHandle | null>;
  botsRefreshUser: RefObject<{ id: string | undefined }>;
  selectedCorrespondence: { scope: object; reference: RecruitingCorrespondenceReference } | null;
  chatRoleTitle: string | undefined;
  selectedContact: { scope: string | undefined; contact: RecruitingChatContact } | null;
  currentRecruitingCacheScope: RefObject<string | undefined>;
  selectedSchedulingPlan: {
    scope: string | undefined;
    threadId: string;
    emailId: string;
    id: string;
  } | null;
  knownThreadId: string | undefined;
  currentCorrespondenceScope: RefObject<object>;
  discussionScope: RefObject<{
    composerRef: RefObject<ComposerHandle | null>;
    panel: Panel;
    workspaceCandidates: boolean;
    active: boolean;
    candidateFeedbackRecipients: { id: string; name: string }[] | undefined;
  }>;
  botsRef: RefObject<Bot[]>;
  flushPendingBrowserNotifications: () => void;
  sendingRef: RefObject<boolean>;
  setSending: Dispatch<SetStateAction<boolean>>;
  updateSnapshot: (update: (prev: ThreadSnapshot | null) => ThreadSnapshot | null) => void;
  activeReplyTarget: ThreadMessage | null;
  activeReplyQuote: string | null;
  focusPromptBotIdRef: RefObject<string | null>;
  cancelFocusPrompt: () => void;
  clearReply: () => void;
  bootstrapMe: Me | null | undefined;
  terminalRunReceipts: RefObject<Set<string>>;
  refreshBots: (includeArchived?: boolean, replaceBotOrder?: boolean) => Promise<void>;
}) {
  const { t } = useLingui();
  const mounted = useRef(false);
  const echoTimers = useRef(new Set<number>());
  // A card answer still on its way. A message typed right after the click goes after it, so the
  // card is answered by the click and the message stays a new request.
  const answering = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const timer of echoTimers.current) window.clearTimeout(timer);
      echoTimers.current.clear();
    };
  }, []);
  const openBot = useCallback((id: string) => navigate(`/app/${id}`), [navigate]);
  const loadOlder = useCallback(() => loadOlderMessagesRef.current(), []);
  const jumpToReplyMessage = useCallback((messageId: string) => {
    const existing = document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (existing) {
      // Cancel any in-flight around-fetch so it cannot overwrite this scroll.
      jumpGeneration.current += 1;
      setScrollRequest({ messageId, nonce: jumpGeneration.current });
      return;
    }
    const groupId = activeGroupId.current;
    if (groupId) {
      void jumpToMessageRef.current({ groupId, messageId }).catch(() => undefined);
      return;
    }
    const botId = activeBotId.current;
    if (botId) void jumpToMessageRef.current({ botId, messageId }).catch(() => undefined);
  }, []);
  const answerMessage = useCallback(
    async (
      message: ThreadMessage,
      text: AskAnswer,
      username?: string,
      together?: readonly StackPick[],
      selection?: RecruitingCandidateSelection,
    ) => {
      const botId = activeBotId.current;
      const groupId = activeGroupId.current;
      if (!botId && !groupId) return;
      const current = snapshotRef.current;
      if (
        validatedThreadEpoch.current !== historyEpoch.current ||
        !current ||
        current.threadId !== message.threadId ||
        (groupId ? current.groupId !== groupId : current.botId !== botId) ||
        !current.messages.some((item) => item.id === message.id && item.runId === message.runId)
      )
        return;
      const answered = rpc.threads.answer({
        ...(groupId ? { groupId } : { botId: botId! }),
        runId: message.runId ?? "",
        messageId: message.id,
        answer: text,
        ...(selection ? { selection } : {}),
        ...(username ? { username } : {}),
        ...(together?.length
          ? {
              together: together.map((pick) => ({
                runId: pick.message.runId ?? "",
                messageId: pick.message.id,
                answer: pick.answer,
              })),
            }
          : {}),
      });
      answering.current = answered.catch(() => undefined);
      // The server decides what the press does; its events update the card and the run.
      await answered;
    },
    [],
  );
  const reactToMessage = useCallback(
    async (
      message: ThreadMessage,
      reaction: MessageReaction,
      options: { clientNonce?: string; feedback?: MessageFeedbackDetail } = {},
    ) => {
      const botId = activeBotId.current;
      const groupId = activeGroupId.current;
      if (!botId && !groupId) return;
      try {
        await rpc.threads.react({
          ...(groupId ? { groupId } : { botId: botId! }),
          messageId: message.id,
          reaction,
          clientNonce: options.clientNonce ?? newClientId(),
          ...(options.feedback ? { feedback: options.feedback } : {}),
        });
      } catch (error) {
        const stillHere = groupId
          ? activeGroupId.current === groupId
          : activeBotId.current === botId;
        if (!stillHere) return;
        setSendError(errorText(error, t`Could not update reaction`));
      }
    },
    [t],
  );
  const attachmentUploads = useRef(
    createAttachmentUploads(async (file, contentBase64, target, options) => {
      const mimeType = inferAttachmentMimeType(file.name, file.type);
      if (!mimeType)
        throw new Error(
          isXlsxFileName(file.name)
            ? t`XLSX is not supported yet. Save as CSV and upload again.`
            : t`Unsupported file type: ${file.name}`,
        );
      const artifact = await rpc.artifacts.create({
        ...target,
        name: file.name,
        mimeType,
        contentBase64,
        ...(options?.clientNonce ? { clientNonce: options.clientNonce } : {}),
      });
      return artifact.id;
    }),
  );
  const onAttachmentPick = useCallback(
    (files: FileList | null, threadKey = activeGroupId.current ?? activeBotId.current) => {
      if (!threadKey || !files?.length) return false;
      const existing = attachmentsForThread(pendingAttachments, threadKey);
      const next: PendingAttachment[] = [];
      const skipped: SkippedAttachment[] = [];
      const skip = (file: File, reason: string) =>
        skipped.push({ id: crypto.randomUUID(), name: file.name, reason });
      const maxMegabytes = ATTACHMENT_MAX_BYTES / 1024 / 1024;
      for (const file of Array.from(files)) {
        const mimeType = inferAttachmentMimeType(file.name, file.type);
        if (!mimeType) {
          skip(file, isXlsxFileName(file.name) ? t`Save as CSV` : t`Unsupported format`);
          continue;
        }
        if (file.size > ATTACHMENT_MAX_BYTES) {
          skip(file, t`Over ${maxMegabytes} MB`);
          continue;
        }
        if (existing.length + next.length >= ATTACHMENT_MAX_COUNT) {
          skip(file, t`Max ${ATTACHMENT_MAX_COUNT} files`);
          continue;
        }
        next.push({
          id: newClientId(),
          threadKey,
          file,
          previewUrl: mimeType.startsWith("image/") ? URL.createObjectURL(file) : undefined,
        });
      }
      if (next.length) setPendingAttachments((current) => [...current, ...next]);
      for (const item of next)
        attachmentUploads.current.start(attachmentUploadKey(item), item.file);
      setAttachmentNotice(skipped);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return next.length > 0;
    },
    [pendingAttachments, t],
  );
  const removeAttachment = useCallback((attachment: PendingAttachment) => {
    attachmentUploads.current.discard(attachmentUploadKey(attachment));
    revokePendingAttachmentPreviews([attachment]);
    setPendingAttachments((current) =>
      current.filter(
        (item) => item.id !== attachment.id || item.threadKey !== attachment.threadKey,
      ),
    );
  }, []);
  const uploadMessageAttachments = (items: PendingAttachment[], target: { groupId: string } | { botId: string }) =>
    Promise.all(items.map((item) => attachmentUploads.current.resolveOne(
      { id: attachmentUploadKey(item), file: item.file }, target, { clientNonce: item.id },
    )));
  const sendMessage = useCallback(
    async (
      text: string,
      mentions: ComposerMention[],
      clientNonce: string,
      retry = false,
      // A page button's request carries none of the files waiting in the composer.
      options: { attachments?: false; selection?: RecruitingCandidateSelection; skillSelection?: AgentSkillSelection } = {},
    ) => {
      const initialBotTarget = activeBotId.current;
      const initialGroupTarget = activeGroupId.current;
      if ((!initialBotTarget && !initialGroupTarget) || sending) return false;
      const originThreadKey = initialGroupTarget ?? initialBotTarget;
      const attachments =
        retry || options.attachments === false
          ? []
          : attachmentsForThread(pendingAttachments, originThreadKey);
      const plan = resolveComposerSendPlan({
        text,
        mentions,
        hasAttachments: attachments.length > 0,
      });
      if (plan.isNoOp) return false;
      const reroutedToGroup = Boolean(
        plan.rerouteGroupId && plan.rerouteGroupId !== initialGroupTarget,
      );
      if (reroutedToGroup && options.selection) return false;
      const groupTarget = plan.rerouteGroupId ?? initialGroupTarget;
      const botTarget = reroutedToGroup ? undefined : initialBotTarget;
      const submittedComposer = composerRef;
      const submittedUser = botsRefreshUser.current;
      const selectedEmail = options.selection ? undefined : selectedCorrespondence;
      const recruitingContext =
        retry || reroutedToGroup
          ? undefined
          : options.selection ? { selection: options.selection } : recruitingChatContext(
              chatRoleTitle,
              selectedContact?.scope === currentRecruitingCacheScope.current
                ? selectedContact?.contact
                : undefined,
              selectedSchedulingPlan &&
                selectedSchedulingPlan.scope === currentRecruitingCacheScope.current &&
                selectedSchedulingPlan.threadId === knownThreadId
                ? selectedSchedulingPlan.id
                : undefined,
            );
      const correspondenceReference =
        !retry &&
        !reroutedToGroup &&
        selectedEmail?.scope === currentCorrespondenceScope.current &&
        discussionScope.current.active
          ? selectedEmail.reference
          : undefined;
      if (
        plan.shouldSend &&
        (groupTarget || botsRef.current.find((bot) => bot.id === botTarget)?.notifyOnFinish)
      ) {
        const permissionRequest = requestBrowserNotificationPermission();
        if (permissionRequest) void permissionRequest.then(flushPendingBrowserNotifications);
      }
      if (plan.shouldSend && groupTarget === initialGroupTarget && groupTarget) followRoleOpening(groupTarget, clientNonce);
      const trimmed = plan.trimmed;
      sendingRef.current = true;
      setSending(true);
      setSendError(null);
      // Echo the message right away; the durable message.created event replaces it.
      const echoed = plan.shouldSend && !reroutedToGroup && Boolean(trimmed || attachments.length);
      if (echoed) {
        turnTimer.submit(clientNonce);
        updateSnapshot(
          (current) =>
            current &&
            addPendingUserMessage(current, {
              clientNonce,
              text: trimmed,
              files: pendingMessageFiles(attachments),
              createdAt: new Date().toISOString(),
              replyToMessageId: retry ? undefined : activeReplyTarget?.id,
              replyQuote: retry ? undefined : (activeReplyQuote ?? undefined),
            }),
        );
        requestAnimationFrame(() => turnTimer.echoed(clientNonce));
      }
      const withdrawEcho = () => {
        if (!echoed) return;
        turnTimer.failed(clientNonce);
        updateSnapshot((current) => current && removePendingUserMessage(current, clientNonce));
      };
      const dropDelayedSetup = () => {
        // Only after successful engagement so a failed upload/send keeps the setup card.
        if (initialBotTarget && focusPromptBotIdRef.current === initialBotTarget) {
          cancelFocusPrompt();
        }
      };
      // Keep the draft cleared once any part of the submission is confirmed accepted.
      let accepted = false;
      try {
        if (plan.shouldRunRoutines) {
          // Settle every run first so one that was accepted is never repeated.
          const runs = await Promise.allSettled(
            plan.routineIds.map((routineId) =>
              rpc.routines.testRun({
                routineId,
                clientNonce: `routine-mention:${clientNonce}:${routineId}`,
              }),
            ),
          );
          accepted = runs.some((run) => run.status === "fulfilled");
          for (const run of runs) if (run.status === "rejected") throw run.reason;
        }
        if (!plan.shouldSend) {
          dropDelayedSetup();
          clearReply();
          revokePendingAttachmentPreviews(attachments);
          setPendingAttachments((current) =>
            current.filter((attachment) => attachment.threadKey !== originThreadKey),
          );
          setAttachmentNotice([]);
          if (reroutedToGroup && groupTarget) {
            navigate(`/app/g/${groupTarget}`);
            return true;
          }
          if (groupTarget && activeGroupId.current === groupTarget) {
            await refreshGroupThreadRef.current(groupTarget);
          } else if (botTarget && activeBotId.current === botTarget) {
            await refreshThreadRef.current(botTarget);
          }
          return true;
        }
        // Files were read when picked; upload them together instead of one by one.
        const artifactIds = await attachmentUploads.current.resolve(
          attachments.map((pending) => ({ id: attachmentUploadKey(pending), file: pending.file })),
          groupTarget ? { groupId: groupTarget } : { botId: botTarget! },
        );
        const stillSubmitted = () =>
          discussionScope.current.active &&
          (selectedSpaceId() ?? bootstrapMe?.spaceId) === bootstrapMe?.spaceId &&
          botsRefreshUser.current === submittedUser &&
          discussionScope.current.composerRef === submittedComposer &&
          (!correspondenceReference || currentCorrespondenceScope.current === selectedEmail?.scope);
        await answering.current;
        if (!stillSubmitted()) {
          withdrawEcho();
          return false;
        }
        // A role opened from its proxy takes messages once the server has created it.
        if (groupTarget) await pendingGroupCreations.current.get(groupTarget);
        const quoted = !retry && !reroutedToGroup;
        // A network failure retries the same send (same nonce) before the draft comes back.
        const sent = await sendThreadMessage(
          rpc.threads.send,
          {
            ...(groupTarget ? { groupId: groupTarget } : { botId: botTarget! }),
            clientNonce,
            text: trimmed,
            uiLocale: i18n.locale || undefined,
            timeZone: localTimezone(),
            correspondenceReference,
            recruitingContext,
            skillSelection: options.skillSelection,
            mentions: plan.mentionPayload,
            connectorNames: plan.connectorNames,
            artifactIds,
            replyToMessageId: quoted ? activeReplyTarget?.id : undefined,
            replyQuote: quoted ? (activeReplyQuote ?? undefined) : undefined,
          },
          { keepTrying: stillSubmitted },
        );
        accepted = true;
        if (echoed) turnTimer.accepted(clientNonce, sent.runId);
        const { runId } = sent;
        if (!groupTarget && botTarget && activeBotId.current === botTarget && runId) {
          updateSnapshot((current) =>
            applyThreadSendReceipt(
              current,
              { botId: botTarget, runId },
              terminalRunReceipts.current,
            ),
          );
        }
        dropDelayedSetup();
        if (!retry) {
          clearReply();
          revokePendingAttachmentPreviews(attachments);
          setPendingAttachments((current) =>
            current.filter((attachment) => attachment.threadKey !== originThreadKey),
          );
        }
        if (reroutedToGroup && groupTarget) {
          // The group's sidebar row changes too; the open thread's events cannot say so.
          void refreshBots().catch(() => undefined);
          navigate(`/app/g/${groupTarget}`);
          return true;
        }
        if (groupTarget && activeGroupId.current === groupTarget) setAttachmentNotice([]);
        if (botTarget && activeBotId.current === botTarget) setAttachmentNotice([]);
        // The receipt and the event stream carry the rest. Read only if no event or echo
        // arrived in time (stream down), or the message carried no text to echo.
        if (!mounted.current) return true;
        const echoTimer = window.setTimeout(() => {
          echoTimers.current.delete(echoTimer);
          const current = snapshotRef.current;
          const stillEchoed = current?.messages.some(
            (message) => message.id === pendingUserMessageId(clientNonce),
          );
          if (!echoed || !stillEchoed) return;
          if (groupTarget && activeGroupId.current === groupTarget)
            void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
          else if (botTarget && activeBotId.current === botTarget)
            void refreshThreadRef.current(botTarget).catch(() => undefined);
        }, SEND_ECHO_GRACE_MS);
        echoTimers.current.add(echoTimer);
        return true;
      } catch (error) {
        if (!accepted) withdrawEcho();
        if (reroutedToGroup && groupTarget) {
          setSendError(errorText(error, t`Failed to send message`));
        } else if (groupTarget && activeGroupId.current === groupTarget) {
          setSendError(errorText(error, t`Failed to send message`));
        } else if (botTarget && activeBotId.current === botTarget) {
          setSendError(errorText(error, t`Failed to send message`));
        }
        return accepted;
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      activeReplyTarget?.id,
      activeReplyQuote,
      clearReply,
      composerRef,
      bootstrapMe?.spaceId,
      flushPendingBrowserNotifications,
      followRoleOpening,
      navigate,
      pendingAttachments,
      sending,
      selectedCorrespondence,
      selectedSchedulingPlan,
      knownThreadId,
      selectedContact,
      chatRoleTitle,
      t,
    ],
  );

  return {
    openBot,
    loadOlder,
    jumpToReplyMessage,
    answerMessage,
    reactToMessage,
    attachmentUploads,
    uploadMessageAttachments,
    onAttachmentPick,
    removeAttachment,
    sendMessage,
  };
}
