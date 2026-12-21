import type { RecruitingCandidateSelection } from "@rakazo/contracts";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown, LinkifiedText } from "@rakazo/chat-ui/web-lazy";
import type {
  AskAnswer,
  MessageFeedbackDetail,
  MessageReaction,
  ThreadMessage,
} from "@rakazo/contracts";
import { MESSAGE_REACTIONS } from "@rakazo/contracts";
import {
  isPendingUserMessage,
  isToolActivityBlock,
  specialistWorkLabel,
  vendorNeutralServiceName,
} from "@rakazo/core";
import { BotAvatar, Button, buttonVariants, cn, resolvePersonaColorDef } from "@rakazo/ui-web";
import { Copy, Forward, MoreHorizontal, Reply, Smile } from "lucide-react";
import { memo, useContext, useMemo, useState } from "react";
import {
  AskPanelContext,
  AskSuggestionContext,
  RoleFeedbackContext,
} from "../../shared/components/ask-panel";
import { DeferredMenu, DeferredPopover } from "../../shared/components/DeferredPopover";
import { lazyPanel } from "../../shared/components/ErrorBoundary";
import { newClientId } from "../../shared/client-id";
import { withFeatureMessages } from "../../shared/i18n";

const ArtifactFileCard = lazyPanel(() =>
  import("../../shared/components/ArtifactFileCard").then((m) => m.ArtifactFileCard),
);
const PublishedRound = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/CalibrationRound")).then(
    (m) => m.CalibrationRoundCard,
  ),
);
const AskCard = lazyPanel(() =>
  withFeatureMessages(() => import("../../shared/components/AskCard")).then((m) => m.AskCard),
);
const EmailPreview = lazyPanel(() =>
  withFeatureMessages(() => import("../../shared/components/EmailPreview")).then((m) => m.EmailPreview),
);

import { CollaborationMarker } from "../../shared/components/ai/CollaborationMarker";
import { CandidateSubsetReport } from "../recruiting/CandidateSubsetReport";
import { InterviewOutcomeCard } from "../recruiting/InterviewOutcome";
import { ReplyFeedbackForm } from "./ReplyFeedbackForm";

const CloudAgentCard = lazyPanel(() =>
  import("../../shared/components/CloudAgentCard").then((m) => m.CloudAgentCard),
);

import { MessageHoverMetadata } from "../../shared/components/MessageHoverMetadata";
import { LIVE_TOOL_STEP_WINDOW } from "../../shared/components/tool-activity-window";

const StandaloneToolActivity = lazyPanel(() =>
  import("../../shared/components/ToolActivityDisclosure").then((m) => m.StandaloneToolActivity),
);
const ToolActivityDisclosure = lazyPanel(() =>
  import("../../shared/components/ToolActivityDisclosure").then((m) => m.ToolActivityDisclosure),
);
const ToolOnlyNarration = lazyPanel(() =>
  import("../../shared/components/ToolActivityDisclosure").then((m) => m.ToolOnlyNarration),
);
const ToolSteps = lazyPanel(() =>
  import("../../shared/components/ToolActivityDisclosure").then((m) => m.ToolSteps),
);
const ThinkingClock = lazyPanel(() =>
  import("../../shared/components/ToolActivityDisclosure").then((m) => m.ThinkingClock),
);

const SkillDraftCard = lazyPanel(() =>
  import("../../shared/components/teach/SkillDraftCard").then((m) => m.SkillDraftCard),
);

import type { ArtifactTarget } from "../../shared/artifact-open";
import { copyableMessageText, previewMessageText } from "../../shared/message-text";
import { messageProviderLabel } from "../../shared/messaging";
import {
  isThinkingClockBlock,
  isToolOnlyNarration,
  renderableMessageBlocks,
  shouldRenderToolCard,
} from "../../shared/tool-activity-view";
import { ReplyLine } from "./chat-context";
import { useHandoffSource, useRoleAttention } from "./handoff-source";

const AppConnectCard = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.AppConnectCard),
);
const ArtifactImage = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.ArtifactImage),
);
const ChartBlockView = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.ChartBlockView),
);
const ChoiceCard = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.ChoiceCard),
);
const McpApprovalCard = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.McpApprovalCard),
);
const PollCard = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.PollCard),
);
const CanvasCard = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.CanvasCard),
);
const ViewBlockView = lazyPanel(() =>
  withFeatureMessages(() => import("./message-cards")).then((m) => m.ViewBlockView),
);

const FALLBACK_BOT_COLOR = "#85858A";
/** A reaction; sent again with the same nonce, it adds what went wrong to a rating. */
export type ReactToMessage = (
  message: ThreadMessage,
  reaction: MessageReaction,
  options?: { clientNonce?: string; feedback?: MessageFeedbackDetail },
) => Promise<void>;
export const MessageHoverActions = memo(function MessageHoverActions({
  message,
  side,
  below = false,
  canReact,
  onReply,
  onReact,
}: {
  message: ThreadMessage;
  side: "start" | "end";
  below?: boolean;
  /** Only the latest assistant reply offers reactions (reactionTargetId). */
  canReact: boolean;
  onReply: (message: ThreadMessage) => void;
  onReact: ReactToMessage;
}) {
  const { t } = useLingui();
  const [moreOpen, setMoreOpen] = useState(false);
  const [reactionsOpen, setReactionsOpen] = useState(false);
  // The 👎 already sent, whose reasons the open form adds to.
  const [ratingNonce, setRatingNonce] = useState<string | null>(null);
  const closeReactions = (open: boolean) => {
    setReactionsOpen(open);
    if (!open) setRatingNonce(null);
  };

  // Streaming progress bubbles keep hover free for selection / stop clicks; a local echo
  // has no server id to reply to or react to until its send is confirmed.
  if (message.id.startsWith("progress:") || isPendingUserMessage(message)) return null;

  function copyMessage() {
    const text = copyableMessageText(message);
    if (!text || !navigator.clipboard) return;
    void navigator.clipboard.writeText(text).catch(() => undefined);
  }

  const iconButtonClass =
    "grid h-7 w-7 place-items-center text-muted-foreground transition-colors hover:text-foreground";

  return (
    <MessageHoverMetadata pinned={moreOpen || reactionsOpen} side={side} below={below}>
      <div data-testid="message-hover-actions" className="flex items-center gap-0.5">
        {canReact ? (
          <DeferredPopover
            open={reactionsOpen}
            onOpenChange={closeReactions}
            trigger={<Smile size={15} strokeWidth={1.7} />}
            triggerProps={{
              "aria-label": t`React`,
              className: cn(
                iconButtonClass,
                "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
              ),
            }}
            align={side === "end" ? "start" : "end"}
            className="w-auto flex-row gap-0 rounded-2xl p-1.5"
            label={t`Reactions`}
          >
            {ratingNonce ? (
              <ReplyFeedbackForm
                onSkip={() => closeReactions(false)}
                onSubmit={(feedback) => {
                  void onReact(message, "👎", { clientNonce: ratingNonce, feedback });
                  closeReactions(false);
                }}
              />
            ) : (
              MESSAGE_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  aria-label={emoji}
                  className="grid h-11 w-11 place-items-center rounded-xl text-2xl hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => {
                    if (emoji !== "👎") {
                      closeReactions(false);
                      void onReact(message, emoji);
                      return;
                    }
                    const clientNonce = newClientId();
                    setRatingNonce(clientNonce);
                    void onReact(message, emoji, { clientNonce });
                  }}
                >
                  {emoji}
                </button>
              ))
            )}
          </DeferredPopover>
        ) : null}
        <button
          type="button"
          aria-label={t`Reply`}
          onClick={() => onReply(message)}
          className={cn(
            iconButtonClass,
            "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
          )}
        >
          <Reply size={15} strokeWidth={1.7} />
        </button>
        <DeferredMenu
          open={moreOpen}
          onOpenChange={setMoreOpen}
          trigger={<MoreHorizontal size={15} strokeWidth={1.7} />}
          triggerProps={{
            "aria-label": t`More`,
            className: cn(
              iconButtonClass,
              "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
            ),
          }}
          align={side === "end" ? "start" : "end"}
          items={[
            {
              id: "reply",
              label: t`Reply`,
              icon: <Reply size={14} strokeWidth={1.7} />,
              onSelect: () => onReply(message),
            },
            {
              id: "copy",
              label: t`Copy`,
              icon: <Copy size={14} strokeWidth={1.7} />,
              onSelect: copyMessage,
            },
          ]}
        />
      </div>
    </MessageHoverMetadata>
  );
});

export const MessageView = memo(function MessageView({
  artifactTarget,
  canAnswer,
  message,
  onAnswer,
  onOpenBot,
  onOpenPeerMessages,
  speakerName,
  memberName,
  peerBot,
  replyParent,
  onJumpToMessage,
  onRefresh,
  onBotChanged,
  onAddRoutine,
  voiceReady,
  speaking,
  onSpeak,
  onOpenComputer,
  showToolActivity,
  onContinue,
}: {
  artifactTarget: ArtifactTarget;
  canAnswer: boolean;
  message: ThreadMessage;
  onAnswer: (message: ThreadMessage, text: AskAnswer, username?: string, together?: undefined, selection?: RecruitingCandidateSelection, mode?: "single") => Promise<void>;
  onOpenBot: (botId: string) => void;
  onOpenPeerMessages: (peer: { peerBotId: string; peerBotName: string }) => void;
  speakerName?: string;
  memberName?: (botId: string | undefined) => string | undefined;
  peerBot: (botId: string) => { name?: string; color: string; status?: string } | undefined;
  replyParent?: ThreadMessage;
  onJumpToMessage?: (messageId: string) => void;
  onRefresh: () => Promise<void>;
  onBotChanged: () => Promise<void>;
  onAddRoutine: (name: string, prompt: string) => void;
  voiceReady: boolean;
  speaking: boolean;
  onSpeak: (message: ThreadMessage) => void;
  onOpenComputer: (botId?: string) => void;
  showToolActivity: boolean;
  /** Only on the newest message: continues work a stop ended. */
  onContinue?: () => void;
}) {
  const { t } = useLingui();
  const handoffSource = useHandoffSource();
  const askPanel = useContext(AskPanelContext);
  const sendRoleFeedback = useContext(RoleFeedbackContext);
  const askSuggestion = useContext(AskSuggestionContext);
  const isNarration =
    message.role === "bot" &&
    message.blocks.length > 0 &&
    message.blocks.every(
      (block) =>
        (block.kind === "text" && !block.recruitingRoundList?.roundId) ||
        block.kind === "progress" ||
        block.kind === "steps",
    );
  const isLive = message.id.startsWith("progress:");
  const quoteMessageId = message.id.includes(":") ? undefined : message.id;
  const visibleNarrationBlocks = renderableMessageBlocks(message.blocks, showToolActivity);

  const replyBotId = message.replyPreview?.botId ?? replyParent?.botId;
  const speakerBot = message.botId ? peerBot?.(message.botId) : undefined;
  const speakerColorDef = useMemo(
    () => resolvePersonaColorDef(message.botId ?? "bot", speakerBot?.color),
    [message.botId, speakerBot?.color],
  );
  const messageContext = (
    <>
      {message.role === "user" && message.forwardedFromKruit ? (
        <div className="mb-1 flex items-center justify-end gap-1.5 text-sm font-medium text-muted-foreground">
          <Forward aria-hidden="true" className="size-4" />
          <Trans>Forwarded from Kruit</Trans>
        </div>
      ) : null}
      {speakerName ? (
        <div
          className="mb-1.5 flex items-center gap-2 text-[13px] font-semibold tracking-tight"
          dir="auto"
          style={{ color: speakerColorDef.light }}
        >
          <BotAvatar
            color={speakerBot?.color ?? FALLBACK_BOT_COLOR}
            identity={message.botId}
            size={22}
          />
          {speakerName}
        </div>
      ) : null}
      <ReplyLine
        target={artifactTarget}
        message={message}
        fallbackText={replyParent ? previewMessageText(replyParent) : undefined}
        author={
          (message.replyPreview?.role ?? replyParent?.role) === "user"
            ? t`You`
            : showToolActivity
              ? ((replyBotId ? peerBot(replyBotId)?.name : undefined) ??
                memberName?.(replyBotId) ??
                t`Bot`)
              : "WeKruit"
        }
        onJump={onJumpToMessage}
      />
    </>
  );
  if (isNarration) {
    if (visibleNarrationBlocks.length === 0) return null;
    if (isToolOnlyNarration(message.blocks, showToolActivity)) {
      return (
        <>
          {messageContext}
          <ToolOnlyNarration blocks={visibleNarrationBlocks} live={isLive} />
        </>
      );
    }
    return (
      <>
        {messageContext}
        <div className="flex w-fit max-w-full justify-start [@media(hover:none)]:w-full">
          <div
            data-testid="message-bot-bubble"
            className="max-w-full space-y-2.5 rounded-[20px] bg-muted px-[18px] py-3 text-base leading-relaxed text-foreground"
            dir="auto"
          >
            {visibleNarrationBlocks.map((block, i) => {
              if (block.kind === "steps") {
                return (
                  <ToolActivityDisclosure
                    key={i}
                    live={isLive}
                    steps={block.steps}
                    durationMs={block.durationMs}
                  >
                    <ToolSteps
                      steps={block.steps}
                      currentIndex={isLive ? block.steps.length - 1 : undefined}
                      limit={isLive ? LIVE_TOOL_STEP_WINDOW : undefined}
                    />
                  </ToolActivityDisclosure>
                );
              }
              if (isThinkingClockBlock(block))
                return isLive ? <ThinkingClock key={i} since={block.thinkingSince} /> : null;
              if (block.kind === "text" || block.kind === "progress") {
                return (
                  <div
                    key={i}
                    data-quote-message-id={block.kind === "text" ? quoteMessageId : undefined}
                  >
                    <ChatMarkdown streaming={block.kind === "progress"}>{block.text}</ChatMarkdown>
                  </div>
                );
              }
              return null;
            })}
            {!isLive && voiceReady && message.blocks.some((block) => block.kind === "text") ? (
              <button
                type="button"
                aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
                onClick={() => onSpeak(message)}
                className="text-[12px] text-muted-foreground hover:text-foreground"
              >
                {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
              </button>
            ) : null}
          </div>
        </div>
      </>
    );
  }
  return (
    <>
      {messageContext}
      {visibleNarrationBlocks.map((block, i) => {
        if (block.kind === "steps" && shouldRenderToolCard(block, showToolActivity)) {
          return (
            <StandaloneToolActivity
              key={i}
              live={isLive}
              steps={block.steps}
              durationMs={block.durationMs}
            />
          );
        }
        if (isToolActivityBlock(block)) return null;
        if (block.kind === "handoff") {
          const from = memberName?.(block.fromBotId) ?? t`bot`;
          const to = memberName?.(block.toBotId) ?? t`bot`;
          return (
            <div
              key={i}
              className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
            >
              <span>
                ↪ {to} ← {from}
              </span>
              {showToolActivity ? <span>{block.text}</span> : null}
            </div>
          );
        }
        if (block.kind === "bot_message_received" && !showToolActivity) {
          // Work handed over from another conversation links back to where it was asked.
          const source = block.returnThreadId ? handoffSource(block.returnThreadId) : undefined;
          if (!source) return null;
          const peer = source.name;
          const label = t`Message from ${peer}`;
          return (
            <CollaborationMarker
              key={i}
              ariaLabel={label}
              color={peerBot(block.fromBotId)?.color ?? FALLBACK_BOT_COLOR}
              identity={block.fromBotId}
              label={label}
              href={`/app/g/${encodeURIComponent(source.groupId)}${
                block.returnToMessageId ? `?m=${encodeURIComponent(block.returnToMessageId)}` : ""
              }`}
            />
          );
        }
        if (block.kind === "bot_message_sent" || block.kind === "bot_message_received") {
          const sent = block.kind === "bot_message_sent";
          const peer = sent ? block.toBotName : block.fromBotName;
          const peerBotId = sent ? block.toBotId : block.fromBotId;
          const label = sent ? t`Messaged ${peer}` : t`Message from ${peer}`;
          return (
            <CollaborationMarker
              key={i}
              ariaLabel={label}
              color={peerBot(peerBotId)?.color ?? FALLBACK_BOT_COLOR}
              identity={peerBotId}
              label={label}
              onClick={() => onOpenPeerMessages({ peerBotId, peerBotName: peer })}
            />
          );
        }
        if (block.kind === "channel_message") {
          return (
            <div
              key={i}
              className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
            >
              <span>
                {messageProviderLabel(block.provider, block.transport)} · {block.fromLabel}:{" "}
                {block.text}
              </span>
            </div>
          );
        }
        if (block.kind === "meta") {
          return (
            <div
              key={i}
              className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
            >
              <span className="text-warning">◷</span>
              <span>{block.text}</span>
              {block.resume && onContinue ? (
                <button
                  type="button"
                  data-testid="stopped-continue"
                  onClick={onContinue}
                  className="font-medium text-foreground underline-offset-2 hover:underline"
                >
                  {t`Continue`}
                </button>
              ) : null}
            </div>
          );
        }
        if (block.kind === "progress") {
          return (
            <div
              key={i}
              className="flex w-fit max-w-full justify-start [@media(hover:none)]:w-full"
            >
              <div
                data-testid="message-bot-bubble"
                className="max-w-full rounded-[20px] bg-muted px-[18px] py-3 text-base leading-relaxed text-foreground"
                dir="auto"
              >
                <ChatMarkdown streaming>{block.text}</ChatMarkdown>
              </div>
            </div>
          );
        }
        if (block.kind === "subagent") {
          if (!showToolActivity) {
            const label = specialistWorkLabel(block.status);
            return (
              <CollaborationMarker
                key={i}
                ariaLabel={label}
                label={label}
                identity="specialist"
                color={FALLBACK_BOT_COLOR}
                status={block.status}
              />
            );
          }
          const running = block.status === "running";
          const failed = block.status === "failed";
          return (
            <div
              key={i}
              className="w-[min(420px,90%)] rounded-[18px] border border-border bg-muted px-[18px] py-4"
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-[15px] font-medium text-foreground" dir="auto">
                  {block.name}
                </span>
                <span
                  className={`rounded-full px-[11px] py-1 text-[13px] ${
                    failed
                      ? "bg-destructive/15 text-destructive"
                      : running
                        ? "bg-warning/15 text-warning"
                        : "bg-success/15 text-success"
                  }`}
                  style={{
                    animation: running ? "rkPulse 1.2s ease-in-out infinite" : undefined,
                  }}
                >
                  {running ? <Trans>Working…</Trans> : block.status}
                </span>
              </div>
              {showToolActivity ? (
                <div className="mt-2 text-[13.5px] text-muted-foreground">{block.task}</div>
              ) : null}
              {showToolActivity && (block.progress || block.result) ? (
                <div className="mt-2.5 text-[14.5px] leading-[1.5] text-foreground/75">
                  <ChatMarkdown streaming={running}>
                    {block.result || block.progress || ""}
                  </ChatMarkdown>
                </div>
              ) : null}
            </div>
          );
        }
        if (block.kind === "child_bot") {
          const removed = block.status === "deleted" || block.status === "archived";
          return (
            <button
              key={i}
              type="button"
              disabled={removed}
              onClick={() => onOpenBot(block.botId)}
              className="w-[min(340px,90%)] rounded-[18px] border border-border bg-muted px-[18px] py-4 text-start disabled:opacity-60"
            >
              <div className="flex items-center justify-between">
                <span className="text-[15px] font-medium text-foreground" dir="auto">
                  {block.name}
                </span>
                <span
                  className={`rounded-full px-[11px] py-1 text-[13px] ${
                    removed ? "bg-destructive/15 text-destructive" : "bg-success/15 text-success"
                  }`}
                >
                  {block.status === "archived" ? (
                    <Trans>archived</Trans>
                  ) : block.status === "deleted" ? (
                    <Trans>deleted</Trans>
                  ) : (
                    <Trans>bot</Trans>
                  )}
                </span>
              </div>
              <div className="mt-2 text-[14.5px] leading-[1.5] text-foreground/75" dir="auto">
                {removed
                  ? block.status === "archived"
                    ? t`Archived. Chat, memory, and files kept.`
                    : t`Removed with chat, computer, and memory.`
                  : block.title || t`Opened its thread.`}
              </div>
            </button>
          );
        }
        if (block.kind === "choice") {
          const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
          if (!botId) return null;
          return <ChoiceCard key={i} botId={botId} block={block} onBotChanged={onBotChanged} />;
        }
        if (block.kind === "app_connect") {
          const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
          if (!botId) return null;
          return (
            <div key={i} className="flex justify-start py-1">
              <AppConnectCard botId={botId} block={block} />
            </div>
          );
        }
        if (block.kind === "chart") {
          return (
            <div key={i} className="flex justify-start">
              <ChartBlockView name={block.name} spec={block.spec} data={block.data} />
            </div>
          );
        }
        if (block.kind === "canvas") {
          return (
            <div key={i} className="flex justify-start">
              <CanvasCard
                key={`${block.canvasId}:${block.revision}`}
                target={artifactTarget}
                block={block}
              />
            </div>
          );
        }
        if (block.kind === "view") {
          return (
            <div key={i} className="flex justify-start">
              <ViewBlockView block={block} />
            </div>
          );
        }
        if (block.kind === "poll") {
          return (
            <div key={i} className="flex justify-start">
              <PollCard target={artifactTarget} block={block} />
            </div>
          );
        }
        if (block.kind === "mcp_approval") {
          const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
          if (!botId) return null;
          return (
            <div key={i} className="flex justify-start">
              <McpApprovalCard botId={botId} threadId={message.threadId} block={block} />
            </div>
          );
        }
        if (block.kind === "image") {
          return (
            <div
              key={i}
              className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <ArtifactImage
                target={artifactTarget}
                artifactId={block.artifactId}
                name={block.name}
              />
            </div>
          );
        }
        if (block.kind === "file") {
          if (isPendingUserMessage(message))
            return (
              <div key={i} className="flex justify-end">
                <span className="min-w-0 max-w-full truncate rounded-2xl border border-border px-4 py-3 text-sm">
                  {block.name}
                </span>
              </div>
            );
          return (
            <div
              key={i}
              className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <ArtifactFileCard
                target={artifactTarget}
                artifactId={block.artifactId}
                name={block.name}
                mimeType={block.mimeType}
                size={block.size}
                preview={block.preview}
              />
            </div>
          );
        }
        if (block.kind === "text" && message.role === "user") {
          // User bubbles stay literal text on web and mobile. Only explicit URLs
          // and email addresses are links, so a sent address is tappable without
          // formatting bold or headings.
          return (
            // ms-auto: a wider frame (a reply quote above it) keeps a short bubble on the right.
            <div
              key={i}
              className="ms-auto flex w-fit max-w-full justify-end [@media(hover:none)]:w-full"
            >
              <div
                data-testid="message-user-bubble"
                className="max-w-full whitespace-pre-wrap wrap-anywhere rounded-[20px] bg-chat-user px-[18px] py-3 text-base leading-relaxed text-chat-user-foreground"
                dir="auto"
              >
                <div data-quote-message-id={quoteMessageId}>
                  <LinkifiedText>{block.text}</LinkifiedText>
                </div>
                {block.correspondenceReference ? (
                  <div
                    className="mt-2 border-t border-border pt-2 text-sm text-muted-foreground"
                    data-testid="message-email-reference"
                  >
                    <span>
                      {vendorNeutralServiceName(block.correspondenceReference.sourceName)}
                    </span>
                    {block.correspondenceReference.sender ? (
                      <span> · {block.correspondenceReference.sender}</span>
                    ) : null}
                    <div>{block.correspondenceReference.subject || <Trans>No subject</Trans>}</div>
                    {block.correspondenceReference.date ? (
                      <div>{new Date(block.correspondenceReference.date).toLocaleString()}</div>
                    ) : null}
                    {block.correspondenceReference.snippet ? (
                      <div>
                        <Trans>Preview only</Trans>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        }
        if (
          block.kind === "text" &&
          block.recruitingRoundList?.roundId &&
          message.role === "bot" &&
          "groupId" in artifactTarget &&
          sendRoleFeedback
        )
          return (
            <PublishedRound
              key={i}
              conversation={artifactTarget}
              roundId={block.recruitingRoundList.roundId}
              onSend={sendRoleFeedback.send}
              refreshSignal={
                block.recruitingRoundList.roundId === sendRoleFeedback.latestRoundId
                  ? sendRoleFeedback.refreshSignal
                  : 0
              }
              roleCalibrated={sendRoleFeedback.roleCalibrated}
              readCache={sendRoleFeedback.readCache}
              readCacheScope={sendRoleFeedback.readCacheScope}
              original={<ChatMarkdown>{block.text}</ChatMarkdown>}
            />
          );
        if (block.kind === "text") {
          return (
            <div
              key={i}
              className="flex w-fit max-w-full justify-start [@media(hover:none)]:w-full"
            >
              <div
                data-testid="message-bot-bubble"
                className="max-w-full rounded-[20px] bg-muted px-[18px] py-3 text-base leading-relaxed text-foreground"
                dir="auto"
              >
                <div data-quote-message-id={quoteMessageId}>
                  <ChatMarkdown>{block.text}</ChatMarkdown>
                </div>
                {voiceReady ? (
                  <button
                    type="button"
                    aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
                    onClick={() => onSpeak(message)}
                    className="mt-2 text-[12px] text-muted-foreground hover:text-foreground"
                  >
                    {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
                  </button>
                ) : null}
              </div>
            </div>
          );
        }
        if (block.kind === "candidate_subset" && message.role === "bot")
          return <CandidateSubsetReport key={i} result={block.result} groupId={block.groupId} />;
        if (block.kind === "interview_outcome" && message.role === "bot")
          return <InterviewOutcomeCard key={i} {...block} />;
        if (block.kind === "role_link")
          return (
            <RoleLinkCard
              key={i}
              groupId={block.groupId}
              title={block.title}
              person={block.person}
              view={block.view}
              // A role team's card copied here opens the role's conversation at that card.
              messageId={
                block.messageId ??
                message.blocks.flatMap((other) =>
                  other.kind === "ask" && other.answerTarget ? [other.answerTarget.messageId] : [],
                )[0]
              }
            />
          );
        // A role's emails as just saved: the same mail preview the send card shows.
        if (block.kind === "role_emails" && message.role === "bot")
          return (
            <div key={i} className="flex justify-start">
              <div className="w-full max-w-2xl">
                <EmailPreview
                  emails={block.emails.map((email, index) => ({
                    subject: email.subject,
                    body: email.body,
                    step: index + 1,
                    ...(email.daysAfter !== undefined ? { daysAfter: email.daysAfter } : {}),
                    ...(block.from ? { from: block.from } : {}),
                  }))}
                />
              </div>
            </div>
          );
        if (block.kind === "card") {
          return (
            <div key={i} className="flex justify-start">
              <div className="flex flex-col gap-2 rounded-[20px] bg-muted px-5 py-4">
                {block.lines.map((line) => (
                  <div key={line.k} className="flex items-baseline gap-2.5 text-[15px]">
                    <span className="text-success">✓</span>
                    <span className="font-semibold text-foreground">{line.k}</span>
                    <span className="text-muted-foreground">→</span>
                    <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {line.v}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        }
        if (block.kind === "ask") {
          return (
            <AskCard
              postedAt={message.createdAt}
              key={i}
              // The block's place in the whole message, as Emails keys the same card.
              draftKey={`${message.id}:${message.blocks.indexOf(block)}`}
              block={block}
              canAnswer={canAnswer}
              onAnswer={(text, username) => onAnswer(message, text, username)}
              suggestion={
                canAnswer && askSuggestion?.messageId === message.id
                  ? askSuggestion.text
                  : undefined
              }
              panel={
                canAnswer && askPanel
                  ? askPanel(message, block, async (text, selection) => {
                      try {
                        await onAnswer(message, text, undefined, undefined, selection, "single");
                        return true;
                      } catch {
                        return false;
                      }
                    })
                  : undefined
              }
            />
          );
        }
        if (block.kind === "cloud_agent") return <CloudAgentCard key={i} block={block} />;
        if (block.kind === "skill_draft") {
          return (
            <div key={i} className="flex justify-start">
              <SkillDraftCard block={block} onRefresh={onRefresh} onAddRoutine={onAddRoutine} />
            </div>
          );
        }
        if (block.kind === "computer") {
          return (
            <div
              key={i}
              data-testid="computer-card"
              className="w-[340px] rounded-[18px] border border-border bg-muted px-[18px] py-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-[15px] font-medium text-foreground">
                  <Trans>Computer</Trans>
                </span>
                <span
                  className={
                    block.state === "Needs you"
                      ? "rounded-full bg-warning/15 px-[11px] py-1 text-[13px] text-warning"
                      : "rounded-full bg-success/15 px-[11px] py-1 text-[13px] text-success"
                  }
                >
                  {block.state}
                </span>
              </div>
              <div className="my-2.5 text-[14.5px] leading-[1.5] text-foreground/75">
                <ChatMarkdown>{block.text}</ChatMarkdown>
              </div>
              <Button
                type="button"
                size="sm"
                data-testid="computer-card-open"
                onClick={() => onOpenComputer(message.botId)}
              >
                <Trans>Open</Trans>
              </Button>
            </div>
          );
        }
        return null;
      })}
    </>
  );
});

function RoleLinkCard({
  groupId,
  title,
  person,
  view,
  messageId,
}: {
  groupId: string;
  title: string;
  /** Opens this person in the role at one tab (their profile, emails, interview …). */
  person?: { name: string; detail: string };
  /** Opens the role at one of its pages instead of its conversation. */
  view?: "results" | "brief" | "sequence" | "interview";
  messageId?: string;
}) {
  const { t } = useLingui();
  const page = view
    ? {
        results: t`Candidates`,
        brief: t`Job Brief`,
        sequence: t`Sent emails`,
        interview: t`Interview`,
      }[view]
    : undefined;
  // The role's cards are shown only in its own conversation; here the link says one waits.
  const attention = useRoleAttention()(groupId);
  return (
    <div className="flex justify-start">
      <div className="flex w-[min(360px,90%)] items-center justify-between gap-3 rounded-[18px] border border-border bg-muted px-[18px] py-3.5">
        <span className="flex min-w-0 flex-col">
          {person || page ? (
            <span className="break-words text-[15px] font-medium text-foreground" dir="auto">
              {person?.name ?? page}
            </span>
          ) : null}
          <span
            className={
              person || page
                ? "break-words text-[12.5px] text-muted-foreground"
                : "break-words text-[15px] font-medium text-foreground"
            }
            dir="auto"
          >
            {title}
          </span>
          {attention ? (
            <span data-role-attention={attention} className="text-[12.5px] text-warning">
              {attention === "approval" ? (
                <Trans>Needs approval</Trans>
              ) : (
                <Trans>Needs your response</Trans>
              )}
            </span>
          ) : null}
        </span>
        <a
          href={
            person
              ? `/app/g/${encodeURIComponent(groupId)}?view=contacts&detail=${encodeURIComponent(person.detail)}`
              : view
                ? `/app/g/${encodeURIComponent(groupId)}?view=${view}`
                : messageId
                  ? `/app/g/${encodeURIComponent(groupId)}?view=conversation&m=${encodeURIComponent(messageId)}`
                  : `/app/g/${encodeURIComponent(groupId)}?view=results`
          }
          className={buttonVariants({ size: "sm" })}
        >
          {person || page ? <Trans>Open</Trans> : <Trans>Open role</Trans>}
        </a>
      </div>
    </div>
  );
}
