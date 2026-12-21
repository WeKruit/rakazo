import type { AgentSkillSelection, RecruitingCandidateSelection } from "@rakazo/contracts";
import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type {
  Bot,
  Group,
  Me,
  RecruitingCorrespondenceReference,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { GROUP_MEMBER_MIN } from "@rakazo/contracts";
import type { ComposerMention } from "@rakazo/core";
import {
  attachmentsForThread,
  inferAttachmentMimeType,
  isXlsxFileName,
  userVisibleMessages,
} from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  createRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { NavigateFunction } from "react-router-dom";
import type { ArtifactTarget } from "../../shared/artifact-open";
import { newClientId } from "../../shared/client-id";
import { readFileAsBase64, revokePendingAttachmentPreviews } from "../../shared/pending-attachments";
import type { RecruitingReadCache } from "../../shared/recruiting-read-cache";
import { clearRecruitingReads } from "../../shared/recruiting-read-cache";
import type { Panel, RecruitingPanelState } from "../../shared/right-panel-state";
import { isRoleConversation } from "../../shared/role-conversation";
import { rpc, selectedSpaceId } from "../../shared/rpc";
import { errorText } from "../../shared/user-error";
import type { RecruitingSequenceSaveInput } from "../recruiting/RecruitingCorrespondence";
import type {
  CandidateDiscussionContext,
  CandidateFeedback,
  CrmBrowseSelection,
  CrmReplyDraftContext,
} from "../recruiting/RecruitingPanel";
import { useRecruitingDetailController } from "../recruiting/detail";
import { useKeyedRead } from "../recruiting/shared";
import type { ComposerHandle, PendingAttachment } from "./Composer";
import { candidateReferenceText } from "./Composer";
import type { RecruitingWorkspaceView } from "./RecruitingNavigation";
import type { RecruitingChatContact } from "./recruiting-chat-context";
import { recruitingChatContext } from "./recruiting-chat-context";

export function useShellRecruiting({
  inGroup,
  snapshot,
  groupId,
  routeBotId,
  active,
  threadSnapshotCache,
  searchParams,
  showToolActivity,
  panel,
  groups,
  activeGroup,
  userId,
  bootstrapMe,
  recruitingRefresh,
  recruitingReadCache,
  botsRefreshUser,
  activeGroupId,
  roleChatOpen,
  roleChatSection,
  setMobileSidebarOpen,
  setPanel,
  recruitingTab,
  setRecruitingTab,
  sendMessage,
  setRoleChatOpen,
  snapshotRef,
  setSendError,
  activeBotId,
  sendingRef,
  validatedThreadEpoch,
  historyEpoch,
  setSending,
  canCreateRoleFrom,
  setGroups,
  navigate,
  refreshBots,
  initialBotsLoaded,
  sending,
  pendingAttachments,
  setPendingAttachments,
  booting,
  bots,
  refreshGroupThread,
  refreshThread,
}: {
  inGroup: boolean;
  snapshot: ThreadSnapshot | null;
  groupId: string | undefined;
  /** The bot named in the URL; account pages such as /app?view=inbox have none. */
  routeBotId: string | undefined;
  active: Bot | undefined;
  threadSnapshotCache: RefObject<Map<string, ThreadSnapshot>>;
  searchParams: URLSearchParams;
  showToolActivity: boolean;
  panel: Panel;
  groups: Group[];
  activeGroup: Group | undefined;
  userId: string | undefined;
  bootstrapMe: Me | null | undefined;
  recruitingRefresh: number;
  recruitingReadCache: RefObject<RecruitingReadCache>;
  botsRefreshUser: RefObject<{ id: string | undefined }>;
  activeGroupId: RefObject<string | undefined>;
  roleChatOpen: boolean;
  roleChatSection: RefObject<HTMLElement | null>;
  setMobileSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setPanel: (next: Panel | ((current: Panel) => Panel)) => void;
  recruitingTab: { threadId: string; tab: RecruitingPanelState["tab"] } | null;
  setRecruitingTab: Dispatch<
    SetStateAction<{ threadId: string; tab: RecruitingPanelState["tab"] } | null>
  >;
  sendMessage: (
    text: string,
    mentions: ComposerMention[],
    clientNonce: string,
    retry?: boolean,
    options?: { attachments?: false; selection?: RecruitingCandidateSelection; skillSelection?: AgentSkillSelection },
  ) => Promise<boolean>;
  setRoleChatOpen: (open: boolean) => void;
  snapshotRef: RefObject<ThreadSnapshot | null>;
  setSendError: Dispatch<SetStateAction<string | null>>;
  activeBotId: RefObject<string | undefined>;
  sendingRef: RefObject<boolean>;
  validatedThreadEpoch: RefObject<number | null>;
  historyEpoch: RefObject<number>;
  setSending: Dispatch<SetStateAction<boolean>>;
  canCreateRoleFrom: (id: string) => boolean;
  setGroups: Dispatch<SetStateAction<Group[]>>;
  navigate: NavigateFunction;
  refreshBots: (includeArchived?: boolean, replaceBotOrder?: boolean) => Promise<void>;
  initialBotsLoaded: boolean;
  sending: boolean;
  pendingAttachments: PendingAttachment[];
  setPendingAttachments: Dispatch<SetStateAction<PendingAttachment[]>>;
  booting: boolean;
  bots: Bot[];
  refreshGroupThread: (id: string) => Promise<ThreadSnapshot>;
  refreshThread: (id: string) => Promise<ThreadSnapshot>;
}) {
  const { t } = useLingui();
  const activeSnapshot =
    (inGroup
      ? snapshot?.groupId === groupId
        ? snapshot
        : null
      : snapshot?.botId === active?.id
        ? snapshot
        : null) ??
    threadSnapshotCache.current.get(inGroup ? `group:${groupId}` : `bot:${active?.id}`) ??
    null;
  const workspaceViews: readonly RecruitingWorkspaceView[] = [
    "home",
    "todo",
    "roles",
    "company",
    "conversation",
    "results",
    "brief",
    "feedback",
    "shortlist",
    "contacts",
    "sequence",
    "drafts",
    "inbox",
    "interview",
    "analytics",
    "workflow",
    "routines",
    "tasks",
  ];
  const requestedWorkspaceView = searchParams.get("view") as RecruitingWorkspaceView | null;
  const roleConversation = isRoleConversation(activeGroup);
  const plainChat =
    !showToolActivity &&
    activeGroup &&
    !activeGroup.id.startsWith("recruiting-global-") &&
    !roleConversation &&
    !searchParams.has("crmServer") &&
    !searchParams.has("role");
  const recruitingWorkspaceView: RecruitingWorkspaceView =
    requestedWorkspaceView && workspaceViews.includes(requestedWorkspaceView)
      ? plainChat && !["home", "todo", "roles", "company", "conversation"].includes(requestedWorkspaceView)
        ? "conversation"
        : requestedWorkspaceView
      : roleConversation
        ? "results"
        : "conversation";
  const workspaceNewRole = !showToolActivity && panel === "create-group";
  const crmMode = !showToolActivity && !workspaceNewRole && searchParams.has("crmServer");
  const homeView =
    !showToolActivity &&
    !workspaceNewRole &&
    !crmMode &&
    (recruitingWorkspaceView === "home" ||
      (Boolean(userId) && !initialBotsLoaded && !groupId && !routeBotId && !searchParams.size));
  const crmRevision = Number(searchParams.get("crmRevision"));
  const crmSelection: CrmBrowseSelection | undefined =
    crmMode &&
    searchParams.get("crmServer") &&
    searchParams.get("crmOrganization") &&
    Number.isSafeInteger(crmRevision) &&
    crmRevision > 0
      ? {
          serverId: searchParams.get("crmServer")!,
          serverRevision: crmRevision,
          organizationId: searchParams.get("crmOrganization")!,
          ...(searchParams.get("crmRole") ? { crmRoleId: searchParams.get("crmRole")! } : {}),
        }
      : undefined;
  // The authorized navigation already names the thread, so role reads need not wait for threads.get.
  const knownThreadId =
    activeSnapshot?.threadId ?? (inGroup ? activeGroup?.threadId : active?.threadId);
  const knownThreadIdRef = useRef(knownThreadId);
  knownThreadIdRef.current = knownThreadId;
  const recruitingCacheScope =
    userId && bootstrapMe?.spaceId && knownThreadId
      ? JSON.stringify([userId, bootstrapMe.spaceId, knownThreadId])
      : undefined;
  const boundRoleView =
    !showToolActivity &&
    !crmMode &&
    !workspaceNewRole &&
    (inGroup || (Boolean(active) && ["sequence", "interview"].includes(recruitingWorkspaceView))) &&
    recruitingWorkspaceView !== "conversation";
  type BindingWorkspace = Awaited<ReturnType<typeof rpc.recruiting.getWorkspace>>;
  // A CRM role can have an empty conversation too. Check the saved definition before
  // offering job setup, using the same workspace read as the role's pages.
  const emptyRoleChat =
    roleConversation && !showToolActivity && !crmMode && !activeGroup?.crmRoleReference &&
    !activeGroup?.progress?.requestId && activeSnapshot?.messages.length === 0 &&
    !activeSnapshot.run && !activeSnapshot.hasOlder && activeSnapshot.olderCursor === null;
  const bindingScope =
    (boundRoleView || emptyRoleChat) && recruitingCacheScope && knownThreadId ? recruitingCacheScope : null;
  // The shared keyed read: a live refresh revalidates the binding in place, and a read in flight
  // is kept rather than abandoned, so the workbench keeps its role while the search runs.
  const binding = useKeyedRead<{ workspace: BindingWorkspace | null }>(
    bindingScope,
    async () => {
      const threadId = knownThreadId!;
      const spaceId = bootstrapMe?.spaceId;
      const readGroupId = groupId;
      try {
        // The open role page waits on this binding, so it is a page read (round AV: Results
        // first open 5.5-5.8 s, the binding queued behind sidebar and background reads).
        const workspace = await rpc.recruiting.getWorkspace(
          { threadId },
          { context: { readPriority: "page" } },
        );
        // An answer that lands after the account, Space or conversation changed is not kept.
        if (
          botsRefreshUser.current.id !== userId ||
          (selectedSpaceId() ?? spaceId) !== spaceId ||
          knownThreadIdRef.current !== threadId ||
          activeGroupId.current !== readGroupId
        )
          throw new ORPCError("CONFLICT", { message: "Recruiting conversation changed" });
        return { workspace };
      } catch (error) {
        // A conversation without a recruiting role has no CRM binding; that is not a failure.
        if (error instanceof ORPCError && error.code === "NOT_FOUND") return { workspace: null };
        throw error;
      }
    },
    bindingScope ? { cache: recruitingReadCache.current, key: `${bindingScope}:workspace` } : {},
    recruitingRefresh,
  );
  const bindingError = binding.failed ? binding.error : undefined;
  const bindingGone = binding.data?.workspace === null;
  const droppedScope = useRef<string | null>(null);
  useEffect(() => {
    // Only a denial or a missing role drops this conversation's saved reads; an outage keeps them.
    const denied =
      bindingGone ||
      (bindingError instanceof ORPCError &&
        ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(bindingError.code));
    if (!denied) {
      droppedScope.current = null;
      return;
    }
    if (!bindingScope || droppedScope.current === bindingScope) return;
    droppedScope.current = bindingScope;
    clearRecruitingReads(recruitingReadCache.current, bindingScope);
  }, [bindingGone, bindingError, bindingScope]);
  // A saved change clears the cached read; keep the role's last binding so the workbench is not
  // remounted while it is read again.
  const keptBinding = useRef<{ scope: string; workspace: BindingWorkspace | null }>(undefined);
  if (bindingScope && binding.data)
    keptBinding.current = { scope: bindingScope, workspace: binding.data.workspace };
  const shownBinding =
    bindingScope && keptBinding.current?.scope === bindingScope
      ? (binding.data?.workspace ?? keptBinding.current.workspace ?? undefined)
      : undefined;
  const currentBindingRead = !bindingScope
    ? undefined
    : binding.failed
      ? { failed: true as const, workspace: undefined }
      : binding.data
        ? { failed: false as const, workspace: binding.data.workspace ?? undefined }
        : shownBinding
          ? { failed: false as const, workspace: shownBinding }
          : undefined;
  const currentWorkspaceRead = useMemo(
    () =>
      boundRoleView && knownThreadId
        ? {
            threadId: knownThreadId,
            refreshSignal: recruitingRefresh,
            workspace: binding.data?.workspace ?? undefined,
          }
        : undefined,
    [boundRoleView, knownThreadId, recruitingRefresh, binding.data],
  );
  const boundCrmTarget = currentBindingRead?.workspace?.crmTarget;
  const definition = currentBindingRead?.workspace?.revision;
  const showRoleWelcome =
    emptyRoleChat && !boundCrmTarget && definition?.revision === 1 &&
    !definition.brief && !definition.sourceRefs.length && !definition.criteria.length &&
    !definition.preferences.length && !definition.definitionQuestions.length;
  const boundCrmSelection: CrmBrowseSelection | undefined = boundCrmTarget
    ? {
        serverId: boundCrmTarget.target.mcpServerId,
        serverRevision: boundCrmTarget.target.serverRevision,
        organizationId: boundCrmTarget.target.organizationId,
        crmRoleId: boundCrmTarget.target.crmRoleId,
      }
    : undefined;
  const groupCrmReference = activeGroup?.crmRoleReference;
  const groupCrmSelection: CrmBrowseSelection | undefined = groupCrmReference
    ? {
        serverId: groupCrmReference.sourceId,
        serverRevision: groupCrmReference.serverRevision,
        organizationId: groupCrmReference.organizationId,
        crmRoleId: groupCrmReference.crmRoleId,
      }
    : undefined;
  const matchesCrmRole = (
    left: CrmBrowseSelection | undefined,
    right: CrmBrowseSelection | undefined,
  ) =>
    Boolean(
      left &&
        right &&
        left.serverId === right.serverId &&
        left.organizationId === right.organizationId &&
        left.crmRoleId === right.crmRoleId,
    );
  const emptyCrmChat =
    crmMode &&
    !matchesCrmRole(crmSelection, groupCrmSelection) &&
    !matchesCrmRole(crmSelection, boundCrmSelection);
  const composerDraftKey = emptyCrmChat
    ? `crm-role:${JSON.stringify([userId, bootstrapMe?.spaceId, crmSelection])}`
    : inGroup
      ? `group:${groupId}`
      : `bot:${active?.id}`;
  const crmComposerScope = JSON.stringify([
    userId,
    bootstrapMe?.spaceId,
    groupId,
    composerDraftKey,
  ]);
  const currentCrmComposerScope = useRef(crmComposerScope);
  currentCrmComposerScope.current = crmComposerScope;
  // A failed binding read keeps the role's own results on screen with a retry for its CRM part.
  const boundRoleCrmMode =
    boundRoleView &&
    !["sequence", "inbox", "interview"].includes(recruitingWorkspaceView) &&
    !currentBindingRead?.failed &&
    (!currentBindingRead ||
      currentBindingRead.workspace === undefined ||
      Boolean(boundCrmSelection || groupCrmSelection));
  const effectiveCrmSelection = crmMode
    ? crmSelection
    : (boundCrmSelection ??
      (currentBindingRead &&
      !currentBindingRead.failed &&
      currentBindingRead.workspace !== undefined
        ? groupCrmSelection
        : undefined));
  const workspaceCandidates =
    !showToolActivity &&
    !crmMode &&
    !boundRoleCrmMode &&
    !workspaceNewRole &&
    ["results", "shortlist", "contacts", "workflow"].includes(recruitingWorkspaceView);
  const workspaceCorrespondence =
    !showToolActivity &&
    !crmMode &&
    !boundRoleCrmMode &&
    !workspaceNewRole &&
    ["sequence", "drafts", "inbox", "interview"].includes(recruitingWorkspaceView);
  const workspaceFull =
    crmMode ||
    boundRoleCrmMode ||
    workspaceNewRole ||
    workspaceCandidates ||
    workspaceCorrespondence;
  // The underlying page changes on navigation. Its background chat can finish loading
  // after someone has already opened a candidate from the account directory.
  const detailScope = JSON.stringify([
    userId, bootstrapMe?.spaceId, groupId, routeBotId, requestedWorkspaceView, searchParams.get("role"),
  ]);
  const recruitingDetail = useRecruitingDetailController(detailScope);
  const roleChatWorkspace = workspaceFull && !workspaceNewRole && Boolean(activeSnapshot?.threadId);
  // Hidden and inert together: a closed role chat's composer must not be reachable or typed into.
  // The job brief opens beside a role's pages, in the role chat's place, without leaving the page.
  const roleBriefOpen =
    roleChatWorkspace && searchParams.get("brief") === "1" && !recruitingDetail.current;
  const roleChatHidden =
    workspaceFull &&
    (Boolean(recruitingDetail.current) || roleBriefOpen || !(roleChatWorkspace && roleChatOpen));
  /** Closes the job brief panel; the page under it stays as it was. */
  function closeRoleBrief(replace = false) {
    const next = new URLSearchParams(searchParams);
    next.delete("brief");
    navigate(`?${next}`, { replace });
  }
  const workspaceBrief =
    !showToolActivity &&
    !crmMode &&
    !boundRoleCrmMode &&
    !workspaceNewRole &&
    ["brief", "feedback"].includes(recruitingWorkspaceView);
  // An older link to the job brief page opens the brief panel over the role's Candidates.
  const legacyBriefPage =
    workspaceBrief &&
    recruitingWorkspaceView === "brief" &&
    Boolean(groupId || routeBotId) &&
    !searchParams.get("role");
  useEffect(() => {
    if (!legacyBriefPage) return;
    const next = new URLSearchParams(searchParams);
    next.set("view", "results");
    next.set("brief", "1");
    navigate(`?${next}`, { replace: true });
  }, [legacyBriefPage, searchParams, navigate]);
  function recruitingViewHref(view: RecruitingWorkspaceView) {
    if (view === "tasks" || view === "routines")
      return `/app?${new URLSearchParams({ view, role: searchParams.get("role") ?? "all" })}`;
    if (
      [
        "brief",
        "feedback",
        "shortlist",
        "contacts",
        "sequence",
        "inbox",
        "interview",
        "routines",
        "tasks",
        "analytics",
      ].includes(view)
    ) {
      if (crmMode) {
        const next = new URLSearchParams(searchParams);
        next.set("view", view);
        next.delete("detail");
        return `${inGroup && groupId ? `/app/g/${groupId}` : active?.id ? `/app/${active.id}` : "/app"}?${next}`;
      }
      const scope = searchParams.get("role");
      // One Inbox: outside a role's own page it opens the account Inbox filtered to that role.
      if (view === "inbox" && !(groupId && roleConversation && !scope))
        return `/app?${new URLSearchParams({ view, role: scope ?? currentBindingRead?.workspace?.role.id ?? activeGroup?.roleId ?? "all" })}`;
      // Only an open bot conversation keeps its own view; account pages open the account view.
      if (!scope && !inGroup && routeBotId && active?.id === routeBotId && knownThreadId)
        return `/app/${active.id}?${new URLSearchParams({ view })}`;
      return groupId && roleConversation && !scope
        ? `/app/g/${groupId}?${new URLSearchParams({ view })}`
        : `/app?${new URLSearchParams({ view, role: scope ?? "all" })}`;
    }
    if (view === "home" || view === "todo") return `/app?view=${view}`;
    const next = new URLSearchParams(searchParams);
    next.set("view", view);
    next.delete("role");
    return `${inGroup && groupId ? `/app/g/${groupId}` : active?.id ? `/app/${active.id}` : "/app"}?${next}`;
  }
  function openRecruitingView(view: RecruitingWorkspaceView) {
    navigate(recruitingViewHref(view));
    setMobileSidebarOpen(false);
    setPanel(null);
  }
  /**
   * The sidebar's top destinations always cover every role (global navigation); a role's own
   * pages are its links under the role (local navigation, recruitingViewHref).
   */
  function accountViewHref(view: RecruitingWorkspaceView) {
    return ["contacts", "sequence", "inbox", "interview"].includes(view)
      ? `/app?${new URLSearchParams({ view, role: "all" })}`
      : recruitingViewHref(view);
  }
  function openAccountView(view: RecruitingWorkspaceView) {
    navigate(accountViewHref(view));
    setMobileSidebarOpen(false);
    setPanel(null);
  }
  const activeRecruitingTab =
    recruitingTab?.threadId === activeSnapshot?.threadId ? recruitingTab?.tab : undefined;
  const changeRecruitingTab = useCallback(
    (tab: RecruitingPanelState["tab"]) => {
      const threadId = activeSnapshot?.threadId;
      if (!threadId) return;
      setRecruitingTab((current) =>
        current?.threadId === threadId && current.tab === tab ? current : { threadId, tab },
      );
    },
    [activeSnapshot?.threadId],
  );
  const composerRef = useMemo(
    () => createRef<ComposerHandle>(),
    [userId, bootstrapMe?.spaceId, composerDraftKey, activeSnapshot?.threadId],
  );
  const correspondenceScope = useMemo(
    () => ({}),
    [
      composerRef,
      recruitingWorkspaceView,
      recruitingRefresh,
      workspaceNewRole,
      boundRoleCrmMode,
      boundCrmTarget?.bindingEffectId,
      searchParams.get("crmCandidate"),
    ],
  );
  const currentCorrespondenceScope = useRef(correspondenceScope);
  currentCorrespondenceScope.current = correspondenceScope;
  const [selectedSchedulingPlan, setSelectedSchedulingPlan] = useState<{
    scope: string | undefined;
    threadId: string;
    emailId: string;
    id: string;
  } | null>(null);
  const [selectedCorrespondence, setSelectedCorrespondence] = useState<{
    scope: typeof correspondenceScope;
    reference: RecruitingCorrespondenceReference;
  } | null>(null);
  const selectCorrespondence = useCallback(
    (reference: RecruitingCorrespondenceReference | undefined) => {
      if (
        currentCorrespondenceScope.current !== correspondenceScope ||
        !discussionScope.current.active
      )
        return;
      setSelectedSchedulingPlan((current) =>
        current &&
        reference &&
        current.threadId === reference.threadId &&
        current.emailId === reference.emailId
          ? current
          : null,
      );
      setSelectedCorrespondence(
        reference && recruitingWorkspaceView === "inbox" && !workspaceNewRole
          ? { scope: correspondenceScope, reference }
          : null,
      );
    },
    [correspondenceScope, recruitingWorkspaceView, workspaceNewRole],
  );
  const currentRecruitingCacheScope = useRef(recruitingCacheScope);
  currentRecruitingCacheScope.current = recruitingCacheScope;
  const [selectedContact, setSelectedContact] = useState<{
    scope: string | undefined;
    contact: RecruitingChatContact;
  } | null>(null);
  const chatContextApi = useMemo(
    () => ({
      setSelectedContact: (contact: RecruitingChatContact | null) =>
        setSelectedContact(
          contact ? { scope: currentRecruitingCacheScope.current, contact } : null,
        ),
      setSelectedEmail: selectCorrespondence,
    }),
    [selectCorrespondence],
  );
  // The candidate whose email the workbench (Inbox tab or detail panel) has selected.
  const selectedReplyCandidate = useRef<string>(undefined);
  selectedReplyCandidate.current =
    selectedContact && selectedContact.scope === recruitingCacheScope
      ? selectedContact.contact.reference
      : undefined;
  const chatRoleTitle =
    !showToolActivity && inGroup ? (activeGroup?.name ?? activeSnapshot?.groupName) : undefined;
  // A message sent while the role chat is closed opens it, so the send and its reply are seen.
  const sendFromComposer: typeof sendMessage = (...args) => {
    if (roleChatWorkspace && !roleChatOpen) setRoleChatOpen(true);
    return (emptyCrmChat ? sendCrmRoleMessage : sendMessage)(...args);
  };
  function openRoleChat(text?: string, selection?: RecruitingCandidateSelection) {
    recruitingDetail.close();
    if (roleBriefOpen) closeRoleBrief(true);
    if (text) composerRef.current?.insertContext({ draftKey: composerDraftKey, text, selection });
    if (roleChatWorkspace) {
      setRoleChatOpen(true);
      requestAnimationFrame(() =>
        roleChatSection.current
          ?.querySelector<HTMLTextAreaElement>('textarea[name="chat-message"]')
          ?.focus(),
      );
    } else openRecruitingView("conversation");
  }
  /**
   * A page button's request goes to the role as the recruiter's message, through the composer's
   * send path so it carries the selected email; the composer's own draft stays untouched.
   */
  async function sendRoleRequest(text: string): Promise<boolean> {
    recruitingDetail.close();
    const sent = await sendFromComposer(text, [], crypto.randomUUID(), false, {
      attachments: false,
    });
    if (sent) openRoleChat();
    else openRoleChat(text);
    return sent;
  }
  const candidateFeedbackRecipients = inGroup
    ? (activeSnapshot?.members ?? activeGroup?.members ?? [])
        .filter((_member, index) => showToolActivity || index === 0)
        .map((member) => ({
          id: member.botId,
          name: member.name,
        }))
    : undefined;
  const discussionScope = useRef({
    composerRef,
    panel,
    workspaceCandidates,
    active: true,
    candidateFeedbackRecipients,
  });
  discussionScope.current.composerRef = composerRef;
  discussionScope.current.panel = panel;
  discussionScope.current.workspaceCandidates = workspaceCandidates;
  discussionScope.current.candidateFeedbackRecipients = candidateFeedbackRecipients;
  useLayoutEffect(() => {
    discussionScope.current.active = true;
    return () => {
      discussionScope.current.active = false;
    };
  }, []);
  async function draftCrmReply(draft: CrmReplyDraftContext) {
    const role = currentBindingRead?.workspace;
    const bound = boundCrmTarget;
    const isCurrent = () =>
      Boolean(
        userId &&
          bootstrapMe?.spaceId &&
          boundRoleCrmMode &&
          !crmMode &&
          inGroup &&
          role &&
          bound &&
          discussionScope.current.active &&
          discussionScope.current.composerRef === composerRef &&
          currentCorrespondenceScope.current === correspondenceScope &&
          botsRefreshUser.current.id === userId &&
          (selectedSpaceId() ?? bootstrapMe.spaceId) === bootstrapMe.spaceId &&
          activeGroupId.current === groupId &&
          snapshotRef.current?.threadId === draft.threadId &&
          draft.threadId === activeSnapshot?.threadId &&
          draft.candidateId === selectedReplyCandidate.current &&
          draft.source.serverId === bound.target.mcpServerId &&
          draft.source.serverRevision === bound.target.serverRevision &&
          draft.source.organizationId === bound.target.organizationId &&
          draft.crmRoleId === bound.target.crmRoleId,
      );
    if (!isCurrent() || !role || !bound) return;
    try {
      const workspace = await rpc.recruiting.getWorkspace({ threadId: draft.threadId });
      if (!isCurrent()) return;
      const target = workspace?.crmTarget?.target;
      if (
        workspace?.role.id !== role.role.id ||
        workspace.revision.id !== role.revision.id ||
        workspace.crmTarget?.bindingEffectId !== bound.bindingEffectId ||
        target?.mcpServerId !== bound.target.mcpServerId ||
        target.serverRevision !== bound.target.serverRevision ||
        target.organizationId !== bound.target.organizationId ||
        target.crmRoleId !== bound.target.crmRoleId ||
        target.crmClientId !== bound.target.crmClientId ||
        target.clientLabel !== bound.target.clientLabel ||
        target.roleLabel !== bound.target.roleLabel
      )
        throw new Error(t`This role changed. Select the candidate again.`);
      const reference = [
        t`Role: ${workspace.role.title}`,
        ...(draft.candidateName ? [t`Name: ${draft.candidateName}`] : []),
        ...(draft.candidateEmail ? [t`Email: ${draft.candidateEmail}`] : []),
        ...(draft.email.sender ? [t`Original sender: ${draft.email.sender}`] : []),
        ...(draft.email.recipients.length
          ? [t`Original recipients: ${draft.email.recipients.join(", ")}`]
          : []),
        ...(draft.email.subject ? [t`Subject: ${draft.email.subject}`] : []),
        ...(draft.email.date ? [t`Date: ${draft.email.date}`] : []),
      ].join("\n");
      openRoleChat(
        `${t`Reply to the selected email`}\n${reference.replace(/(^|\r\n|[\r\n\u2028\u2029])/g, "$1> ")}\n\n${t`Read this person's original email and complete conversation using the saved records and mailbox. Verify the person and current role, then prepare an editable reply card with the sender, original email, recipients, Cc and reply body. Do not send until I choose Send on the card.`}`,
      );
    } catch (error) {
      if (isCurrent()) setSendError(errorText(error, t`Failed to load recruiting data`));
    }
  }
  function candidateScopeCurrent(candidate: CandidateDiscussionContext) {
    return Boolean(
      userId &&
        bootstrapMe?.spaceId &&
        discussionScope.current.active &&
        discussionScope.current.composerRef === composerRef &&
        (discussionScope.current.panel === "recruiting" ||
          discussionScope.current.workspaceCandidates) &&
        (selectedSpaceId() ?? bootstrapMe.spaceId) === bootstrapMe.spaceId &&
        candidate.threadId === activeSnapshot?.threadId &&
        (inGroup ? activeGroupId.current === groupId : activeBotId.current === active?.id),
    );
  }
  const candidateRequests = useRef(new Map<string, string>());
  async function discussCandidate(candidate: CandidateDiscussionContext) {
    if (!candidateScopeCurrent(candidate)) return;
    const text =
      candidate.intent === "email_draft"
        ? `${candidateReferenceText(candidate)}${t`Prepare the first email and follow-ups for this person. Keep unknown facts marked, do not invent an email address, and save the drafts here without sending.`}`
        : candidateReferenceText(candidate);
    if (!candidate.intent) {
      if (!candidate.roleId || !candidate.candidateKey) return;
      composerRef.current?.insertContext({
        draftKey: composerDraftKey,
        text,
        selection: { roleId: candidate.roleId, candidateKeys: [candidate.candidateKey] },
      });
      if (!showToolActivity) openRoleChat();
      return;
    }
    if (
      sendingRef.current ||
      !candidate.roleId ||
      !candidate.roleRevisionId ||
      !candidate.candidateKey ||
      validatedThreadEpoch.current !== historyEpoch.current
    )
      return;
    const key = JSON.stringify([
      userId,
      bootstrapMe?.spaceId,
      composerDraftKey,
      candidate.threadId,
      candidate.roleId,
      candidate.roleRevisionId,
      candidate.candidateKey,
      candidate.intent,
      text,
    ]);
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    if (!showToolActivity) openRoleChat();
    try {
      const workspace = await rpc.recruiting.getWorkspace({ threadId: candidate.threadId });
      if (!candidateScopeCurrent(candidate)) return;
      if (
        workspace?.role.id !== candidate.roleId ||
        workspace?.revision.id !== candidate.roleRevisionId
      )
        throw new Error(t`This role changed. Select the candidate again.`);
      const clientNonce = candidateRequests.current.get(key) ?? newClientId();
      candidateRequests.current.set(key, clientNonce);
      await rpc.threads.followUp({
        ...(inGroup ? { groupId: groupId! } : { botId: active!.id }),
        recruitingContext: recruitingChatContext(candidate.roleTitle, {
          name: candidate.name || candidate.linkedinUrl || candidate.candidateKey,
          reference: candidate.candidateKey,
          ...(candidate.intent === "email_draft" ? { intent: candidate.intent } : {}),
        }),
        text,
        clientNonce,
      });
      if (candidateRequests.current.get(key) === clientNonce) candidateRequests.current.delete(key);
      if (candidateScopeCurrent(candidate)) {
        if (inGroup) void refreshGroupThread(groupId!).catch(() => undefined);
        else void refreshThread(active!.id).catch(() => undefined);
      }
    } catch (error) {
      if (candidateScopeCurrent(candidate))
        setSendError(errorText(error, t`Failed to send message`));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }
  async function feedbackCandidate(
    candidate: CandidateDiscussionContext,
    feedback: CandidateFeedback,
    clientNonce: string,
  ): Promise<boolean> {
    if (!candidateScopeCurrent(candidate)) return false;
    if (
      !candidate.roleId ||
      !candidate.roleRevisionId ||
      !candidate.roleVersion ||
      !candidate.candidateKey
    )
      return false;
    const decision =
      feedback.choice === "hold" || feedback.choice === "pass" || feedback.choice === "resume";
    if (
      decision &&
      (candidate.candidateRevision === undefined ||
        !Number.isSafeInteger(candidate.candidateRevision) ||
        candidate.candidateRevision < 0)
    )
      return false;
    if (feedback.recipientBotId && !inGroup) return false;
    if (
      inGroup &&
      !discussionScope.current.candidateFeedbackRecipients?.some(
        (member) => member.id === feedback.recipientBotId,
      )
    )
      return false;
    const choice = {
      good_example: t`Good example`,
      not_fit: t`Not a fit`,
      skip: t`Skip for now`,
      hold: t`Pause consideration`,
      pass: t`Stop considering`,
      resume: t`Resume consideration`,
    }[feedback.choice];
    const text = `${candidateReferenceText(candidate)}${t`Candidate feedback`}: ${choice}\n\n${feedback.reason}`;
    const receipt = await rpc.threads.followUp({
      ...(inGroup
        ? { groupId: groupId!, mentions: [feedback.recipientBotId!] }
        : { botId: active!.id }),
      text,
      recruitingFeedback: {
        roleId: candidate.roleId,
        roleRevisionId: candidate.roleRevisionId,
        expectedRoleRevision: candidate.roleVersion,
        candidateKeys: [candidate.candidateKey],
        ...(decision
          ? {
              candidateRevisions: [
                {
                  candidateKey: candidate.candidateKey,
                  expectedRevision: candidate.candidateRevision!,
                },
              ],
            }
          : {}),
        choice: feedback.choice,
      },
      clientNonce,
    });
    if (candidateScopeCurrent(candidate)) {
      if (inGroup) void refreshGroupThread(groupId!).catch(() => undefined);
      else void refreshThread(active!.id).catch(() => undefined);
    }
    return receipt.ok;
  }
  /** The recruiter's own text into the role conversation; the coordinator routes it. */
  async function sendRoleText(text: string, selection?: RecruitingCandidateSelection): Promise<boolean> {
    if (!inGroup && !active) return false;
    const key = selection && JSON.stringify([userId, bootstrapMe?.spaceId, composerDraftKey, text, selection]);
    const clientNonce = (key && candidateRequests.current.get(key)) || newClientId();
    if (key) candidateRequests.current.set(key, clientNonce);
    await rpc.threads.send({
      ...(inGroup ? { groupId: groupId! } : { botId: active!.id }),
      text,
      ...(selection ? { recruitingContext: { selection } } : {}),
      clientNonce,
    });
    if (key && candidateRequests.current.get(key) === clientNonce) candidateRequests.current.delete(key);
    if (inGroup) void refreshGroupThread(groupId!).catch(() => undefined);
    else void refreshThread(active!.id).catch(() => undefined);
    return true;
  }

  const managedConnectionBots =
    !booting &&
    bootstrapMe?.userId === userId &&
    (selectedSpaceId() ?? bootstrapMe?.spaceId) === bootstrapMe?.spaceId
      ? bots.filter((bot) => !bot.archivedAt && bot.spaceId === bootstrapMe?.spaceId)
      : [];
  const managedConnectionMain = managedConnectionBots.find(
    (bot) => bot.spawnKey === `recruiting:${userId}:main`,
  );
  const connectionMemberIds = workspaceNewRole
    ? managedConnectionMain
      ? ["main", "outreach", "scheduling"].flatMap((key) => {
          const bot = managedConnectionBots.find(
            (bot) => bot.spawnKey === `recruiting:${userId}:${key}`,
          );
          return bot ? [bot.id] : [];
        })
      : []
    : validatedThreadEpoch.current === historyEpoch.current &&
        (inGroup
          ? snapshotRef.current?.groupId === groupId
          : snapshotRef.current?.botId === active?.id)
      ? inGroup
        ? (snapshotRef.current?.members ?? []).map((member) => member.botId)
        : active
          ? [active.id]
          : []
      : [];
  const recruitingConnectionBot = (key: "outreach" | "scheduling") =>
    managedConnectionBots.find(
      (bot) =>
        connectionMemberIds.includes(bot.id) && bot.spawnKey === `recruiting:${userId}:${key}`,
    )?.id;

  const transcriptMessages = useMemo(
    () =>
      userVisibleMessages(activeSnapshot?.messages ?? [], {
        includePeerReceipts: showToolActivity,
        includeConversationHandoffs: true,
      }),
    [activeSnapshot?.messages, showToolActivity],
  );
  const transcriptArtifactTarget = useMemo<ArtifactTarget>(
    () => (inGroup ? { groupId: groupId ?? "" } : { botId: active?.id ?? "" }),
    [active?.id, groupId, inGroup],
  );
  const sequenceScopeKey = JSON.stringify([
    userId,
    bootstrapMe?.spaceId,
    activeSnapshot?.threadId,
    transcriptArtifactTarget,
    workspaceCorrespondence,
  ]);
  const sequenceScope = useRef(sequenceScopeKey);
  sequenceScope.current = sequenceScopeKey;
  async function saveSequenceDraft(input: RecruitingSequenceSaveInput) {
    const scopeCurrent = () =>
      discussionScope.current.active &&
      sequenceScope.current === sequenceScopeKey &&
      (selectedSpaceId() ?? bootstrapMe?.spaceId) === bootstrapMe?.spaceId;
    if (!userId || !bootstrapMe?.spaceId || !activeSnapshot?.threadId || !scopeCurrent())
      throw new Error(t`Return to the original role before saving this draft.`);
    const recipient = activeSnapshot.members?.[0] ?? activeGroup?.members?.[0];
    if (inGroup && !recipient)
      throw new Error(t`Wait for this role to finish loading before saving.`);
    const source = transcriptMessages
      .flatMap((message) => message.blocks)
      .find((block) => block.kind === "file" && block.artifactId === input.sourceArtifactId);
    if (source?.kind !== "file" || source.mimeType !== "application/json")
      throw new Error(t`Open the saved emails before editing them.`);
    const { RecruitingOutreachSequenceSchema } = await import("./shell-action-validation");
    const sequence = RecruitingOutreachSequenceSchema.parse({
      ...input.sequence,
      revisesArtifactId: input.sourceArtifactId,
    });
    const contentBase64 = await readFileAsBase64(
      new File([JSON.stringify(sequence, null, 2)], source.name, { type: "application/json" }),
    );
    if (!scopeCurrent()) throw new Error(t`Return to the original role before saving this draft.`);
    const artifact = await rpc.artifacts.create({
      ...transcriptArtifactTarget,
      name: source.name,
      mimeType: "application/json",
      contentBase64,
      clientNonce: input.clientNonce,
    });
    if (!scopeCurrent())
      throw new Error(
        t`The file was saved. Return to the original role and retry to share it there.`,
      );
    await rpc.threads.followUp({
      ...transcriptArtifactTarget,
      ...(inGroup ? { mentions: [recipient!.botId] } : {}),
      artifactIds: [artifact.id],
      clientNonce: input.clientNonce,
      text: t`I edited the attached emails. Keep them as the current unsent draft for this role. Do not send or schedule anything.`,
    });
    if (scopeCurrent()) {
      if (inGroup) void refreshGroupThread(groupId!).catch(() => undefined);
      else void refreshThread(active!.id).catch(() => undefined);
    }
  }

  const [openingCrmRole, setOpeningCrmRole] = useState<{
    selection: CrmBrowseSelection;
    view: RecruitingWorkspaceView;
    error?: string;
  } | null>(null);
  const crmRoleOpenRequest = useRef(0);
  const crmOpenLocation = JSON.stringify([groupId, active?.id, searchParams.toString()]);
  const currentCrmOpenLocation = useRef(crmOpenLocation);
  currentCrmOpenLocation.current = crmOpenLocation;
  function crmRoleBotIds() {
    return activeGroup && canCreateRoleFrom(activeGroup.id)
      ? activeGroup.members.map((member) => member.botId)
      : ["main", "outreach", "scheduling"].flatMap((key) => {
          const bot = managedConnectionBots.find(
            (bot) => bot.spawnKey === `recruiting:${userId}:${key}`,
          );
          return bot ? [bot.id] : [];
        });
  }
  async function openCrmRole(
    selection: CrmBrowseSelection,
    view: RecruitingWorkspaceView = "results",
  ) {
    const crmRoleId = selection.crmRoleId;
    if (!crmRoleId) return;
    const request = ++crmRoleOpenRequest.current;
    const submittedScope = crmComposerScope;
    const submittedUser = botsRefreshUser.current;
    const submittedSpace = bootstrapMe?.spaceId;
    const stillCurrent = () =>
      request === crmRoleOpenRequest.current &&
      currentCrmOpenLocation.current === crmOpenLocation &&
      currentCrmComposerScope.current === submittedScope &&
      botsRefreshUser.current === submittedUser &&
      (selectedSpaceId() ?? submittedSpace) === submittedSpace;
    const createGroup = (botIds: string[]) =>
      rpc.groups.create({
        name: t`Recruiting`,
        botIds,
        crmRoleReference: {
          sourceId: selection.serverId,
          serverRevision: selection.serverRevision,
          organizationId: selection.organizationId,
          crmRoleId,
        },
      });
    const remember = (group: Group) =>
      setGroups((current) =>
        current.some((item) => item.id === group.id)
          ? current.map((item) => (item.id === group.id ? group : item))
          : [group, ...current],
      );
    // A role that already has a conversation opens at once; the server refresh follows quietly.
    const opened = groups.find(
      (group) =>
        group.crmRoleReference &&
        matchesCrmRole(selection, {
          serverId: group.crmRoleReference.sourceId,
          serverRevision: group.crmRoleReference.serverRevision,
          organizationId: group.crmRoleReference.organizationId,
          crmRoleId: group.crmRoleReference.crmRoleId,
        }),
    );
    if (opened) {
      enterCrmRole(opened);
      const botIds = crmRoleBotIds();
      if (botIds.length >= GROUP_MEMBER_MIN)
        void createGroup(botIds)
          .then(remember)
          .catch(() => undefined);
      return;
    }
    setOpeningCrmRole({ selection, view });
    try {
      const botIds = crmRoleBotIds();
      if (botIds.length < GROUP_MEMBER_MIN)
        throw new Error(t`The recruiting team is not ready yet.`);
      const group = await createGroup(botIds);
      if (!stillCurrent()) return;
      remember(group);
      enterCrmRole(group);
    } catch (error) {
      if (stillCurrent())
        setOpeningCrmRole({
          selection,
          view,
          error: errorText(error, t`Could not open this role.`),
        });
    } finally {
      if (!stillCurrent() && request === crmRoleOpenRequest.current) setOpeningCrmRole(null);
    }

    function enterCrmRole(group: Group) {
      setSelectedContact(null);
      setSelectedCorrespondence(null);
      setPanel(null);
      setMobileSidebarOpen(false);
      setOpeningCrmRole(null);
      const search = new URLSearchParams({ view });
      // Preserve an exact person link while converting an older role URL.
      if (matchesCrmRole(selection, crmSelection) && searchParams.get("crmCandidate"))
        search.set("crmCandidate", searchParams.get("crmCandidate")!);
      navigate(`/app/g/${group.id}?${search}`);
      void refreshBots().catch(() => undefined);
    }
  }
  const legacyCrmOpenKey =
    crmMode && crmSelection?.crmRoleId
      ? JSON.stringify([userId, bootstrapMe?.spaceId, crmSelection])
      : null;
  const openedLegacyCrmKey = useRef<string | null>(null);
  useEffect(() => {
    if (!legacyCrmOpenKey) {
      openedLegacyCrmKey.current = null;
      return;
    }
    if (!initialBotsLoaded || !crmSelection || openedLegacyCrmKey.current === legacyCrmOpenKey)
      return;
    openedLegacyCrmKey.current = legacyCrmOpenKey;
    void openCrmRole(crmSelection, recruitingWorkspaceView);
  }, [legacyCrmOpenKey, initialBotsLoaded]);
  const pendingCrmRoleSends = useRef(
    new Map<
      string,
      {
        group: Awaited<ReturnType<typeof rpc.groups.create>>;
        artifactIds: string[];
      }
    >(),
  );
  async function sendCrmRoleMessage(
    text: string,
    mentions: ComposerMention[],
    clientNonce: string,
  ) {
    if (!crmSelection?.crmRoleId || !emptyCrmChat || sending || mentions.length) return false;
    const submittedScope = crmComposerScope;
    const submittedUser = botsRefreshUser.current;
    const submittedSpace = bootstrapMe?.spaceId;
    const stillCurrent = () =>
      currentCrmComposerScope.current === submittedScope &&
      botsRefreshUser.current === submittedUser &&
      (selectedSpaceId() ?? submittedSpace) === submittedSpace;
    const attachments = attachmentsForThread(pendingAttachments, composerDraftKey);
    if (!text.trim() && !attachments.length) return false;
    const botIds = crmRoleBotIds();
    if (botIds.length < GROUP_MEMBER_MIN) return false;
    const reference = {
      sourceId: crmSelection.serverId,
      serverRevision: crmSelection.serverRevision,
      organizationId: crmSelection.organizationId,
      crmRoleId: crmSelection.crmRoleId,
    };
    const key = JSON.stringify([
      submittedScope,
      clientNonce,
      text,
      attachments.map((item) => item.id),
    ]);
    setSending(true);
    sendingRef.current = true;
    setSendError(null);
    try {
      let attempt = pendingCrmRoleSends.current.get(key);
      if (!attempt) {
        const group = await rpc.groups.create({
          name: t`Recruiting`,
          botIds,
          crmRoleReference: reference,
        });
        attempt = { group, artifactIds: [] };
        pendingCrmRoleSends.current.set(key, attempt);
      }
      if (!stillCurrent()) return false;
      const group = attempt.group;
      setGroups((current) =>
        current.some((item) => item.id === group.id)
          ? current.map((item) => (item.id === group.id ? group : item))
          : [group, ...current],
      );
      for (const pending of attachments.slice(attempt.artifactIds.length)) {
        const mimeType = inferAttachmentMimeType(pending.file.name, pending.file.type);
        if (!mimeType)
          throw new Error(
            isXlsxFileName(pending.file.name)
              ? t`XLSX is not supported yet. Save as CSV and upload again.`
              : t`Unsupported file type: ${pending.file.name}`,
          );
        const contentBase64 = await readFileAsBase64(pending.file);
        if (!stillCurrent()) return false;
        const artifact = await rpc.artifacts.create({
          groupId: group.id,
          name: pending.file.name,
          mimeType,
          contentBase64,
        });
        attempt.artifactIds.push(artifact.id);
      }
      if (!stillCurrent()) return false;
      const recruitingContext = recruitingChatContext(
        group.name,
        selectedContact?.scope === currentRecruitingCacheScope.current
          ? selectedContact?.contact
          : undefined,
      );
      await rpc.threads.followUp({
        groupId: group.id,
        text: text.trim() ? text : t`Read the attached materials for this role.`,
        crmRoleReference: reference,
        ...(recruitingContext ? { recruitingContext } : {}),
        mentions: [group.members[0]!.botId],
        clientNonce,
        ...(attempt.artifactIds.length ? { artifactIds: attempt.artifactIds } : {}),
      });
      pendingCrmRoleSends.current.delete(key);
      revokePendingAttachmentPreviews(attachments);
      setPendingAttachments((current) =>
        current.filter((item) => item.threadKey !== composerDraftKey),
      );
      if (stillCurrent()) {
        navigate(`/app/g/${group.id}?view=${recruitingWorkspaceView}`);
        void refreshBots().catch(() => undefined);
      }
      return true;
    } catch (error) {
      if (stillCurrent()) setSendError(errorText(error, t`Failed to send message`));
      return false;
    } finally {
      setSending(false);
      sendingRef.current = false;
    }
  }

  return {
    showRoleWelcome,
    currentWorkspaceRead,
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
    recruitingViewHref,
    openAccountView,
    accountViewHref,
    activeRecruitingTab,
    changeRecruitingTab,
    composerRef,
    correspondenceScope,
    currentCorrespondenceScope,
    selectedSchedulingPlan,
    setSelectedSchedulingPlan,
    selectedCorrespondence,
    selectCorrespondence,
    currentRecruitingCacheScope,
    selectedContact,
    chatContextApi,
    recruitingDetail,
    chatRoleTitle,
    sendFromComposer,
    openRoleChat,
    sendRoleRequest,
    candidateFeedbackRecipients,
    discussionScope,
    draftCrmReply,
    discussCandidate,
    feedbackCandidate,
    sendRoleText,
    connectionMemberIds,
    recruitingConnectionBot,
    transcriptMessages,
    transcriptArtifactTarget,
    saveSequenceDraft,
    openingCrmRole,
    openCrmRole,
  };
}
