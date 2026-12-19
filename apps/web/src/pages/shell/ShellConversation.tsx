import { isRoleConversation } from "../../lib/role-conversation";
import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { LinkFaviconsContext } from "@rakazo/chat-ui/web-lazy";
import type { RecruitingRequestProgress, ThreadMessage } from "@rakazo/contracts";
import {
  attachmentsForThread,
  continueMessageText,
  currentReplyDraft,
  isActive,
  isApprovalAskBlock,
  retryMessageText,
  screenIsChinese,
  threadTailPhase,
} from "@rakazo/core";
import { BotAvatar, Button, cn, GroupAvatar } from "@rakazo/ui-web";
import {
  BriefcaseBusiness,
  Download,
  Menu,
  Monitor,
  PanelLeftOpen,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import type { ComponentProps, CSSProperties } from "react";
import { useCallback, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { createDraftFeedback, DraftFeedbackContext } from "../../components/DraftSuggestion";
import { MessageSkeleton } from "../../components/ai/primitives";
import type { AskPanel } from "../../components/ask-panel";
import { AskPanelContext, AskSuggestionContext, RoleFeedbackContext } from "../../components/ask-panel";
import { lazyPanel } from "../../components/ErrorBoundary";
import { PaneResizeHandle } from "../../components/PaneResizeHandle";
import { startCall } from "../../lib/call-session";
import { desktopBridge } from "../../lib/desktop";
import { withFeatureMessages } from "../../lib/i18n";
import { clampWidth } from "../../lib/pane-width";
import { rpc, selectedSpaceId } from "../../lib/rpc";
import { errorText } from "../../lib/user-error";
import { LongSearchChoiceContext } from "../../lib/work-estimate";
import { prepareConversation } from "../../lib/conversation-prepare";

const CalibrationRoundCard = lazyPanel(() =>
  import("../recruiting/CalibrationRound").then((m) => m.CalibrationRoundCard),
);
const CalibrationRoundView = lazyPanel(() =>
  import("../recruiting/CalibrationRound").then((m) => m.CalibrationRoundView),
);

import {
  readShortlistWeekFilter,
  writeShortlistWeekFilter,
} from "../recruiting/dashboard-drilldown";
import { KruitWorkMenu } from "../recruiting/KruitWorkMenu";
import { RetryNotice } from "../recruiting/RetryNotice";
import { SearchRequestProgress } from "../recruiting/SearchRequestProgress";
import { LiveSearchTable } from "../recruiting/LiveSearchTable";
import { RoleActionsContext, RoleDetailsMenu } from "../recruiting/RoleDetailsMenu";
import { RoleFunnel } from "../recruiting/RoleFunnel";

import type { SchedulingPlanHandoff } from "../recruiting/SchedulingPlan";
import { calibrationRoundRead, TabLoading, useKeyedRead } from "../recruiting/shared";
import { Composer } from "../shell/Composer";
import { Transcript } from "../shell/Transcript";
import type { useShellController } from "../shell/useShellController";
import { WindowChrome } from "../WindowChrome";
import { KruitWelcome } from "./KruitWelcome";

const RecruitingPanel = lazyPanel(() =>
  import("../RecruitingPanel").then(
    (module) => (props: ComponentProps<typeof module.RecruitingPanel>) => (
      <module.RecruitingPanel {...props} />
    ),
  ),
);
const InterviewTab = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/InterviewTab")).then(
    (module) => module.InterviewTab,
  ),
);
const SequenceTab = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/SequenceTab")).then(
    (module) => module.SequenceTab,
  ),
);
const RoleEmailDrafts = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/RoleEmailDrafts")).then(
    (module) => module.RoleEmailDrafts,
  ),
);

import type { ReactNode } from "react";

/** One empty list, so an empty chat passes the same value on every render. */
const NO_ITEMS: never[] = [];

export function ShellConversation({
  model,
  roleCreationForm,
  nativeCorrespondence,
  primaryPage,
  reviewSchedulingPlan,
}: {
  model: ReturnType<typeof useShellController>;
  roleCreationForm: ReactNode;
  nativeCorrespondence: ReactNode;
  primaryPage?: ReactNode;
  reviewSchedulingPlan: (handoff: SchedulingPlanHandoff) => void;
}) {
  const { t } = useLingui();
  const [mountedOutreachThread, setMountedOutreachThread] = useState<string>();
  // How many page headers show the role's actions; none: the shell shows them itself.
  const [roleActionClaims, setRoleActionClaims] = useState(0);
  const roleActionsClaimed = roleActionClaims > 0;
  const claimRoleActions = useCallback(() => {
    setRoleActionClaims((count) => count + 1);
    return () => setRoleActionClaims((count) => count - 1);
  }, []);
  const roleActionsSlot = (actions: ReactNode) => ({ actions, claim: claimRoleActions });
  const { setReplyTarget, setReplyQuote, workEstimate, chooseLongSearch } = model;
  const sendingHere = model.sending || (!!model.groupId && model.submittingRoleGroup === model.groupId);
  // Stable handlers keep the memoized transcript from re-rendering when a panel changes.
  const replyTo = useCallback(
    (message: ThreadMessage) => {
      setReplyTarget(message);
      setReplyQuote(null);
    },
    [setReplyTarget, setReplyQuote],
  );
  const quoteFrom = useCallback(
    (message: ThreadMessage, quote: string) => {
      setReplyTarget(message);
      setReplyQuote(quote);
    },
    [setReplyTarget, setReplyQuote],
  );
  const {
    currentWorkspaceRead,
    linkFavicons,
    groupId,
    navigate,
    searchParams,
    setSearchParams,
    userId,
    enterToSend,
    pendingAttachments,
    sending,
    sendError,
    setSendError,
    exportingConversation,
    setExportingConversation,
    attachmentNotice,
    removeSkippedAttachment,
    fileInputRef,
    panel,
    recruitingRefresh,
    setRecruitingRefresh,
    roleChatOpen,
    setRoleChatOpen,
    roleChatId,
    roleChatTrigger,
    roleChatSection,
    recruitingReadCache,
    setPanel,
    setPeerConversation,
    agentSkills,
    botsRefreshUser,
    voiceStatus,
    speakingMessageId,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    botsSidebarCollapsed,
    loadingOlder,
    initialBotsLoaded,
    bootstrapMe,
    showToolActivity,
    viewportWidth,
    roleChatWidth,
    setRoleChatWidth,
    roleChatMaxWidth,
    scrollRequest,
    clearScrollRequest,
    messageScroll,
    inGroup,
    active,
    activeGroup,
    archivedRouteGroup,
    activePendingAttachments,
    recordingSkill,
    refreshBots,
    refreshThread,
    refreshAgentSkills,
    activeSnapshot,
    recruitingWorkspaceView,
    workspaceNewRole,
    crmMode,
    homeView,
    crmSelection,
    knownThreadId,
    recruitingCacheScope,
    boundRoleView,
    currentBindingRead,
    emptyCrmChat,
    composerDraftKey,
    boundRoleCrmMode,
    effectiveCrmSelection,
    workspaceCandidates,
    workspaceCorrespondence,
    workspaceFull,
    roleChatWorkspace,
    roleChatHidden,
    roleBriefOpen,
    closeRoleBrief,
    workspaceBrief,
    openRecruitingView,
    composerRef,
    correspondenceScope,
    selectedCorrespondence,
    sendFromComposer,
    openRoleChat,
    sendRoleRequest,
    candidateFeedbackRecipients,
    discussionScope,
    draftCrmReply,
    discussCandidate,
    feedbackCandidate,
    sendRoleText,
    activeReplyTarget,
    activeReplyQuote,
    clearReply,
    currentRuns,
    answerableAskIds,
    workingRuns,
    transcriptRunning,
    composerRunning,
    resuming,
    displayedRunError,
    displayedRunErrorId,
    runErrorNeedsReconnect,
    runErrorComputerBotId,
    handleRunErrorPresented,
    transcriptMessages: kruitTranscript,
    transcriptArtifactTarget,
    resolveTranscriptBot,
    workingBots,
    resolveTranscriptMemberName,
    replyTargetName,
    composerMentionTargets,
    openBot,
    loadOlder,
    jumpToReplyMessage,
    answerMessage,
    reactToMessage,
    onAttachmentPick,
    removeAttachment,
    openingCrmRole,
    openCrmRole,
    stopRun,
    refreshActiveThread,
    addSkillRoutine,
    speakMessage,
    restoreGroup,
    setBotsSidebarCollapsedPref,
    openSettings,
    onOpenComputer,
    dismissComposerError,
    userName,
  } = model;
  // A role started from the New role form opens as its own fresh conversation: Kruit's earlier
  // history is not shown, only the form's message and what follows it, until the role's own chat
  // opens (Noah 12-19: "只展示新的 position 的东西").
  const location = useLocation();
  const newRoleVisit =
    Boolean((location.state as { roleOpeningVisit?: string } | null)?.roleOpeningVisit) &&
    Boolean(groupId?.startsWith("recruiting-global-"));
  const transcriptMessages = useMemo(() => {
    if (!newRoleVisit) return kruitTranscript;
    const from = kruitTranscript.findLastIndex((message) =>
      message.blocks.some((block) => block.kind === "text" && block.newRole === true),
    );
    return from < 0 ? NO_ITEMS : kruitTranscript.slice(from);
  }, [kruitTranscript, newRoleVisit]);
  // The recruiter's own list goes to the role chat with a short ask, ready for them to send.
  const importCandidates = (files: FileList) => {
    openRoleChat(t`Import the candidates in this file into this role.`);
    if (emptyCrmChat) onAttachmentPick(files, composerDraftKey);
    else onAttachmentPick(files);
  };
  const transcriptAskIds = answerableAskIds;
  const latestRoundId = useMemo(() => {
    for (let i = transcriptMessages.length - 1; i >= 0; i--)
      for (const block of transcriptMessages[i]!.blocks)
        if (block.kind === "text" && block.recruitingRoundList?.roundId) return block.recruitingRoundList.roundId;
    return undefined;
  }, [transcriptMessages]);
  // The role's latest calibration round, following the role's records: its votes go on the open
  // card of the run whose call recorded it, and once the recruiter accepted or skipped the review,
  // no earlier list in the chat asks for one (PM 12-15: "Review these 9" stayed after Skip all).
  const askKey = inGroup && !emptyCrmChat ? transcriptAskIds.join(",") : "";
  // One read per chat, shared with the list it describes: with an open card or no list yet, the
  // role's latest round (the Results card's read); otherwise the newest published list's read.
  // Each was a second calibrationRound call on every change of the role (stage 12-16: 78 in one
  // play, 16.9 a minute).
  const calibrationRoundId = askKey || !latestRoundId ? undefined : latestRoundId;
  const calibrationRead = calibrationRoundRead(
    { readCache: recruitingReadCache.current, readCacheScope: recruitingCacheScope },
    { groupId: groupId ?? "" },
    calibrationRoundId,
  );
  const calibration = useKeyedRead(
    inGroup && !emptyCrmChat && groupId ? calibrationRead.key : null,
    () => rpc.recruiting.calibrationRound({ groupId: groupId!, roundId: calibrationRoundId }),
    calibrationRead.slot,
    recruitingRefresh,
  );
  const roleCalibrated = calibration.data?.round
    ? calibration.data.round.approvedAt !== null ||
      calibration.data.round.expansionAuthorized === true
    : undefined;
  const calibrationRound = askKey ? calibration.data?.round : undefined;
  const calibrationRunId = askKey ? calibration.data?.runId : undefined;
  const askPanel = useCallback<AskPanel>(
    (message, block, answer) =>
      calibrationRound &&
      calibrationRound.approvedAt === null &&
      calibrationRunId &&
      !transcriptMessages.some(m => m.runId === calibrationRunId && m.blocks.some(b => b.kind === "text" && b.recruitingRoundList?.roundId)) &&
      message.runId === calibrationRunId &&
      transcriptAskIds.includes(message.id) &&
      block.actions?.length &&
      !isApprovalAskBlock(block) ? (
        <CalibrationRoundView
          round={calibrationRound}
          roleId={calibration.data?.roleId ?? undefined}
          groupId={groupId}
          onSendFeedback={answer}
          onApprove={() =>
            rpc.recruiting.approveCalibrationRound({ groupId: groupId!, round: calibrationRound.round })
          }
        />
      ) : null,
    [calibrationRound, calibrationRunId, transcriptAskIds, transcriptMessages, calibration.data?.roleId, groupId],
  );
  const newestAskId = transcriptAskIds.at(-1);
  const askSuggestion = useMemo(() => {
    if (emptyCrmChat || !activeSnapshot) return null;
    const reviewing = calibrationRunId && transcriptMessages.some(
      (message) => message.id === newestAskId && message.runId === calibrationRunId,
    );
    return currentReplyDraft(activeSnapshot, currentRuns, reviewing ? null : newestAskId ?? null);
  }, [activeSnapshot, currentRuns, emptyCrmChat, newestAskId, calibrationRunId, transcriptMessages]);
  const suggestionId = askSuggestion?.messageId;
  const draftSource = suggestionId && suggestionId === newestAskId ? "question" : "chat";
  const draftFeedback = useMemo(
    () =>
      suggestionId
        ? createDraftFeedback(suggestionId, draftSource, async (event) =>
            rpc.threads.reportDraftFeedback(event),
          )
        : null,
    [suggestionId, draftSource],
  );
  // The people a running search brings in, as a table at the end of the chat. Beside the role's
  // own pages on a wide screen the Results table already streams them, so the chat leaves it out
  // (tester 12-15: a second table over the chat beside Results read as clutter). One table from the
  // role's first person through its search, opened by the chat's own read without waiting for the
  // roster (rounds AH and AK 12-10: a swapped or waiting table lost the people streamed into it).
  const liveSearchRole = activeSnapshot?.groupId;
  const liveSearchProgress = activeGroup?.progress;
  const liveSearchRoleId = activeGroup?.roleId ?? activeSnapshot?.recruitingRoleId;
  const liveSearch = useMemo(
    () =>
      inGroup &&
      activeSnapshot?.threadId &&
      liveSearchRole &&
      !(roleChatWorkspace && viewportWidth > 940) &&
      (!activeGroup || activeGroup.id === liveSearchRole) &&
      (!liveSearchProgress?.requestId || searchingInChat(liveSearchProgress)) ? (
        <div
          {...(liveSearchProgress?.requestId
            ? { role: "status", "aria-label": t`Search in progress`, className: "py-2 text-sm text-muted-foreground" }
            : {})}
          data-live-search-slot
          data-role-known={liveSearchRoleId ? "" : undefined}
        >
          {liveSearchProgress?.requestId && liveSearchProgress.searchBudget ? (
            <SearchRequestProgress progress={liveSearchProgress} showBudget />
          ) : null}
          <LiveSearchTable
            threadId={activeSnapshot.threadId}
            groupId={liveSearchRole}
            roleId={liveSearchRoleId}
            progress={liveSearchProgress?.requestId ? liveSearchProgress : undefined}
            refreshSignal={recruitingRefresh}
          />
        </div>
      ) : null,
    [inGroup, activeSnapshot?.threadId, liveSearchRole, roleChatWorkspace, viewportWidth, activeGroup?.id, liveSearchProgress, liveSearchRoleId, recruitingRefresh, t],
  );
  // While another role opens, its predecessor's pages and chat are not shown under its name.
  const switchingRole = Boolean(openingCrmRole && !openingCrmRole.error);
  const resultsTarget = inGroup ? groupId && { groupId } : active && { botId: active.id };
  const resultsRound =
    recruitingWorkspaceView === "results" && !emptyCrmChat && knownThreadId && resultsTarget ? (
      <CalibrationRoundCard
        conversation={resultsTarget}
        refreshSignal={recruitingRefresh}
        readCache={recruitingReadCache.current}
        readCacheScope={recruitingCacheScope}
        onSend={sendRoleText}
        hideWhenAccepted
      />
    ) : null;
  const roleFunnel =
    inGroup && groupId && userId && bootstrapMe?.spaceId ? (
      <RoleFunnel
        groupId={groupId}
        groups={model.groups}
        readCache={recruitingReadCache.current}
        readCacheScope={JSON.stringify([userId, bootstrapMe.spaceId])}
        refreshSignal={recruitingRefresh}
      />
    ) : null;
  const headerLead =
    roleFunnel || resultsRound ? (
      <>
        {roleFunnel}
        {resultsRound}
      </>
    ) : null;
  // The role's main actions: shown in the page header that claims them, else on their own.
  const roleActions =
    roleChatWorkspace && roleChatHidden && !archivedRouteGroup ? (
      <>
        {roleBriefOpen ? null : <RoleDetailsMenu />}
        <Button
          ref={roleChatTrigger}
          size="sm"
          className="hire-role-chat-trigger"
          aria-label={t`Open role chat`}
          aria-controls={roleChatId}
          aria-expanded={false}
          onClick={() => openRoleChat()}
        >
          <Sparkles size={15} aria-hidden />
          <Trans>Open role chat</Trans>
        </Button>
      </>
    ) : null;
  return (
    <DraftFeedbackContext.Provider value={draftFeedback}>
    <RoleActionsContext.Provider value={roleActionsSlot(roleActions)}>
    <main
      aria-hidden={mobileSidebarOpen || undefined}
      inert={mobileSidebarOpen}
      style={
        roleChatWorkspace
          ? ({
              "--hire-role-chat-width": `${clampWidth(roleChatWidth, 320, roleChatMaxWidth)}px`,
            } as CSSProperties)
          : undefined
      }
      className={cn(
        "isolate flex min-w-0 flex-1 flex-col bg-background",
        homeView && "hidden",
        roleChatWorkspace && "hire-role-chat-workspace",
        roleChatWorkspace && (!roleChatHidden || roleBriefOpen) && "hire-role-chat-open",
      )}
    >
      {workspaceFull ? (
        <div
          className={
            botsSidebarCollapsed
              ? "flex items-center px-4 pt-3"
              : "flex items-center px-4 pt-3 md:hidden"
          }
        >
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={botsSidebarCollapsed ? t`Show navigation` : t`Open navigation`}
            onClick={() => {
              setBotsSidebarCollapsedPref(false);
              setMobileSidebarOpen(true);
            }}
          >
            <PanelLeftOpen size={19} aria-hidden="true" />
          </Button>
        </div>
      ) : null}
      {roleActions && !roleActionsClaimed ? (
        <div className="hire-role-actions">{roleActions}</div>
      ) : null}
      {archivedRouteGroup ? (
        <div
          role="status"
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <p className="text-sm text-muted-foreground">
            <Trans>{archivedRouteGroup.name} is archived.</Trans>
          </p>
          <Button variant="outline" onClick={() => restoreGroup(archivedRouteGroup.id)}>
            <Trans>Restore</Trans>
          </Button>
        </div>
      ) : workspaceFull &&
        !workspaceNewRole &&
        !activeSnapshot &&
        !(workspaceCandidates && knownThreadId) ? (
        <MessageSkeleton label={t`Loading…`} />
      ) : null}
      {openingCrmRole ? (
        <div className="px-6 py-3">
          {openingCrmRole.error ? (
            <RetryNotice
              onRetry={() => void openCrmRole(openingCrmRole.selection, openingCrmRole.view)}
            >
              {openingCrmRole.error}
            </RetryNotice>
          ) : (
            <p role="status">
              <Trans>Opening role…</Trans>
            </p>
          )}
        </div>
      ) : null}
      {workspaceNewRole ? (
        <div className="rk-scroll recruiting-workspace-main min-h-0 flex-1 overflow-y-auto">
          {roleCreationForm}
        </div>
      ) : null}
      {primaryPage}
      {!primaryPage && boundRoleView && currentBindingRead?.failed ? (
        <div className="px-6">
          <RetryNotice onRetry={() => setRecruitingRefresh((value) => value + 1)}>
            <Trans>Could not load this role’s candidate records.</Trans>
          </RetryNotice>
        </div>
      ) : !primaryPage && boundRoleCrmMode && !effectiveCrmSelection ? (
        <div className="p-6">
          <TabLoading />
        </div>
      ) : null}
      {!primaryPage &&
      !switchingRole &&
      (crmMode || (boundRoleCrmMode && effectiveCrmSelection)) &&
      activeSnapshot?.threadId ? (
        <div
          className={cn(
            "rk-scroll recruiting-workspace-main min-h-0 flex-1 overflow-y-auto",
            recruitingWorkspaceView === "contacts" && "hire-contacts-view",
          )}
        >
          {effectiveCrmSelection ? (
            <RecruitingPanel
              headerLead={headerLead}
              onAskChat={(text) => openRoleChat(text)}
              onImportFile={importCandidates}
              onAddCandidate={(text) => void sendRoleRequest(text)}
              workspaceRead={currentWorkspaceRead}
              threadId={activeSnapshot.threadId}
              botId={inGroup ? undefined : active?.id}
              groupId={inGroup ? groupId : undefined}
              readCache={recruitingReadCache.current}
              readCacheScope={recruitingCacheScope}
              refreshSignal={recruitingRefresh}
              onClose={() => {}}
              shortlistWeekFilter={
                recruitingWorkspaceView === "contacts"
                  ? readShortlistWeekFilter(searchParams)
                  : undefined
              }
              onClearShortlistWeekFilter={() =>
                setSearchParams((current) => writeShortlistWeekFilter(current))
              }
              onReviewSchedulingPlan={reviewSchedulingPlan}
              roleConversation={!emptyCrmChat}
              correspondence={nativeCorrespondence}
              onBrowseCandidates={() => openRecruitingView("results")}
              onDiscussCandidate={discussCandidate}
              onCandidateFeedback={feedbackCandidate}
              candidateFeedbackRecipients={candidateFeedbackRecipients}
              crmBrowse={{
                selection: effectiveCrmSelection,
                view: recruitingWorkspaceView,
                candidateId: searchParams.get("crmCandidate") ?? undefined,
                onSelectCandidate: (id, view = "inbox") =>
                  setSearchParams((current) => {
                    const next = new URLSearchParams(current);
                    next.set("crmCandidate", id);
                    next.set("view", view);
                    return next;
                  }),
                onDraftReply: boundRoleCrmMode && !crmMode ? draftCrmReply : undefined,
              }}
            />
          ) : (
            <p role="alert">
              <Trans>Choose the role again.</Trans>
            </p>
          )}
        </div>
      ) : null}
      {!primaryPage && !switchingRole && workspaceCorrespondence && activeSnapshot?.threadId ? (
        <div className="rk-scroll recruiting-workspace-main min-h-0 flex-1 overflow-y-auto">
          {currentBindingRead?.workspace && recruitingWorkspaceView !== "inbox" ? (
            <div className="recruiting-workspace-content">
              {recruitingWorkspaceView === "sequence" ? (
                <>
                  <SequenceTab
                    requestedCampaign={
                      searchParams.get("campaign")
                        ? {
                            id: searchParams.get("campaign")!,
                            serverId: searchParams.get("campaignServer") ?? undefined,
                          }
                        : undefined
                    }
                    onAskChat={(text) => openRoleChat(text)}
                    onSendChat={(text) => {
                      openRoleChat();
                      void sendRoleText(text);
                    }}
                    roleId={currentBindingRead.workspace.role.id}
                    spaceId={currentBindingRead.workspace.role.spaceId}
                    conversation={inGroup ? { groupId: groupId! } : { botId: active!.id }}
                    crmTarget={currentBindingRead.workspace.crmTarget?.target ?? null}
                    refreshSignal={recruitingRefresh}
                    readCache={recruitingReadCache.current}
                    readCacheScope={recruitingCacheScope}
                  />
                  <details
                    key={activeSnapshot.threadId}
                    className="mt-6"
                    onToggle={(event) => {
                      if (event.currentTarget.open)
                        setMountedOutreachThread(activeSnapshot.threadId);
                    }}
                  >
                    <summary>
                      <Trans>Outreach drafts</Trans>
                    </summary>
                    {mountedOutreachThread === activeSnapshot.threadId
                      ? nativeCorrespondence
                      : null}
                  </details>
                </>
              ) : recruitingWorkspaceView === "drafts" ? (
                <RoleEmailDrafts
                  roleId={currentBindingRead.workspace.role.id}
                  spaceId={currentBindingRead.workspace.role.spaceId}
                  conversation={inGroup ? { groupId: groupId! } : { botId: active!.id }}
                  refreshSignal={recruitingRefresh}
                  onAskChat={(text) => openRoleChat(text)}
                />
              ) : (
                <InterviewTab
                  eventId={searchParams.get("event") ?? undefined}
                  onReviewSchedulingPlan={reviewSchedulingPlan}
                  onRequest={(text) => void sendRoleRequest(text)}
                  threadId={knownThreadId}
                  roleId={currentBindingRead.workspace.role.id}
                  spaceId={currentBindingRead.workspace.role.spaceId}
                  conversation={inGroup ? { groupId: groupId! } : { botId: active!.id }}
                  crmTarget={currentBindingRead.workspace.crmTarget?.target ?? null}
                  refreshSignal={recruitingRefresh}
                  readCache={recruitingReadCache.current}
                  readCacheScope={recruitingCacheScope}
                />
              )}
            </div>
          ) : (
            nativeCorrespondence
          )}
        </div>
      ) : null}
      {!switchingRole && workspaceCandidates && knownThreadId ? (
        <div
          className={cn(
            "rk-scroll recruiting-workspace-main min-h-0 flex-1 overflow-y-auto",
            recruitingWorkspaceView === "contacts" && "hire-contacts-view",
          )}
        >
          <div className="recruiting-workspace-content">
            <RecruitingPanel
              headerLead={headerLead}
              onAskChat={(text) => openRoleChat(text)}
              onImportFile={importCandidates}
              onAddCandidate={(text) => void sendRoleRequest(text)}
              workspaceRead={currentWorkspaceRead}
              key={`${userId}:${bootstrapMe?.spaceId}:${knownThreadId}:workspace`}
              presentation="workspace"
              view={
                recruitingWorkspaceView === "shortlist"
                  ? "shortlist"
                  : recruitingWorkspaceView === "workflow"
                    ? "results"
                    : "contacts"
              }
              shortlistWeekFilter={
                recruitingWorkspaceView === "contacts"
                  ? readShortlistWeekFilter(searchParams)
                  : undefined
              }
              onClearShortlistWeekFilter={() =>
                setSearchParams((current) => writeShortlistWeekFilter(current))
              }
              threadId={knownThreadId}
              botId={inGroup ? undefined : active?.id}
              groupId={inGroup ? groupId : undefined}
              readCache={recruitingReadCache.current}
              readCacheScope={recruitingCacheScope}
              refreshSignal={recruitingRefresh}
              tab={recruitingWorkspaceView === "workflow" ? "dashboard" : "evidence"}
              showDiagnostics={false}
              onClose={() => openRecruitingView("conversation")}
              onBrowseCandidates={() => openRecruitingView("results")}
              onDiscussCandidate={discussCandidate}
              onCandidateFeedback={feedbackCandidate}
              candidateFeedbackRecipients={candidateFeedbackRecipients}
            />
            {!roleChatWorkspace ? (
              <div className="flex justify-end py-4">
                <Button variant="outline" onClick={() => openRoleChat()}>
                  <Trans>Refine in chat</Trans>
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        className={cn(
          workspaceBrief ? "hire-brief-view rk-scroll" : "contents",
          switchingRole && "hidden",
        )}
      >
        {workspaceBrief ? (
          <div className="hire-brief-top">
            <div>
              <h1>
                {recruitingWorkspaceView === "brief" ? (
                  <Trans>Job Brief</Trans>
                ) : (
                  <Trans>Client feedback</Trans>
                )}
              </h1>
              <p className="hire-brief-role" dir="auto">
                {inGroup ? (activeGroup?.name ?? activeSnapshot?.groupName) : active?.name}
              </p>
            </div>
            <Button
              variant="outline"
              className="hire-outline-button"
              onClick={() => openRecruitingView("results")}
            >
              <Trans>Back to results</Trans>
            </Button>
          </div>
        ) : null}
        <div className={workspaceBrief ? "hire-brief-grid" : "contents"}>
          <LinkFaviconsContext.Provider value={roleChatHidden ? null : linkFavicons}>
            <section
              ref={roleChatSection}
              id={roleChatId}
              hidden={roleChatHidden}
              inert={roleChatHidden}
              aria-label={t`Role conversation`}
              className={
                roleChatWorkspace
                  ? "hire-role-chat"
                  : workspaceFull
                    ? "hidden"
                    : workspaceBrief
                      ? "hire-chat-panel"
                      : "flex min-h-0 flex-1 flex-col"
              }
            >
              {roleChatWorkspace && roleChatOpen ? (
                <PaneResizeHandle
                  label={t`Resize chat`}
                  edge="start"
                  className="min-[941px]:block"
                  width={clampWidth(roleChatWidth, 320, roleChatMaxWidth)}
                  min={320}
                  max={roleChatMaxWidth}
                  onResize={setRoleChatWidth}
                  onReset={() => setRoleChatWidth(clampWidth(viewportWidth * 0.34, 320, 420))}
                />
              ) : null}
              {/* Inside main so the composer and its menus stay above it. */}
              {!mobileSidebarOpen ? (
                <div
                  data-testid="mobile-sidebar-swipe-edge"
                  aria-hidden="true"
                  className="absolute bottom-20 start-0 top-16 z-20 w-5 touch-none md:hidden"
                />
              ) : null}
              <div
                className={
                  workspaceBrief
                    ? "app-drag hire-panel-heading justify-between"
                    : "app-drag flex items-center justify-between border-b border-sidebar-border px-3 py-[17px] md:px-[22px] hire-pane-header"
                }
              >
                <div className="flex min-w-0 items-center gap-2">
                  {/* Collapsed bots sidebar: this header is the leading edge for window chrome. */}
                  {botsSidebarCollapsed && desktopBridge() ? <WindowChrome /> : null}
                  <button
                    type="button"
                    aria-label={t`Open navigation`}
                    onClick={() => setMobileSidebarOpen(true)}
                    className="app-no-drag grid h-8 w-8 shrink-0 place-items-center rounded-lg text-foreground/75 hover:bg-accent md:hidden"
                  >
                    <Menu size={19} strokeWidth={1.7} />
                  </button>
                  {botsSidebarCollapsed ? (
                    <button
                      type="button"
                      data-testid="restore-bots-sidebar"
                      aria-label={showToolActivity ? t`Show bots` : t`Show navigation`}
                      title={showToolActivity ? t`Show bots` : t`Show navigation`}
                      onClick={() => setBotsSidebarCollapsedPref(false)}
                      className="app-no-drag hidden h-8 w-8 shrink-0 place-items-center rounded-lg text-foreground/75 hover:bg-accent md:grid"
                    >
                      <PanelLeftOpen size={19} strokeWidth={1.7} aria-hidden="true" />
                    </button>
                  ) : null}
                  {showToolActivity ? (
                    <button
                      type="button"
                      data-testid="bot-settings-trigger"
                      onClick={() => setPanel(inGroup ? "group-settings" : "settings")}
                      className="app-no-drag flex min-w-0 items-center gap-3"
                    >
                      {inGroup ? (
                        <GroupAvatar
                          members={activeSnapshot?.members ?? activeGroup?.members ?? []}
                          size={26}
                        />
                      ) : active ? (
                        <BotAvatar
                          color={active.color}
                          identity={active.id}
                          size={26}
                          status={active.status}
                        />
                      ) : null}
                      <span className="min-w-0">
                        <span
                          className="block truncate text-[16px] font-medium text-foreground"
                          dir="auto"
                        >
                          {inGroup
                            ? (activeGroup?.name ?? activeSnapshot?.groupName ?? t`Group`)
                            : (active?.name ?? t`Select a bot`)}
                        </span>
                      </span>
                    </button>
                  ) : roleChatWorkspace ? (
                    <div className="hire-assistant-identity">
                      <Sparkles size={18} aria-hidden />
                      <div>
                        <strong>WeKruit</strong>
                        <span>
                          {emptyCrmChat
                            ? t`Role conversation`
                            : inGroup
                              ? (activeGroup?.name ?? activeSnapshot?.groupName)
                              : active?.name}
                        </span>
                      </div>
                    </div>
                  ) : workspaceBrief ? (
                    <div className="hire-assistant-identity">
                      <Sparkles size={18} aria-hidden />
                      <div>
                        <strong>WeKruit</strong>
                        <span>
                          {recruitingWorkspaceView === "brief" ? (
                            <Trans>Recruiting assistant</Trans>
                          ) : (
                            <Trans>Search refinement</Trans>
                          )}
                        </span>
                      </div>
                    </div>
                  ) : isRoleConversation(activeGroup) ? (
                    <div className="min-w-0">
                      <p className="text-xs leading-snug text-muted-foreground">
                        <Trans>Role conversation</Trans>
                      </p>
                      <h1
                        data-role-heading
                        className="recruiting-heading min-w-0 truncate text-[20px] leading-snug text-foreground sm:text-[22px]"
                        dir="auto"
                        title={activeGroup?.name ?? activeSnapshot?.groupName}
                      >
                        {activeGroup?.name ?? activeSnapshot?.groupName ?? t`Role conversation`}
                      </h1>
                    </div>
                  ) : (
                    <h1
                      className="recruiting-heading min-w-0 truncate text-[20px] leading-none text-foreground sm:text-[27px]"
                      dir="auto"
                    >
                      {newRoleVisit
                        ? t`New role`
                        : inGroup
                          ? (activeGroup?.name ?? activeSnapshot?.groupName ?? t`Role conversation`)
                          : t`Conversation`}
                    </h1>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {!showToolActivity ? <KruitWorkMenu onOpen={openRecruitingView} /> : null}
                  {!showToolActivity && isRoleConversation(activeGroup) ? (
                    <RoleDetailsMenu />
                  ) : null}
                  {roleChatWorkspace ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Collapse role chat`}
                      onClick={() => {
                        setRoleChatOpen(false);
                        requestAnimationFrame(() => roleChatTrigger.current?.focus());
                      }}
                    >
                      <X size={18} aria-hidden />
                    </Button>
                  ) : null}
                  {activeSnapshot?.threadId && !emptyCrmChat ? (
                    <button
                      type="button"
                      aria-label={t`Export conversation`}
                      title={t`Export conversation`}
                      disabled={exportingConversation}
                      aria-busy={exportingConversation}
                      className="app-no-drag grid h-[30px] w-[34px] place-items-center rounded-[9px] hover:bg-accent disabled:opacity-50"
                      onClick={async () => {
                        const target = inGroup ? { groupId: groupId! } : { botId: active!.id };
                        const title = inGroup
                          ? (activeGroup?.name ?? activeSnapshot.groupName ?? t`Group`)
                          : active!.name;
                        setExportingConversation(true);
                        try {
                          const { downloadConversation } = await import(
                            "../../lib/conversation-export"
                          );
                          await downloadConversation({
                            target,
                            isCurrent: () =>
                              Boolean(
                                userId &&
                                  bootstrapMe?.spaceId &&
                                  discussionScope.current.active &&
                                  userId === botsRefreshUser.current.id &&
                                  (selectedSpaceId() ?? bootstrapMe.spaceId) ===
                                    bootstrapMe.spaceId,
                              ),
                            title,
                            userName,
                            locale: i18n.locale,
                            agentName: (botId) =>
                              showToolActivity
                                ? (resolveTranscriptBot(botId ?? "")?.name ?? t`Agent`)
                                : "WeKruit",
                          });
                        } catch (error) {
                          setSendError(errorText(error, t`Could not export conversation`));
                        } finally {
                          setExportingConversation(false);
                        }
                      }}
                    >
                      <Download
                        size={18}
                        strokeWidth={1.6}
                        className="text-foreground/75"
                        aria-hidden
                      />
                    </button>
                  ) : null}
                  {activeSnapshot?.threadId && !workspaceBrief && !roleChatWorkspace ? (
                    <button
                      type="button"
                      aria-label={t`Recruiting`}
                      title={t`Recruiting`}
                      onClick={() => setPanel(panel === "recruiting" ? null : "recruiting")}
                      aria-pressed={panel === "recruiting"}
                      data-active={panel === "recruiting" ? "" : undefined}
                      className="app-no-drag grid h-[30px] w-[34px] place-items-center rounded-[9px] hover:bg-accent data-active:bg-accent"
                    >
                      <BriefcaseBusiness
                        size={18}
                        strokeWidth={1.6}
                        className="text-foreground/75"
                        aria-hidden
                      />
                    </button>
                  ) : null}
                  {showToolActivity && !inGroup && active ? (
                    <button
                      type="button"
                      title={t`Agent computer`}
                      onClick={() => {
                        const next = panel === "computer" ? null : "computer";
                        setPanel(next);
                        if (next === "computer" && active) {
                          // Refresh run/computer so Take control isn't stuck on a stale busyBotName.
                          void refreshThread(active.id).catch(() => undefined);
                        }
                      }}
                      data-active={panel === "computer" ? "" : undefined}
                      className="app-no-drag grid h-[30px] w-[34px] place-items-center rounded-[9px] hover:bg-accent data-active:bg-accent"
                    >
                      <Monitor size={18} strokeWidth={1.6} className="text-foreground/75" />
                    </button>
                  ) : null}
                </div>
              </div>
              {!model.botId && !groupId && !active && !activeGroup && initialBotsLoaded ? (
                <div className="grid flex-1 place-items-center">
                  <Button
                    onClick={() =>
                      showToolActivity ? setPanel("create") : navigate("/onboarding")
                    }
                  >
                    <Plus size={16} aria-hidden="true" />
                    {showToolActivity ? (
                      <Trans>Create new Bot</Trans>
                    ) : (
                      <Trans>Start recruiting</Trans>
                    )}
                  </Button>
                </div>
              ) : !activeSnapshot ? (
                <MessageSkeleton label={t`Loading…`} />
              ) : !showToolActivity &&
                groupId?.startsWith("recruiting-global-") &&
                !newRoleVisit &&
                !transcriptMessages.length &&
                !transcriptRunning && !sendingHere &&
                !activeSnapshot.olderCursor ? (
                <KruitWelcome
                  onExample={(text) =>
                    composerRef.current?.insertContext({ draftKey: composerDraftKey, text })
                  }
                />
              ) : (
                <RoleFeedbackContext.Provider value={inGroup && !emptyCrmChat ? {send:sendRoleText,refreshSignal:recruitingRefresh,latestRoundId,roleCalibrated,readCache:recruitingReadCache.current,readCacheScope:recruitingCacheScope} : null}>
                <LongSearchChoiceContext.Provider value={inGroup ? chooseLongSearch : null}>
                <AskPanelContext.Provider value={askPanel}>
                  <AskSuggestionContext.Provider value={askSuggestion}>
                    <Transcript
                      key={emptyCrmChat ? composerDraftKey : activeSnapshot?.threadId}
                      narrow={roleChatWorkspace || !showToolActivity}
                      visible={!roleChatHidden}
                      scrollRef={messageScroll}
                      scrollRequest={scrollRequest}
                      onScrollRequestHandled={clearScrollRequest}
                      artifactTarget={transcriptArtifactTarget}
                      messages={emptyCrmChat ? NO_ITEMS : transcriptMessages}
                      showToolActivity={showToolActivity}
                      olderCursor={emptyCrmChat || newRoleVisit ? null : (activeSnapshot?.olderCursor ?? null)}
                      loadingOlder={loadingOlder}
                      answerableAskMessageIds={emptyCrmChat ? NO_ITEMS : transcriptAskIds}
                      running={!emptyCrmChat && transcriptRunning}
                      tailPhase={
                        emptyCrmChat ? null : threadTailPhase(activeSnapshot ?? null, { sending: sendingHere })
                      }
                      workingBots={emptyCrmChat ? NO_ITEMS : workingBots}
                      workRuns={emptyCrmChat ? NO_ITEMS : workingRuns}
                      backgroundWork={emptyCrmChat ? NO_ITEMS : activeSnapshot?.backgroundWork}
                      onLoadOlder={loadOlder}
                      onOpenBot={openBot}
                      onAnswer={answerMessage}
                      onReply={replyTo}
                      onQuote={quoteFrom}
                      onReact={reactToMessage}
                      onJumpToMessage={jumpToReplyMessage}
                      onOpenPeerMessages={setPeerConversation}
                      memberName={resolveTranscriptMemberName}
                      peerBot={resolveTranscriptBot}
                      onRefresh={refreshActiveThread}
                      onBotChanged={refreshBots}
                      onAddRoutine={addSkillRoutine}
                      onContinue={() =>
                        void sendFromComposer(
                          continueMessageText(screenIsChinese(transcriptMessages)),
                          [],
                          crypto.randomUUID(),
                          true,
                        )
                      }
                      voiceReady={Boolean(voiceStatus?.ready)}
                      speakingMessageId={speakingMessageId}
                      onSpeak={speakMessage}
                      onOpenComputer={onOpenComputer}
                      onStopRun={stopRun}
                      workEstimate={workEstimate}
                      liveSearch={liveSearch}
                    />
                  </AskSuggestionContext.Provider>
                </AskPanelContext.Provider>
                </LongSearchChoiceContext.Provider>
                </RoleFeedbackContext.Provider>
              )}
              {showToolActivity && inGroup && composerRunning ? (
                <div className="flex flex-wrap gap-1 px-6 pb-2">
                  {currentRuns
                    .filter((run) => isActive(run.status))
                    .map((run) => {
                      const name = resolveTranscriptBot(run.botId)?.name ?? t`Agent`;
                      return (
                        <Button
                          key={run.id}
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t`Stop ${name}`}
                          disabled={sending}
                          onClick={() => stopRun(run.id)}
                        >
                          <Trans>Stop {name}</Trans>
                        </Button>
                      );
                    })}
                </div>
              ) : null}
              {resuming ? (
                <div
                  role="status"
                  className="px-6 pb-2 text-center text-[13px] text-muted-foreground"
                >
                  <Trans>Interrupted, resuming…</Trans>
                </div>
              ) : null}
              {recordingSkill ? (
                <div className="px-6 pb-2 text-center text-[13px] text-destructive">
                  <Trans>Teaching in progress. Stop teaching before sending a new message.</Trans>
                </div>
              ) : null}
              {active || activeGroup ? (
                <Composer
                  key={`${userId}:${bootstrapMe?.spaceId}:${composerDraftKey}:${showToolActivity ? "developer" : "recruiting"}`}
                  ref={composerRef}
                  draftKey={composerDraftKey}
                  onDraftInput={
                    emptyCrmChat
                      ? undefined
                      : inGroup && activeGroup
                        ? () => prepareConversation({ groupId: activeGroup.id })
                        : active
                          ? () => prepareConversation({ botId: active.id })
                          : undefined
                  }
                  contextKey={
                    selectedCorrespondence?.scope === correspondenceScope
                      ? JSON.stringify([
                          userId,
                          bootstrapMe?.spaceId,
                          selectedCorrespondence.reference.threadId,
                          selectedCorrespondence.reference.roleId,
                          selectedCorrespondence.reference.sourceId,
                          selectedCorrespondence.reference.providerMessageId,
                          selectedCorrespondence.reference.emailId,
                        ])
                      : undefined
                  }
                  enterToSend={enterToSend}
                  compact={!showToolActivity}
                  activeName={
                    emptyCrmChat
                      ? t`Role conversation`
                      : inGroup
                        ? (activeGroup?.name ?? activeSnapshot?.groupName)
                        : active?.name
                  }
                  running={
                    !emptyCrmChat &&
                    (composerRunning ||
                      Boolean(
                        activeSnapshot?.roleSearchActive ||
                          activeSnapshot?.approvalVerificationActive,
                      ) ||
                      (inGroup && workEstimate?.kind === "search"))
                  }
                  disabled={
                    Boolean(recordingSkill) ||
                    Boolean(openingCrmRole && !openingCrmRole.error) ||
                    (emptyCrmChat && !crmSelection?.crmRoleId)
                  }
                  pendingAttachments={
                    emptyCrmChat
                      ? attachmentsForThread(pendingAttachments, composerDraftKey)
                      : activePendingAttachments
                  }
                  attachmentNotice={attachmentNotice}
                  onRemoveSkippedAttachment={removeSkippedAttachment}
                  sendError={sendError}
                  runError={emptyCrmChat ? null : displayedRunError}
                  runErrorId={emptyCrmChat ? null : displayedRunErrorId}
                  onRunErrorPresented={handleRunErrorPresented}
                  onDismissError={dismissComposerError}
                  onRetry={() => {
                    dismissComposerError();
                    if (runErrorNeedsReconnect && bootstrapMe?.isDeploymentOwner === true) {
                      openSettings("models");
                      return;
                    }
                    if (runErrorComputerBotId) {
                      void rpc.computer
                        .reset({ botId: runErrorComputerBotId })
                        .then(() =>
                          sendFromComposer(
                            retryMessageText(screenIsChinese(transcriptMessages)),
                            [],
                            crypto.randomUUID(),
                            true,
                          ),
                        )
                        .catch((error: unknown) =>
                          setSendError(errorText(error, t`Could not reset the computer.`)),
                        );
                      return;
                    }
                    void sendFromComposer(
                      retryMessageText(screenIsChinese(transcriptMessages)),
                      [],
                      crypto.randomUUID(),
                      true,
                    );
                  }}
                  retryLabel={
                    runErrorNeedsReconnect
                      ? t`Reconnect`
                      : runErrorComputerBotId
                        ? t`Reset computer`
                        : undefined
                  }
                  sending={sending}
                  fileInputRef={fileInputRef}
                  onAttachmentPick={
                    emptyCrmChat
                      ? (files) => onAttachmentPick(files, composerDraftKey)
                      : onAttachmentPick
                  }
                  onRemoveAttachment={removeAttachment}
                  onSend={sendFromComposer}
                  onStop={async () => {
                    await stopRun();
                    if (workEstimate?.kind === "search") setRecruitingRefresh((value) => value + 1);
                  }}
                  onStopAll={() => stopRun(undefined, "all")}
                  hasBackgroundWork={
                    Boolean(activeSnapshot?.backgroundTasks?.length) ||
                    Boolean(workEstimate) ||
                    Boolean(activeSnapshot?.activeRuns?.length)
                  }
                  onVoice={
                    !emptyCrmChat &&
                    !inGroup &&
                    active &&
                    (voiceStatus?.ready || bootstrapMe?.isDeploymentOwner === true)
                      ? () => {
                          if (!userId || !bootstrapMe?.spaceId) return;
                          if (!voiceStatus?.ready) {
                            openSettings("voice");
                            return;
                          }
                          startCall({
                            userId,
                            spaceId: bootstrapMe.spaceId,
                            botId: active.id,
                            botName: active.name,
                            botColor: active.color,
                            transcribe: voiceStatus ? Boolean(voiceStatus.transcribe) : undefined,
                          });
                        }
                      : undefined
                  }
                  artifactTarget={transcriptArtifactTarget}
                  replyTarget={emptyCrmChat ? null : activeReplyTarget}
                  replyQuote={emptyCrmChat ? null : activeReplyQuote}
                  replyTargetName={emptyCrmChat ? undefined : replyTargetName}
                  onClearReply={clearReply}
                  suggestion={askSuggestion?.text}
                  suggestionMessageId={askSuggestion?.messageId}
                  mentionTargets={showToolActivity ? composerMentionTargets : []}
                  agentSkills={agentSkills}
                  onSlashOpen={refreshAgentSkills}
                  onSlashAction={
                    showToolActivity
                      ? (action) => {
                          if (action === "chat-settings") {
                            setPanel(inGroup ? "group-settings" : "settings");
                            return;
                          }
                          if (action === "settings-general") {
                            openSettings("general");
                            return;
                          }
                          if (action === "settings-usage") {
                            openSettings("usage");
                          }
                        }
                      : undefined
                  }
                />
              ) : !initialBotsLoaded ? (
                <div
                  aria-hidden="true"
                  className="mx-6 mb-6 h-[54px] rounded-3xl border border-border bg-background"
                />
              ) : null}
            </section>
          </LinkFaviconsContext.Provider>
          {workspaceBrief && activeSnapshot?.threadId ? (
            <aside aria-label={t`Saved role summary`}>
              {recruitingWorkspaceView === "feedback" ? (
                <CalibrationRoundCard
                  conversation={inGroup ? { groupId: groupId! } : { botId: active!.id }}
                  refreshSignal={recruitingRefresh}
                  readCache={recruitingReadCache.current}
                  readCacheScope={recruitingCacheScope}
                  onSend={sendRoleText}
                />
              ) : null}
              <RecruitingPanel
                onAskChat={(text) => openRoleChat(text)}
                onImportFile={importCandidates}
              onAddCandidate={(text) => void sendRoleRequest(text)}
                workspaceRead={currentWorkspaceRead}
                key={`${userId}:${bootstrapMe?.spaceId}:${activeSnapshot.threadId}:summary`}
                presentation="workspace"
                summary={recruitingWorkspaceView === "brief" ? "brief" : "feedback"}
                readCache={recruitingReadCache.current}
                readCacheScope={recruitingCacheScope}
                threadId={activeSnapshot.threadId}
                botId={inGroup ? undefined : active?.id}
                refreshSignal={recruitingRefresh}
                showDiagnostics={false}
                onClose={() => openRecruitingView("conversation")}
              />
            </aside>
          ) : null}
        </div>
      </div>
      {roleBriefOpen && activeSnapshot?.threadId ? (
        <aside
          aria-label={t`Job brief`}
          className="hire-role-chat hire-role-brief rk-scroll overflow-y-auto"
        >
          <PaneResizeHandle
            label={t`Resize job brief`}
            edge="start"
            className="min-[941px]:block"
            width={clampWidth(roleChatWidth, 320, roleChatMaxWidth)}
            min={320}
            max={roleChatMaxWidth}
            onResize={setRoleChatWidth}
            onReset={() => setRoleChatWidth(clampWidth(viewportWidth * 0.34, 320, 420))}
          />
          <RecruitingPanel
            key={`${userId}:${bootstrapMe?.spaceId}:${activeSnapshot.threadId}:brief`}
            onAskChat={(text) => openRoleChat(text)}
            workspaceRead={currentWorkspaceRead}
            presentation="workspace"
            summary="brief"
            readCache={recruitingReadCache.current}
            readCacheScope={recruitingCacheScope}
            threadId={activeSnapshot.threadId}
            botId={inGroup ? undefined : active?.id}
            refreshSignal={recruitingRefresh}
            showDiagnostics={false}
            onClose={() => closeRoleBrief()}
          />
        </aside>
      ) : null}
    </main>
    </RoleActionsContext.Provider>
    </DraftFeedbackContext.Provider>
  );
}

/** A saved request whose search still runs or still has people to find. */
function searchingInChat(progress: RecruitingRequestProgress) {
  return Boolean(progress.activeSearchRunId || (!progress.stopped && (progress.remaining ?? 0) > 0));
}
