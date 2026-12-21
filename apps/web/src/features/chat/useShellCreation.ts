import { useLingui } from "@lingui/react/macro";
import type { Bot, ComputerMode, Group, Me } from "@rakazo/contracts";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useRef, useState } from "react";
import type { NavigateFunction } from "react-router-dom";
import { writeComposerDraft } from "../../shared/composer-draft";
import { scheduleFocusPrompt } from "../../shared/focus-prompt";
import type { Panel } from "../../shared/right-panel-state";
import { rpc, selectedSpaceId } from "../../shared/rpc";
import { announceRosterChange } from "../../shared/saved-shell";
import { errorText } from "../../shared/user-error";
import type { useShellRecruiting } from "./useShellRecruiting";

type GroupCreationAttempt = {
  key: string;
  groupId: string;
  created?: Group;
};

export function useShellCreation({
  botsRefreshUser,
  bootstrapMe,
  activeGroupId,
  activeBotId,
  discussionScope,
  userId,
  setCreatingGroup,
  setGroups,
  navigate,
  setPanel,
  refreshBots,
  canCreateRoleFrom,
  setMobileSidebarOpen,
  setSendError,
  botsRef,
  setBots,
  cancelFocusPrompt,
  focusPromptAbortRef,
  focusPromptBotIdRef,
  sendingRef,
  kruitGroupId,
  groups,
  pendingGroupCreations,
  reopenRoleCreation,
}: {
  botsRefreshUser: RefObject<{ id: string | undefined }>;
  bootstrapMe: Me | null | undefined;
  activeGroupId: RefObject<string | undefined>;
  activeBotId: RefObject<string | undefined>;
  discussionScope: ReturnType<typeof useShellRecruiting>["discussionScope"];
  userId: string | undefined;
  setCreatingGroup: Dispatch<SetStateAction<boolean>>;
  setGroups: Dispatch<SetStateAction<Group[]>>;
  navigate: NavigateFunction;
  setPanel: (next: Panel | ((current: Panel) => Panel)) => void;
  refreshBots: (includeArchived?: boolean, replaceBotOrder?: boolean) => Promise<void>;
  canCreateRoleFrom: (id: string) => boolean;
  setMobileSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setSendError: Dispatch<SetStateAction<string | null>>;
  botsRef: RefObject<Bot[]>;
  setBots: Dispatch<SetStateAction<Bot[]>>;
  cancelFocusPrompt: () => void;
  focusPromptAbortRef: RefObject<AbortController | null>;
  focusPromptBotIdRef: RefObject<string | null>;
  sendingRef: RefObject<boolean>;
  /** The main Kruit chat; a new role gets its recruiting team. */
  kruitGroupId: string | undefined;
  groups: Group[];
  /** Roles opened before the server created them; thread reads wait on these. */
  pendingGroupCreations: RefObject<Map<string, Promise<Group>>>;
  /** Show the new-role form again, even if the route is still changing. */
  reopenRoleCreation: () => void;
}) {
  const { t } = useLingui();
  // The role form's submission state; New role no longer submits a form (it opens a conversation).
  const submittingRoleGroup: string | null = null;
  const [roleCreationError, setRoleCreationError] = useState<string | null>(null);
  const pendingGroupCreation = useRef<GroupCreationAttempt | null>(null);
  async function createGroup(input: { name: string; botIds: string[] }) {
    return openGroupAtOnce(input, (groupId) =>
      rpc.groups.create({ id: groupId, name: input.name, botIds: input.botIds }),
    );
  }

  // The group shows and opens at once under an id picked here; the server catches up behind it.
  async function openGroupAtOnce(
    input: { name: string; botIds: string[] },
    create: (groupId: string) => Promise<Group>,
    path = (groupId: string) => `/app/g/${groupId}`,
  ) {
    const submittedUser = botsRefreshUser.current;
    const submittedSpace = bootstrapMe?.spaceId;
    const sameAccount = () =>
      submittedUser.id === userId &&
      botsRefreshUser.current === submittedUser &&
      (selectedSpaceId() ?? submittedSpace) === submittedSpace;
    if (!discussionScope.current.active || !sameAccount())
      throw new Error(t`The workspace changed. Open the role again.`);
    const key = JSON.stringify([userId, submittedSpace, input]);
    const attempt: GroupCreationAttempt =
      pendingGroupCreation.current?.key === key
        ? pendingGroupCreation.current
        : { key, groupId: crypto.randomUUID() };
    pendingGroupCreation.current = attempt;
    const groupId = attempt.groupId;
    const openedFrom = activeGroupId.current;
    const now = new Date().toISOString();
    // The role shows and opens at once; the server catches up behind it.
    const proxy: Group = attempt.created ?? {
      id: groupId,
      spaceId: submittedSpace ?? "",
      name: input.name,
      pinned: false,
      sectionId: null,
      archivedAt: null,
      members: input.botIds.map((botId) => {
        const bot = botsRef.current.find((item) => item.id === botId);
        return { botId, name: bot?.name ?? "", color: bot?.color ?? "" };
      }),
      threadId: "",
      preview: "",
      unread: false,
      updatedAt: now,
      createdAt: now,
    };
    setCreatingGroup(true);
    setRoleCreationError(null);
    setGroups((current) =>
      current.some((item) => item.id === groupId) ? current : [proxy, ...current],
    );
    navigate(path(groupId));
    setPanel(null);
    const creation = attempt.created ? Promise.resolve(attempt.created) : create(groupId);
    pendingGroupCreations.current.set(groupId, creation);
    void (async () => {
      const group = await creation;
      attempt.created = group;
      if (!sameAccount()) return;
      setGroups((current) => [
        group,
        ...current.filter((item) => item.id !== group.id && item.id !== groupId),
      ]);
      // A server that predates client ids names the role itself; follow it there.
      // The route may not have rendered the proxy yet, so the page it left still counts.
      if (
        group.id !== groupId &&
        (activeGroupId.current === groupId || activeGroupId.current === openedFrom)
      )
        navigate(`/app/g/${group.id}`, { replace: true });
      if (pendingGroupCreation.current === attempt) pendingGroupCreation.current = null;
      await refreshBots().catch(() => undefined);
    })()
      .catch((error: unknown) => {
        if (!sameAccount()) return;
        // Bring the submission back so nothing typed is lost; Continue retries with the same ids.
        if (!attempt.created)
          setGroups((current) => current.filter((item) => item.id !== groupId || item.threadId));
        setRoleCreationError(errorText(error, t`Could not create group`));
        reopenRoleCreation();
      })
      .finally(() => {
        if (pendingGroupCreations.current.get(groupId) === creation)
          pendingGroupCreations.current.delete(groupId);
        setCreatingGroup(false);
      });
  }

  // New role opens the role's own new conversation at once, with the account's recruiting team;
  // the recruiter writes the job there (users 12-19/12-20: not through Kruit's chat).
  function startNewRole(sourceId: string, description = "") {
    if (!canCreateRoleFrom(sourceId)) return;
    const team = groups.find((group) => group.id === kruitGroupId)?.members ?? [];
    if (!team.length) return;
    setRoleCreationError(null);
    setMobileSidebarOpen(false);
    void openGroupAtOnce(
      { name: t`New role`, botIds: team.map((member) => member.botId) },
      async (groupId) => {
        if (description) writeComposerDraft(`group:${groupId}`, description);
        return rpc.recruiting.newRole({ groupId });
      },
      (groupId) => `/app/g/${groupId}?view=conversation`,
    );
  }

  function restoreGroup(groupId: string) {
    return rpc.groups
      .restore({ groupId })
      .then(() => {
        announceRosterChange(userId, bootstrapMe?.spaceId);
        return refreshBots(true);
      })
      .catch((error) => setSendError(errorText(error, t`Could not continue`)));
  }

  async function createBot(input: {
    name: string;
    title: string;
    description: string;
    computerMode: ComputerMode;
  }) {
    const { normalizeCreateBotProfile } = await import("./shell-action-validation");
    const isFirstBot = botsRef.current.length === 0;
    const bot = await rpc.bots.create({
      ...normalizeCreateBotProfile(input),
      notifyOnFinish: true,
      computerMode: input.computerMode,
    });
    setBots((current) =>
      current.some((item) => item.id === bot.id) ? current : [bot, ...current],
    );
    navigate(`/app/${bot.id}`);
    setPanel(null);
    // Register cancellation before awaiting start so leaving the bot during
    // startup cannot miss the abort and still schedule a late focus card.
    cancelFocusPrompt();
    const controller = new AbortController();
    focusPromptAbortRef.current = controller;
    focusPromptBotIdRef.current = bot.id;
    const started = await rpc.onboarding
      .start({ botId: bot.id })
      .then(() => true)
      .catch(() => false);
    if (!started || controller.signal.aborted || focusPromptBotIdRef.current !== bot.id) {
      if (focusPromptAbortRef.current === controller) {
        focusPromptAbortRef.current = null;
        focusPromptBotIdRef.current = null;
      }
      await refreshBots().catch(() => undefined);
      return;
    }
    void scheduleFocusPrompt({
      immediate: isFirstBot,
      signal: controller.signal,
      shouldSkip: () => sendingRef.current,
      prompt: async () => {
        if (focusPromptBotIdRef.current !== bot.id || activeBotId.current !== bot.id) return;
        await rpc.onboarding.promptFocus({ botId: bot.id }).catch(() => undefined);
      },
    }).finally(() => {
      if (focusPromptAbortRef.current === controller) {
        focusPromptAbortRef.current = null;
        focusPromptBotIdRef.current = null;
      }
    });
    await refreshBots().catch(() => undefined);
  }

  return {
    createGroup,
    startNewRole,
    restoreGroup,
    createBot,
    roleCreationError,
    submittingRoleGroup,
  };
}
