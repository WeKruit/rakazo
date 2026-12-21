import { isRoleConversation } from "../../shared/role-conversation";
import { withFeatureMessages } from "../../shared/i18n";
import { computerLabel, DesktopKindEmptyState } from "./computer-presentation";

const ShellPanelContent = lazyPanel(() =>
  withFeatureMessages(() => import("./ShellPanelContent")).then((m) => m.ShellPanelContent),
);

import { ShellConversation } from "./ShellConversation";

const ShellOverlays = lazyPanel(() => import("./ShellOverlays").then((m) => m.ShellOverlays));
const RecruitingRolesDirectory = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/RecruitingRolesDirectory")).then(
    (module) => module.RecruitingRolesDirectory,
  ),
);
const CompanyContext = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/CompanyContext")).then(
    (module) => module.CompanyContext,
  ),
);

import { ShellSidebar } from "./ShellSidebar";
import { useShellController } from "./useShellController";

export type { ComposerHandle } from "./Composer";
export { Composer, candidateReferenceText } from "./Composer";

import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerReleaseReason, RecruitingAccountViewOutput } from "@rakazo/contracts";
import { RECRUITING_GLOBAL_AGENT_NAME } from "@rakazo/core";
import { AvatarStyleProvider, BotAvatar, Button } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ComponentProps } from "react";
import { useCallback, useEffect, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { canBrowseAdminPool, isAccountRecruitingView } from "../../shared/recruiting-read-view";
import { rpc } from "../../shared/rpc";

const ComputerMaintenanceActions = lazyPanel(() =>
  import("../../shared/components/ComputerMaintenanceActions").then((m) => m.ComputerMaintenanceActions),
);

const ComputerUpdateProgress = lazyPanel(() =>
  withFeatureMessages(() => import("../../shared/components/ComputerUpdateProgress")).then(
    (m) => (props: ComponentProps<typeof m.ComputerUpdateProgress>) => (
      <m.ComputerUpdateProgress {...props} />
    ),
  ),
);
const CallCard = lazyPanel(() => import("../../shared/components/call/CallCard").then((m) => m.CallCard));

import { lazyPanel } from "../../shared/components/ErrorBoundary";

const TeachCaptureOverlay = lazyPanel(() =>
  import("../../shared/components/teach/TeachCaptureOverlay").then((m) => m.TeachCaptureOverlay),
);
const TeachComputerOverlayControl = lazyPanel(() =>
  import("../../shared/components/teach/TeachComputerOverlay").then((m) => m.TeachComputerOverlayControl),
);
const TeachRecordingChrome = lazyPanel(() =>
  import("../../shared/components/teach/TeachRecordingChrome").then((m) => m.TeachRecordingChrome),
);
const TeachStopButton = lazyPanel(() =>
  import("../../shared/components/teach/TeachRecordingChrome").then((m) => m.TeachStopButton),
);

import { BOTS_SIDEBAR_EDGE_DRAG_PX } from "../../shared/bots-sidebar-pref";
import { screenIframeSandbox } from "../../shared/computer-screen";
import { computerTakeoverBlocked } from "../../shared/thread-events";

const HostComputerPrompt = lazyPanel(() =>
  withFeatureMessages(() => import("../settings/HostComputerPrompt")).then((m) => m.HostComputerPrompt),
);

import { ServerRetryStatus } from "../../shared/components/ServerRetryStatus";
import { ResizableSidePanel } from "./ResizableSidePanel";
import { RecruitingAnalyticsPanel as RecruitingAnalytics } from "../recruiting/RecruitingAnalyticsPanel";
import { writeShortlistWeekFilter } from "../recruiting/dashboard-drilldown";
import { RecruitingDetailProvider } from "../recruiting/detail";
import type { SchedulingPlanHandoff } from "../recruiting/SchedulingPlan";
import { OpenConnectionsContext, RecruitingReadCacheContext } from "../recruiting/shared";
import {
  HandoffSourceContext,
  handoffSourceFor,
  RoleAttentionContext,
  roleAttentionFor,
} from "./handoff-source";
import { KruitDock } from "./KruitDock";
import { RecruitingChatContextProvider } from "./recruiting-chat-context";
import { StackedConversation } from "./StackedConversation";
import { stackedConversationTarget } from "./stacked-conversation-target";

const CreateGroupForm = lazyPanel(() =>
  withFeatureMessages(() => import("./GroupPanel")).then((module) => module.CreateGroupForm),
);

const ComputerWorkspace = lazyPanel(() =>
  import("../../shared/components/computer/ComputerWorkspace").then((module) => module.ComputerWorkspace),
);
const HomeDashboard = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/HomeDashboard")).then(
    (module) => module.HomeDashboard,
  ),
);

const TodoPage = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/TodoPage")).then((module) => module.TodoPage),
);

const AccountRecruitingView = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/AccountRecruitingView")).then(
    (module) => module.AccountRecruitingView,
  ),
);

const RecruitingCorrespondence = lazyPanel(() =>
  withFeatureMessages(() => import("../recruiting/RecruitingCorrespondence")).then(
    (module) => (props: ComponentProps<typeof module.RecruitingCorrespondence>) => (
      <module.RecruitingCorrespondence {...props} />
    ),
  ),
);

export { eventChangesRecruitingPanel } from "./useShellController";

const MOBILE_SIDEBAR_SWIPE_EDGE_PX = 32;
const MOBILE_SIDEBAR_SWIPE_DISTANCE_PX = 56;

export function ShellPage() {
  // A waiting conversation opened from the corner, stacked over the current page.
  const [stacked, setStacked] = useState<{
    groupId: string;
    messageId?: string;
  } | null>(null);
  // A card answered in the stacked conversation changes what waits on the recruiter; the pages
  // under it (Today, To-do) read again when it closes.
  const [stackedClosed, setStackedClosed] = useState(0);
  const location = useLocation();
  const visit = (location.state as { roleOpeningVisit?: string } | null)?.roleOpeningVisit ?? location.key;
  const model = useShellController(stacked ? null : visit);
  const openDeliveredRole = (id: string) => {
    setStacked(null);
    model.openDeliveredRole(id);
  };
  const [accountParams] = useSearchParams();
  const accountView =
    !model.showToolActivity &&
    model.panel !== "create-group" &&
    isAccountRecruitingView(accountParams.get("view")) &&
    ((!model.groupId &&
      !(model.active && ["sequence", "interview"].includes(accountParams.get("view") ?? ""))) ||
      accountParams.has("role"));
  const analyticsView =
    !model.showToolActivity &&
    model.panel !== "create-group" &&
    model.recruitingWorkspaceView === "analytics";
  const rolesDirectoryView =
    !model.showToolActivity &&
    model.panel !== "create-group" &&
    accountParams.get("view") === "roles";
  const todoView =
    !model.showToolActivity &&
    model.panel !== "create-group" &&
    accountParams.get("view") === "todo";
  const companyId =
    !model.showToolActivity &&
    model.panel !== "create-group" &&
    accountParams.get("view") === "company"
      ? accountParams.get("company")
      : null;
  const roleCorrespondencePage =
    !model.showToolActivity &&
    model.panel !== "create-group" &&
    !model.crmMode &&
    Boolean(model.groupId) &&
    !accountParams.has("role") &&
    ["inbox", "sequence"].includes(model.recruitingWorkspaceView);
  const { t } = useLingui();
  const openStacked = useCallback(
    (groupId: string, messageId?: string) =>
      setStacked(messageId ? { groupId, messageId } : { groupId }),
    [],
  );
  const {
    navigate,
    session,
    userId,
    groups,
    rosterFromSaved,
    bots,
    botSections,
    setNewRoleSourceId,
    newRoleDescription,
    setNewRoleDescription,
    snapshot,
    sending,
    sendError,
    attachmentNotice,
    setAttachmentNotice,
    removeSkippedAttachment,
    panel,
    recruitingRefresh,
    accountRecruitingRefresh,
    recruitingReadCache,
    setPanel,
    teachBusy,
    computer,
    setPluginsOpen,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    mobileSidebarSwipeRef,
    botsSidebarCollapsed,
    botsSidebarEdgeDragRef,
    booting,
    bootstrapMe,
    setBootstrapMe,
    showToolActivity,
    visibleSidebarWidth,
    computerOpen,
    setComputerOpen,
    computerViewport,
    active,
    computerBot,
    activeGroup,
    roleSourceGroup,
    canCreateRoleFrom,
    roleCrewBots,
    recordingSkill,
    refreshThread,
    activeSnapshot,
    recruitingWorkspaceView,
    homeView,
    knownThreadId,
    recruitingCacheScope,
    workspaceFull,
    workspaceBrief,
    setSelectedSchedulingPlan,
    selectCorrespondence,
    chatContextApi,
    recruitingDetail,
    openRoleChat,
    sendRoleRequest,
    composerRunning,
    transcriptMessages,
    transcriptArtifactTarget,
    saveSequenceDraft,
    shellReady,
    onAttachmentPick,
    removeAttachment,
    stopRun,
    stopTeaching,
    refreshActiveTeaching,
    createGroup,
    setBotsSidebarCollapsedPref,
    openSettings,
    refreshComputerFor,
    openComputer,
    releaseComputer,
    embeddedScreenUrl,
    hasControl,
    computerScreenError,
    newRoleAttachmentKey,
    newRoleAttachments,
    roleCreationError,
  } = model;
  // The staff directory owns a separate, read-only Kruit. No customer thread or draft crosses in.
  const adminView = accountView && accountParams.get("view") === "admin";
  const accountSpace = userId && bootstrapMe?.userId === userId ? bootstrapMe.spaceId : undefined;
  const accountKey = JSON.stringify([userId, accountSpace]);
  const staff = canBrowseAdminPool(userId, bootstrapMe, rosterFromSaved);
  const staffPage = adminView && staff;
  const stackedGroup =
    stacked && !adminView ? groups.find((group) => group.id === stacked.groupId) : undefined;
  useEffect(() => {
    if (adminView) setStacked(null);
  }, [adminView]);
  // A role's chat shows Kruit beside it, so both conversations stay in reach and labelled. A new
  // role's empty chat shows only the new role until its first message.
  const kruitBesideRole =
    !showToolActivity &&
    model.recruitingWorkspaceView === "conversation" &&
    isRoleConversation(activeGroup) &&
    model.viewportWidth >= 1024 &&
    activeSnapshot &&
    (transcriptMessages.length || activeSnapshot.olderCursor)
      ? groups.find((group) => group.id.startsWith("recruiting-global-"))
      : undefined;
  const handoffSource = useCallback(
    (threadId: string) => handoffSourceFor(groups, threadId),
    [groups],
  );
  const roleAttention = useCallback(
    (groupId: string) => roleAttentionFor(groups, groupId),
    [groups],
  );
  const openConnections = useCallback(() => setPluginsOpen(true), [setPluginsOpen]);
  // A link to a moment in another conversation, as Kruit cites it, opens stacked from the right.
  useEffect(() => {
    if (adminView) return;
    function openLinkedConversation(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.(
        ".rk-chat-markdown a[href], a[href][data-stacked-conversation]",
      );
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const target = stackedConversationTarget(anchor.href, window.location.origin);
      if (!target || !groups.some((group) => group.id === target.groupId)) return;
      event.preventDefault();
      event.stopPropagation();
      openStacked(target.groupId, target.messageId);
    }
    document.addEventListener("click", openLinkedConversation, true);
    return () => document.removeEventListener("click", openLinkedConversation, true);
  }, [groups, openStacked, adminView]);
  const roleCreationForm = (
    <CreateGroupForm
      key={JSON.stringify([
        showToolActivity ? "group" : roleSourceGroup?.id,
        showToolActivity ? "" : newRoleDescription,
        roleCreationError,
      ])}
      bots={showToolActivity ? bots : roleCrewBots}
      recruiting={!showToolActivity}
      initialDescription={newRoleDescription}
      initialError={roleCreationError}
      attachments={showToolActivity ? undefined : newRoleAttachments}
      attachmentNotice={attachmentNotice}
      onRemoveSkippedAttachment={removeSkippedAttachment}
      onAttachmentPick={
        showToolActivity ? undefined : (files) => onAttachmentPick(files, newRoleAttachmentKey)
      }
      onRemoveAttachment={(id) => {
        const attachment = newRoleAttachments.find((item) => item.id === id);
        if (attachment) removeAttachment(attachment);
      }}
      onCancel={() => {
        for (const attachment of newRoleAttachments) removeAttachment(attachment);
        setAttachmentNotice([]);
        setPanel(null);
        setNewRoleSourceId(null);
        setNewRoleDescription("");
      }}
      onCreate={(input) => {
        if (
          !showToolActivity &&
          (!roleSourceGroup ||
            !canCreateRoleFrom(roleSourceGroup.id) ||
            roleCrewBots.length !== roleSourceGroup.members.length ||
            input.botIds.length !== roleSourceGroup.members.length ||
            !input.botIds.every((id, index) => id === roleSourceGroup.members[index]?.botId))
        ) {
          throw new Error(t`The recruiting team changed. Open the role again.`);
        }
        return createGroup(input);
      }}
    />
  );

  const reviewSchedulingPlan = (handoff: SchedulingPlanHandoff) => {
    if (handoff.plan.threadId !== knownThreadId) return;
    // A booking for someone who never wrote has no email to open it from.
    if (!handoff.plan.originalEmail) return openRoleChat(handoff.text);
    setSelectedSchedulingPlan({
      scope: recruitingCacheScope,
      threadId: handoff.plan.threadId,
      emailId: handoff.plan.originalEmail.emailId,
      id: handoff.plan.id,
    });
    openRoleChat(handoff.text);
  };

  // biome-ignore format: ponytail: preserve the native console markup when sharing this shell.
  const renderCorrespondence = (
    page?: RecruitingAccountViewOutput["items"][number],
  ) =>
    knownThreadId &&
    ["sequence", "inbox", "interview"].includes(recruitingWorkspaceView) ? (
      <RecruitingCorrespondence
        view={recruitingWorkspaceView as "sequence" | "inbox" | "interview"}
        page={page}
        messages={transcriptMessages}
        artifactTarget={transcriptArtifactTarget}
        threadId={knownThreadId}
        onEmailSelection={selectCorrespondence}
        onReviewSchedulingPlan={reviewSchedulingPlan}
        outreachBotIds={(activeSnapshot?.members ?? [])
          .filter((member) => member.name === "Outreach")
          .map((member) => member.botId)}
        onConversation={(text) => {
          openRoleChat(text);
        }}
        onRequest={(text) => void sendRoleRequest(text)}
        onCheckService={async (text) => {
          const accepted = await model.sendRoleText(text);
          if (accepted) openRoleChat();
          return accepted;
        }}
        onOpenConnections={openConnections}
        onSaveDraft={saveSequenceDraft}
        refreshSignal={recruitingRefresh}
        readCache={recruitingReadCache.current}
        readCacheScope={recruitingCacheScope}
      />
    ) : null;
  // Account pages show every role, so they also revalidate on changes outside the open conversation.
  const accountRefreshSignal = recruitingRefresh + accountRecruitingRefresh + stackedClosed;
  const accountPage = (
    <AccountRecruitingView
      key={accountKey}
      accountKey={accountKey}
      spaceId={accountSpace}
      groupId={model.groupId}
      groups={groups}
      bots={bots}
      isAdmin={staff}
      refreshSignal={accountRefreshSignal}
      onOpenNavigation={() => {
        setBotsSidebarCollapsedPref(false);
        setMobileSidebarOpen(true);
      }}
      onOpenConnections={openConnections}
    />
  );
  // A role's Emails page is the account's, showing only that role, inside the role's own page.
  const emailsRoleId = model.currentWorkspaceRead?.workspace?.role.id;
  const roleEmailsPage = emailsRoleId ? (
    <AccountRecruitingView
      key={`${accountKey}:${emailsRoleId}`}
      accountKey={accountKey}
      spaceId={accountSpace}
      groups={groups}
      bots={bots}
      roleId={emailsRoleId}
      refreshSignal={accountRefreshSignal}
      onOpenNavigation={() => {
        setBotsSidebarCollapsedPref(false);
        setMobileSidebarOpen(true);
      }}
      onOpenConnections={openConnections}
    />
  ) : (
    <p role="status" className="p-4 text-sm text-muted-foreground md:p-8">
      <Trans>Loading role…</Trans>
    </p>
  );
  const shell = (
    <div
      data-testid="shell-root"
      data-ready={shellReady}
      data-product-view={showToolActivity ? "developer" : "recruiting"}
      className="relative flex h-full min-w-0 overflow-clip bg-background text-foreground/90"
      onTouchStartCapture={(event) => {
        if (
          staffPage ||
          mobileSidebarOpen ||
          event.touches.length !== 1 ||
          window.matchMedia("(min-width: 768px)").matches
        ) {
          mobileSidebarSwipeRef.current = null;
          return;
        }
        const touch = event.touches[0];
        if (!touch) return;
        const rtl = document.documentElement.getAttribute("dir") === "rtl";
        const startsAtEdge = rtl
          ? touch.clientX >= window.innerWidth - MOBILE_SIDEBAR_SWIPE_EDGE_PX
          : touch.clientX <= MOBILE_SIDEBAR_SWIPE_EDGE_PX;
        mobileSidebarSwipeRef.current = startsAtEdge
          ? { startX: touch.clientX, startY: touch.clientY }
          : null;
      }}
      onTouchEndCapture={(event) => {
        const swipe = mobileSidebarSwipeRef.current;
        mobileSidebarSwipeRef.current = null;
        const touch = event.changedTouches[0];
        if (
          !swipe ||
          !touch ||
          mobileSidebarOpen ||
          window.matchMedia("(min-width: 768px)").matches
        ) {
          return;
        }
        const rtl = document.documentElement.getAttribute("dir") === "rtl";
        const horizontal = rtl ? swipe.startX - touch.clientX : touch.clientX - swipe.startX;
        const vertical = Math.abs(touch.clientY - swipe.startY);
        if (horizontal >= MOBILE_SIDEBAR_SWIPE_DISTANCE_PX && horizontal > vertical * 1.25) {
          setMobileSidebarOpen(true);
        }
      }}
      onTouchCancelCapture={() => {
        mobileSidebarSwipeRef.current = null;
      }}
    >
      <ServerRetryStatus />
      {showToolActivity ? (
        <ComputerUpdateProgress
          onCompleted={() => {
            if (active) void refreshThread(active.id);
          }}
        />
      ) : null}
      {showToolActivity && bootstrapMe !== undefined ? (
        <HostComputerPrompt initialMe={bootstrapMe ?? undefined} onMeUpdated={setBootstrapMe} />
      ) : null}
      {mobileSidebarOpen && !staffPage ? (
        <button
          type="button"
          aria-label={t`Close navigation`}
          onClick={() => setMobileSidebarOpen(false)}
          className="absolute inset-y-0 end-0 start-[min(calc(100%-48px),316px)] z-30 bg-overlay md:hidden"
        />
      ) : null}
      {staffPage ? null : <ShellSidebar model={model} />}
      {showToolActivity || adminView ? null : (
        // The open phone navigation covers the page; the dock stays mounted but out of its way.
        <div className={mobileSidebarOpen ? "hidden" : "contents"}>
          <KruitDock
            groups={groups}
            savedCopy={rosterFromSaved}
            besideGroupId={kruitBesideRole?.id}
            groupId={model.groupId}
            chatting={
              model.recruitingWorkspaceView === "conversation" ||
              model.workspaceBrief ||
              (model.roleChatWorkspace && !model.roleChatHidden)
            }
            onOpen={(id) => openStacked(id)}
          />
        </div>
      )}
      {stackedGroup ? (
        <StackedConversation
          draftsDisabled={model.draftsDisabled}
          attachments={model}
          visit={visit}
          onRoleDelivered={openDeliveredRole}
          key={`${accountKey}:${stackedGroup.roleId}:${stackedGroup.id}:${stacked?.messageId ?? ""}`}
          selectionScope={accountSpace && stackedGroup.roleId
            ? { account: accountKey, roleId: stackedGroup.roleId } : undefined}
          groupId={stackedGroup.id}
          messageId={stacked?.messageId}
          title={
            stackedGroup.id.startsWith("recruiting-global-")
              ? RECRUITING_GLOBAL_AGENT_NAME
              : stackedGroup.name
          }
          bots={bots}
          onBack={() => {
            setStacked(null);
            setStackedClosed((value) => value + 1);
          }}
          onOpenFull={() => {
            setStacked(null);
            setPanel(null);
            setMobileSidebarOpen(false);
            navigate(
              `/app/g/${encodeURIComponent(stackedGroup.id)}?view=conversation${
                stacked?.messageId ? `&m=${encodeURIComponent(stacked.messageId)}` : ""
              }`,
            );
          }}
        />
      ) : null}

      {/* The full-screen computer covers the sidebar, so its edge must not catch clicks there. */}
      {staffPage || computerOpen || booting || !botsSidebarCollapsed ? null : (
        <button
          type="button"
          data-testid="bots-sidebar-edge"
          aria-label={
            showToolActivity
              ? botsSidebarCollapsed
                ? t`Show bots`
                : t`Hide bots`
              : botsSidebarCollapsed
                ? t`Show navigation`
                : t`Hide navigation`
          }
          aria-pressed={!botsSidebarCollapsed}
          className="absolute inset-y-0 start-0 z-50 hidden w-2 cursor-ew-resize touch-none border-0 bg-transparent p-0 md:block"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            botsSidebarEdgeDragRef.current = {
              startX: event.clientX,
              mode: botsSidebarCollapsed ? "expand" : "collapse",
            };
          }}
          onPointerMove={(event) => {
            const drag = botsSidebarEdgeDragRef.current;
            if (!drag) return;
            const rtl =
              typeof document !== "undefined" &&
              document.documentElement.getAttribute("dir") === "rtl";
            const delta = rtl ? drag.startX - event.clientX : event.clientX - drag.startX;
            if (drag.mode === "expand" && delta >= BOTS_SIDEBAR_EDGE_DRAG_PX) {
              botsSidebarEdgeDragRef.current = null;
              setBotsSidebarCollapsedPref(false);
            } else if (drag.mode === "collapse" && delta <= -BOTS_SIDEBAR_EDGE_DRAG_PX) {
              botsSidebarEdgeDragRef.current = null;
              setBotsSidebarCollapsedPref(true);
            }
          }}
          onPointerUp={(event) => {
            const drag = botsSidebarEdgeDragRef.current;
            botsSidebarEdgeDragRef.current = null;
            if (!drag) return;
            if (Math.abs(event.clientX - drag.startX) < BOTS_SIDEBAR_EDGE_DRAG_PX) {
              setBotsSidebarCollapsedPref(!botsSidebarCollapsed);
            }
          }}
          onPointerCancel={() => {
            botsSidebarEdgeDragRef.current = null;
          }}
        />
      )}

      {homeView && !accountView && !analyticsView ? (
        <HomeDashboard
          userName={session.data?.user.name}
          loadingRoles={!bootstrapMe && groups.length === 0}
          onOpenWork={model.openRecruitingView}
          groups={groups}
          readCache={recruitingReadCache.current}
          readCacheScope={
            userId && bootstrapMe?.spaceId
              ? JSON.stringify([userId, bootstrapMe.spaceId])
              : undefined
          }
          refreshSignal={accountRefreshSignal}
          onOpenRole={(id, view = "results", filter, eventId) =>
            navigate(
              `/app/g/${id}?${writeShortlistWeekFilter(new URLSearchParams({ view, ...(eventId ? { event: eventId } : {}) }), filter)}`,
            )
          }
          onNavigate={(href) => navigate(href)}
          navigationCollapsed={botsSidebarCollapsed}
          onOpenNavigation={() => {
            setBotsSidebarCollapsedPref(false);
            setMobileSidebarOpen(true);
          }}
        />
      ) : null}
      {/* Keep the composer's z-index inside the chat so phone overlays like the side panel cover it. */}
      {companyId ? (
        <CompanyContext
          key={JSON.stringify([userId, bootstrapMe?.spaceId, companyId])}
          sectionId={companyId}
          roles={groups.filter(
            (group) => group.sectionId === companyId && isRoleConversation(group),
          )}
          refreshSignal={accountRefreshSignal}
          onOpenRole={(id) => navigate(`/app/g/${id}?view=results`)}
          onOpenNavigation={() => {
            setBotsSidebarCollapsedPref(false);
            setMobileSidebarOpen(true);
          }}
        />
      ) : todoView ? (
        <TodoPage
          groups={groups}
          readCache={recruitingReadCache.current}
          readCacheScope={
            userId && bootstrapMe?.spaceId
              ? JSON.stringify([userId, bootstrapMe.spaceId])
              : undefined
          }
          refreshSignal={accountRefreshSignal}
          onNavigate={(href) => navigate(href)}
          navigationCollapsed={botsSidebarCollapsed}
          onOpenNavigation={() => {
            setBotsSidebarCollapsedPref(false);
            setMobileSidebarOpen(true);
          }}
        />
      ) : rolesDirectoryView ? (
        <RecruitingRolesDirectory
          key={JSON.stringify([userId, bootstrapMe?.spaceId])}
          spaceId={bootstrapMe?.spaceId}
          groups={groups}
          loadingRoles={!bootstrapMe && groups.length === 0}
          readCache={recruitingReadCache.current}
          readCacheScope={
            userId && bootstrapMe?.spaceId
              ? JSON.stringify([userId, bootstrapMe.spaceId])
              : undefined
          }
          onRolesChanged={() => void model.refreshBots(true)}
          refreshSignal={accountRefreshSignal}
          clientOf={(groupId) => {
            const sectionId = groups.find((group) => group.id === groupId)?.sectionId;
            return botSections.find((section) => section.id === sectionId)?.name;
          }}
          onNavigate={navigate}
          onOpenNavigation={() => {
            setBotsSidebarCollapsedPref(false);
            setMobileSidebarOpen(true);
          }}
        />
      ) : analyticsView ? (
        <main className="rk-scroll min-h-0 min-w-0 flex-1 overflow-y-auto bg-background">
          <div className="mx-auto w-full max-w-[1440px] p-4 md:p-8">
            <Button variant="ghost" onClick={() => model.openRecruitingView("inbox")}>
              <Trans>Back to emails</Trans>
            </Button>
            {model.groupId &&
            !accountParams.has("role") &&
            !model.currentWorkspaceRead?.workspace?.role.id ? (
              <p role="status">
                <Trans>Loading role…</Trans>
              </p>
            ) : (
              <RecruitingAnalytics
                scopeRoleId={
                  !accountParams.has("role")
                    ? model.currentWorkspaceRead?.workspace?.role.id
                    : undefined
                }
                accountKey={JSON.stringify([userId, bootstrapMe?.spaceId])}
                load={rpc.recruiting.analytics}
                onOpenRole={(roleId) =>
                  navigate(`/app?${new URLSearchParams({ view: "inbox", role: roleId })}`)
                }
              />
            )}
          </div>
        </main>
      ) : accountView ? (
        accountPage
      ) : (
        <>
          {kruitBesideRole && stackedGroup?.id !== kruitBesideRole.id ? (
            <StackedConversation
              draftsDisabled={model.draftsDisabled}
              attachments={model}
              visit={stacked ? null : visit}
              onRoleDelivered={openDeliveredRole}
              key={kruitBesideRole.id}
              docked
              groupId={kruitBesideRole.id}
              title={RECRUITING_GLOBAL_AGENT_NAME}
              subtitle={t`All roles`}
              bots={bots}
              onBack={() => undefined}
              onOpenFull={() =>
                navigate(`/app/g/${encodeURIComponent(kruitBesideRole.id)}?view=conversation`)
              }
            />
          ) : null}
          <ShellConversation
            reviewSchedulingPlan={reviewSchedulingPlan}
            model={model}
            roleCreationForm={roleCreationForm}
            nativeCorrespondence={renderCorrespondence()}
            primaryPage={roleCorrespondencePage ? roleEmailsPage : undefined}
          />
        </>
      )}

      {model.call ? (
        <CallCard
          userId={userId}
          spaceId={bootstrapMe?.spaceId}
          onSettings={
            bootstrapMe?.isDeploymentOwner === true ? () => openSettings("voice") : undefined
          }
        />
      ) : null}

      {staffPage ? null : (
        <ResizableSidePanel
          botsSidebarWidth={visibleSidebarWidth}
          open={Boolean(
            recruitingDetail.current ||
              (!workspaceFull &&
                !(workspaceBrief && panel === "recruiting") &&
                panel &&
                (active || activeGroup || panel === "create")),
          )}
          panel={recruitingDetail.current ? "recruiting-detail" : (panel ?? "closed")}
        >
          {recruitingDetail.current ||
          (!workspaceFull &&
            !(workspaceBrief && panel === "recruiting") &&
            panel &&
            (active || activeGroup || panel === "create")) ? (
            <ShellPanelContent model={model} roleCreationForm={roleCreationForm} />
          ) : null}
        </ResizableSidePanel>
      )}

      {model.spaceMenu ||
      model.deleteTarget ||
      model.deleteGroupTarget ||
      model.renameSpaceTarget ||
      model.deleteSpaceTarget ||
      model.newSectionTarget ||
      model.renameSectionTarget ||
      model.sectionMenu ||
      model.newSpaceOpen ||
      model.pickerInfoTopic ||
      model.clearTarget ||
      model.deleteRoutineTarget ||
      model.pluginsOpen ||
      model.settingsOpen ||
      (model.contextChat && model.botMenu) ||
      model.commandPaletteOpen ||
      (model.peerConversation && model.active) ? (
        <ShellOverlays model={model} />
      ) : null}

      {booting ? (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-[22px] bg-background/95">
          <div className="text-[19px] font-medium text-foreground">
            <Trans>Booting up {computerBot?.name ?? active?.name}’s computer</Trans>
          </div>
          <div className="h-[5px] w-[min(420px,70%)] overflow-hidden rounded-full bg-accent">
            <div className="h-full w-2/3 rounded-full bg-primary" />
          </div>
        </div>
      ) : computerOpen && computerBot ? (
        <div className="fixed inset-0 z-30 bg-background">
          <div
            data-testid="computer-viewport"
            className="fixed inset-x-0 top-0 flex flex-col bg-background"
            style={{
              height: computerViewport ? `${computerViewport.height}px` : "100dvh",
              top: computerViewport ? `${computerViewport.offsetTop}px` : undefined,
            }}
          >
            <div
              data-testid="computer-chrome"
              className="flex items-center justify-between gap-4 border-b border-sidebar-border px-[18px] py-3.5"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <BotAvatar
                  color={computerBot.color}
                  identity={computerBot.id}
                  size={28}
                  status={computerBot.status}
                />
                {recordingSkill ? (
                  <TeachRecordingChrome
                    recording={recordingSkill}
                    botId={computerBot.id}
                    busy={teachBusy}
                    onStop={stopTeaching}
                    variant="overlay"
                  />
                ) : (
                  <span className="truncate text-[15.5px] font-medium text-foreground" dir="auto">
                    {computerLabel(computer?.mode, computerBot.name)}
                  </span>
                )}
                {!recordingSkill && hasControl ? (
                  computer?.takeoverRequested ? (
                    <span className="rounded-full bg-warning/15 px-[11px] py-1 text-[13px] text-warning">
                      <Trans>Needs you</Trans>
                    </span>
                  ) : (
                    <span className="rounded-full bg-success/15 px-[11px] py-1 text-[13px] text-success">
                      <Trans>You have control</Trans>
                    </span>
                  )
                ) : null}
              </div>
              <div className="flex items-center gap-3">
                {composerRunning ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t`Stop`}
                    data-testid="computer-overlay-stop"
                    onClick={() => stopRun()}
                    disabled={sending}
                  >
                    <Trans>Stop</Trans>
                  </Button>
                ) : null}
                {recordingSkill ? (
                  <TeachStopButton busy={teachBusy} onStop={stopTeaching} />
                ) : hasControl ? (
                  <ComputerReleaseActions
                    takeoverRequested={Boolean(computer?.takeoverRequested)}
                    onRelease={releaseComputer}
                  />
                ) : computer?.state === "running" &&
                  !computerTakeoverBlocked(computer, snapshot?.run?.status) ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={booting}
                    onClick={() => openComputer(computerBot.id, true)}
                  >
                    <Trans>Take control</Trans>
                  </Button>
                ) : null}
                {computerBot && !recordingSkill ? (
                  <TeachComputerOverlayControl
                    key={computerBot.id}
                    botId={computerBot.id}
                    computer={computer}
                    busy={teachBusy}
                    onRefresh={refreshActiveTeaching}
                  />
                ) : null}
                {computerBot && !recordingSkill ? (
                  <ComputerMaintenanceActions
                    botId={computerBot.id}
                    computer={computer}
                    onChanged={async () => {
                      await refreshComputerFor(computerBot.id);
                    }}
                  />
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t`Close computer`}
                  onClick={() => setComputerOpen(false)}
                >
                  <X size={16} strokeWidth={1.8} />
                </Button>
              </div>
            </div>
            {sendError ? (
              <div
                role="alert"
                className="border-b border-destructive/40 bg-destructive/10 px-[18px] py-2 text-[13px] text-destructive"
              >
                {sendError}
              </div>
            ) : null}
            <div className="relative min-h-0 flex-1 bg-background">
              <ComputerWorkspace
                botId={computerBot.id}
                computer={computer}
                hasControl={hasControl}
                dock={!recordingSkill}
                onTakeControl={
                  computer?.state === "running" &&
                  !hasControl &&
                  !computerTakeoverBlocked(computer, snapshot?.run?.status)
                    ? () => openComputer(computerBot.id, true)
                    : undefined
                }
              >
                {computer?.kind === "desktop" ? (
                  <DesktopKindEmptyState className="grid h-full place-items-center px-8 text-center text-sm text-muted-foreground/80" />
                ) : computer?.state === "running" && embeddedScreenUrl && !computerScreenError ? (
                  <>
                    <iframe
                      title={t`Bot screen`}
                      src={embeddedScreenUrl}
                      sandbox={screenIframeSandbox(embeddedScreenUrl)}
                      className="h-full w-full border-0 bg-black"
                      allow="clipboard-read; clipboard-write; fullscreen"
                      style={{
                        pointerEvents: recordingSkill || !hasControl ? "none" : "auto",
                      }}
                    />
                    {computerBot ? (
                      <TeachCaptureOverlay
                        botId={computerBot.id}
                        skill={recordingSkill}
                        enabled={Boolean(recordingSkill)}
                        screenWidth={computer?.screenWidth}
                        screenHeight={computer?.screenHeight}
                      />
                    ) : null}
                  </>
                ) : (
                  <div className="grid h-full place-items-center text-sm text-muted-foreground/80">
                    {computerScreenError ??
                      (computer?.state === "suspended"
                        ? t`Computer is asleep`
                        : computerLabel(computer?.mode, computerBot.name))}
                  </div>
                )}
              </ComputerWorkspace>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );

  return (
    <AvatarStyleProvider value={bootstrapMe?.avatarStyle ?? "organic"}>
      <RecruitingChatContextProvider value={chatContextApi}>
        <RecruitingDetailProvider value={recruitingDetail}>
          <RecruitingReadCacheContext.Provider value={recruitingReadCache.current}>
            <HandoffSourceContext.Provider value={handoffSource}>
              <RoleAttentionContext.Provider value={roleAttention}>
                <OpenConnectionsContext.Provider value={openConnections}>
                  {shell}
                </OpenConnectionsContext.Provider>
              </RoleAttentionContext.Provider>
            </HandoffSourceContext.Provider>
          </RecruitingReadCacheContext.Provider>
        </RecruitingDetailProvider>
      </RecruitingChatContextProvider>
    </AvatarStyleProvider>
  );
}

function ComputerReleaseActions({
  takeoverRequested,
  onRelease,
}: {
  takeoverRequested: boolean;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
}) {
  if (!takeoverRequested) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={() => onRelease()}>
        <Trans>Release control</Trans>
      </Button>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={() => onRelease("skipped")}>
        <Trans>Skip</Trans>
      </Button>
      <Button type="button" size="sm" onClick={() => onRelease("done")}>
        <Trans>I’m done</Trans>
      </Button>
    </div>
  );
}
