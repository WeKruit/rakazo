import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import {
  FolderOpen,
  Gauge,
  LayoutGrid,
  LifeBuoy,
  LogOut,
  Settings,
  ShieldCheck,
} from "lucide-react";
import type { CSSProperties } from "react";
import { useMemo } from "react";
import { DeferredPopover } from "../../shared/components/DeferredPopover";
import { lazyPanel } from "../../shared/components/ErrorBoundary";
import { PaneResizeHandle } from "../../shared/components/PaneResizeHandle";
import { authClient } from "../../shared/auth";
import { clearStoredDrafts } from "../../shared/composer-draft";
import { desktopBridge } from "../../shared/desktop";
import { isRoleConversation } from "../../shared/role-conversation";
import { withFeatureMessages } from "../../shared/i18n";
import { forgetSavedRecruitingReads, todayReadKey } from "../../shared/recruiting-read-cache";
import { canBrowseAdminPool } from "../../shared/recruiting-read-view";
import { clearSpaceSelection, rpc } from "../../shared/rpc";
import { savedShell } from "../../shared/saved-shell";
import { savedThreads } from "../../shared/saved-threads";
import { supportMailto, useSupportEmail } from "../../shared/support";
import { useKeyedRead } from "../recruiting/shared";

import type { RecruitingWorkspaceView } from "./RecruitingNavigation";
import { RecruitingNavigation } from "./RecruitingNavigation";
import type { useShellController } from "./useShellController";
import { WindowChrome } from "./WindowChrome";

const DeveloperSidebar = lazyPanel(() =>
  withFeatureMessages(() => import("./DeveloperSidebar")).then((m) => m.DeveloperSidebar),
);
export function ShellSidebar({ model }: { model: ReturnType<typeof useShellController> }) {
  const { t } = useLingui();
  const supportEmail = useSupportEmail();
  const {
    groupId,
    botSections,
    navigate,
    groups,
    archivedGroups,
    archivedGroupTotal,
    archivedGroupPage,
    openArchivedGroupPage,
    archivedOpen,
    setArchivedOpen,
    query,
    setQuery,
    botsSidebarDensity,
    recruitingReadCache,
    setPanel,
    setPluginsOpen,
    menuOpen,
    setMenuOpen,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    botsSidebarCollapsed,
    setBotMenu,
    botMenuAnchor,
    initialBotsLoaded,
    bootstrapMe,
    showToolActivity,
    setBotsSidebarWidth,
    botsSidebarMaxWidth,
    visibleSidebarWidth,
    activeGroup,
    canCreateRoleFrom,
    prefetchThread,
    activeSnapshot,
    recruitingWorkspaceView,
    recruitingCacheScope,
    effectiveCrmSelection,
    recruitingViewHref,
    openAccountView,
    accountViewHref,
    transcriptArtifactTarget,
    openCrmRole,
    startNewRole,
    restoreGroup,
    setBotsSidebarCollapsedPref,
    openSettings,
    userName,
    initials,
  } = model;
  const inboxScope = JSON.stringify([model.userId, bootstrapMe?.spaceId]);
  const inboxSummary = useKeyedRead(
    !showToolActivity && model.userId && bootstrapMe?.spaceId
      ? inboxScope
      : null,
    (signal) => rpc.recruiting.globalInboxSummary({ spaceId: bootstrapMe!.spaceId }, { signal }),
    { cache: recruitingReadCache.current, key: `global-inbox:${inboxScope}` },
    model.inboxRecruitingRefresh,
  );
  // The same Today read (and cache key) as Home and the To-do page, so every count agrees.
  const todoScope = JSON.stringify([model.userId, bootstrapMe?.spaceId]);
  const todo = useKeyedRead(
    !showToolActivity && model.userId && bootstrapMe?.spaceId
      ? JSON.stringify(["today", todoScope])
      : null,
    () => rpc.recruiting.today.read(),
    { cache: recruitingReadCache.current, key: todayReadKey(todoScope) },
    [model.recruitingRefresh, model.groups.map((group) => group.attention ?? "").join()],
  );
  const selectedRoleId = model.searchParams.get("role");
  const roleScope = useKeyedRead(
    selectedRoleId && selectedRoleId !== "all" && bootstrapMe?.spaceId
      ? JSON.stringify([model.userId, bootstrapMe.spaceId, "nav-role", selectedRoleId])
      : null,
    (signal) => rpc.recruiting.accountView({ view: "roles", roleId: selectedRoleId!, limit: 1 }, { signal }),
  );
  const selectedRole = roleScope.data?.roles.find((role) => role.id === selectedRoleId);
  const global = groups.find((group) => group.id.startsWith("recruiting-global-"));
  // Home, All roles, Tasks and Routines are account pages: the last role stays in the URL but is not open.
  const accountPage = ["home", "todo", "roles", "company", "tasks", "routines"].includes(recruitingWorkspaceView);
  const roleGroup = accountPage
    ? undefined
    : selectedRoleId
      ? selectedRole?.groupId
      : isRoleConversation(activeGroup)
        ? activeGroup?.id
        : undefined;
  // A role's own pages share its conversation's address, so moving between them only swaps the
  // page and never rebuilds the shell from another route.
  const roleViewHref = (view: RecruitingWorkspaceView) =>
    roleGroup
      ? `/app/g/${encodeURIComponent(roleGroup)}?${new URLSearchParams({ view })}`
      : recruitingViewHref(view);
  const kruitHref = global ? `/app/g/${global.id}?view=conversation` : undefined;
  const newRoleSource =
    activeGroup ?? groups.find((group) => group.id.startsWith("recruiting-global-"));
  const readCache = recruitingReadCache.current;
  const crmContext = useMemo(
    () =>
      recruitingCacheScope
        ? {
            target: transcriptArtifactTarget,
            scope: recruitingCacheScope,
            cache: readCache,
            refreshSignal: model.crmRecruitingRefresh,
            spaceId: bootstrapMe?.spaceId,
          }
        : undefined,
    [
      recruitingCacheScope,
      transcriptArtifactTarget,
      readCache,
      model.crmRecruitingRefresh,
      bootstrapMe?.spaceId,
    ],
  );
  return (
    <aside
      data-testid="bots-sidebar"
      data-bots-sidebar-density={botsSidebarDensity}
      data-collapsed={botsSidebarCollapsed ? "true" : "false"}
      inert={showToolActivity && botsSidebarCollapsed && !mobileSidebarOpen ? true : undefined}
      style={{ "--bots-sidebar-width": `${visibleSidebarWidth}px` } as CSSProperties}
      className={`absolute inset-y-0 start-0 z-40 flex w-[calc(100%-48px)] max-w-[316px] shrink-0 flex-col border-e border-sidebar-border bg-sidebar transition-[transform,width,opacity,visibility] md:relative md:z-auto md:translate-x-0 ${
        mobileSidebarOpen ? "translate-x-0" : "-translate-x-full rtl:translate-x-full max-md:invisible"
      } ${
        botsSidebarCollapsed
          ? showToolActivity
            ? "md:w-0 md:max-w-0 md:overflow-hidden md:border-e-0 md:opacity-0 md:pointer-events-none"
            : "md:w-16 md:max-w-16"
          : "md:w-(--bots-sidebar-width) md:max-w-none"
      }`}
    >
      {!showToolActivity ? (
        <>
          {desktopBridge() ? (
            <div className="app-drag px-5 pt-4">
              <WindowChrome />
            </div>
          ) : null}
          <RecruitingNavigation
            clients={botSections}
            onViewAllRoles={() => {
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate("/app?view=roles");
            }}
            compact={botsSidebarCollapsed && !mobileSidebarOpen}
            onSearch={() => {
              model.setCommandPaletteOpen(true);
              setMobileSidebarOpen(false);
            }}
            loading={!initialBotsLoaded}
            onPrefetchRole={(id) =>
              prefetchThread({ groupId: id }, groups.find((group) => group.id === id)?.spaceId)
            }
            crmContext={crmContext}
            crmSelection={
              selectedRoleId === "all" || accountPage ? undefined : effectiveCrmSelection
            }
            onOpenCrmRole={(selection) =>
              void openCrmRole(
                selection,
                ["contacts", "shortlist", "sequence", "inbox", "interview", "analytics"].includes(
                  recruitingWorkspaceView,
                )
                  ? recruitingWorkspaceView
                  : "results",
              )
            }
            groups={groups.filter(isRoleConversation)}
            archivedGroups={archivedGroups.filter(isRoleConversation)}
            archivedGroupTotal={archivedGroupTotal}
            archivedGroupPage={archivedGroupPage}
            onArchivedGroupPage={(page) => void openArchivedGroupPage(page).catch(() => undefined)}
            archivedOpen={archivedOpen}
            groupId={roleGroup ?? undefined}
            query={query}
            view={recruitingWorkspaceView}
            onView={openAccountView}
            viewHref={accountViewHref}
            onRoleView={(view) => {
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate(roleViewHref(view));
            }}
            roleViewHref={roleViewHref}
            roleBriefHref={
              roleGroup
                ? `/app/g/${encodeURIComponent(roleGroup)}?${new URLSearchParams({ view: "results", brief: "1" })}`
                : undefined
            }
            roleBriefOpen={model.searchParams.get("brief") === "1"}
            onOpenRoleBrief={(href) => {
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate(href);
            }}
            companyId={
              recruitingWorkspaceView === "company"
                ? (model.searchParams.get("company") ?? undefined)
                : undefined
            }
            companyHref={(id) => `/app?${new URLSearchParams({ view: "company", company: id })}`}
            onOpenCompany={(id) => {
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate(`/app?${new URLSearchParams({ view: "company", company: id })}`);
            }}
            kruitHref={kruitHref}
            inboxUnread={
              inboxSummary.failed
                ? { status: "failed" }
                : inboxSummary.data
                  ? {
                      status: "ready",
                      count: inboxSummary.data.unread.count,
                      partial:
                        !inboxSummary.data.coverage.providerComplete ||
                        inboxSummary.data.unread.unknownThreads > 0,
                    }
                  : { status: "loading" }
            }
            todo={
              todo.failed
                ? { status: "failed" }
                : todo.data
                  ? {
                      status: "ready",
                      count: todo.data.now.length,
                      partial: !!todo.data.nextReplyCursor || todo.data.unavailable.length > 0,
                    }
                  : { status: "loading" }
            }
            kruitDisabled={!global}
            kruitCurrent={!!global && groupId === global.id && recruitingWorkspaceView === "conversation"}
            onAllRoles={() => {
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate(
                `/app?${new URLSearchParams({ view: ["contacts", "shortlist", "sequence", "inbox", "interview", "analytics"].includes(recruitingWorkspaceView) ? recruitingWorkspaceView : "contacts", role: "all" })}`,
              );
            }}
            onGlobalChat={() => {
              if (!kruitHref) return;
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate(kruitHref);
            }}
            onCollapse={() => setBotsSidebarCollapsedPref(!botsSidebarCollapsed)}
            canOpenDashboard={Boolean(activeSnapshot?.threadId)}
            canCreateRole={
              Boolean(newRoleSource && canCreateRoleFrom(newRoleSource.id)) ||
              archivedGroups.some(
                (group) => isRoleConversation(group) && canCreateRoleFrom(group.id),
              )
            }
            canCreateRoleFrom={canCreateRoleFrom}
            onQueryChange={setQuery}
            onOpenRole={(id) => {
              setPanel(null);
              setMobileSidebarOpen(false);
              navigate(
                `/app/g/${id}?${new URLSearchParams({ view: ["contacts", "shortlist", "sequence", "inbox", "interview", "analytics"].includes(recruitingWorkspaceView) ? recruitingWorkspaceView : "results" })}`,
              );
            }}
            onNewRole={() => {
              if (newRoleSource && canCreateRoleFrom(newRoleSource.id))
                startNewRole(newRoleSource.id);
              else setArchivedOpen(true);
            }}
            onNewRoleFrom={startNewRole}
            onToggleArchived={() => setArchivedOpen((open) => !open)}
            onRestoreRole={(id) => void restoreGroup(id)}
            onRoleMenu={(id, anchor, position) => {
              if (groups.find((group) => group.id === id)?.spaceId !== bootstrapMe?.spaceId) return;
              botMenuAnchor.current = anchor;
              setBotMenu({ kind: "group", id, position });
            }}
          />
        </>
      ) : null}
      {showToolActivity ? <DeveloperSidebar model={model} /> : null}
      <DeferredPopover
        open={menuOpen}
        onOpenChange={setMenuOpen}
        trigger={
          <>
            <span className="grid h-8 w-8 place-items-center rounded-full bg-accent text-[12px] text-foreground/75">
              {initials}
            </span>
            <span
              className={
                botsSidebarCollapsed && !showToolActivity
                  ? "md:sr-only"
                  : "text-[14.5px] text-foreground/90"
              }
            >
              {userName}
            </span>
          </>
        }
        triggerProps={{
          "data-testid": "user-menu-trigger",
          className:
            botsSidebarCollapsed && !showToolActivity
              ? "flex items-center justify-center py-3.5"
              : "flex items-center gap-[11px] px-[18px] py-3.5",
        }}
        side="top"
        align="start"
        label={userName}
        className="w-[calc(316px-1.5rem)] max-w-[calc(100vw-3rem)] gap-0 p-1 data-closed:animate-none"
      >
        <Button
          variant="ghost"
          className="w-full justify-start font-normal"
          onClick={() => {
            setMenuOpen(false);
            setMobileSidebarOpen(false);
            navigate("/app/artifacts");
          }}
        >
          <FolderOpen className="text-muted-foreground" strokeWidth={1.75} />
          {showToolActivity ? <Trans>Artifacts</Trans> : <Trans>Files</Trans>}
        </Button>
        <Button
          variant="ghost"
          className="w-full justify-start font-normal"
          onClick={() => {
            setMenuOpen(false);
            setPluginsOpen(true);
          }}
        >
          <LayoutGrid className="text-muted-foreground" strokeWidth={1.75} />
          <Trans>Integrations</Trans>
        </Button>
        <Button
          variant="ghost"
          className="w-full justify-start font-normal"
          aria-label={t`Settings`}
          onClick={() => {
            setMenuOpen(false);
            openSettings("general");
          }}
        >
          <Settings className="text-muted-foreground" strokeWidth={1.75} />
          <Trans>Settings</Trans>
        </Button>
        <Button
          variant="ghost"
          className="w-full justify-start font-normal"
          aria-label={t`Usage`}
          onClick={() => {
            setMenuOpen(false);
            openSettings("usage");
          }}
        >
          <Gauge className="text-muted-foreground" strokeWidth={1.75} />
          <Trans>Usage</Trans>
        </Button>
        {canBrowseAdminPool(model.userId, bootstrapMe, model.rosterFromSaved) ? (
          <Button
            variant="ghost"
            className="w-full justify-start font-normal"
            onClick={() => {
              setMenuOpen(false);
              setMobileSidebarOpen(false);
              navigate("/app?view=admin");
            }}
          >
            <ShieldCheck className="text-muted-foreground" strokeWidth={1.75} />
            <Trans>Admin view</Trans>
          </Button>
        ) : null}
        {supportEmail ? (
          <Button
            variant="ghost"
            className="w-full justify-start font-normal"
            nativeButton={false}
            render={<a href={supportMailto(supportEmail, "WeKruit")} />}
            onClick={() => setMenuOpen(false)}
          >
            <LifeBuoy className="text-muted-foreground" strokeWidth={1.75} />
            <Trans>Contact us</Trans>
          </Button>
        ) : null}
        <Button
          variant="ghost"
          className="w-full justify-start font-normal"
          onClick={() =>
            authClient.signOut().then(() => {
              clearSpaceSelection();
              void savedThreads.clear();
              void forgetSavedRecruitingReads();
              void savedShell.clear();
              clearStoredDrafts();
              navigate("/");
            })
          }
        >
          <LogOut className="text-muted-foreground" strokeWidth={1.75} />
          <Trans>Log out</Trans>
        </Button>
      </DeferredPopover>
      {!botsSidebarCollapsed ? (
        <PaneResizeHandle
          label={t`Resize navigation`}
          edge="end"
          className="md:block"
          width={visibleSidebarWidth}
          min={220}
          max={botsSidebarMaxWidth}
          onResize={setBotsSidebarWidth}
          onReset={() => setBotsSidebarWidth(showToolActivity ? 316 : 240)}
        />
      ) : null}
    </aside>
  );
}
