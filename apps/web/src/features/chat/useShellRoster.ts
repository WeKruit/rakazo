import type {
  Bot,
  BotSection,
  Group,
  Me,
  ProductEvent,
  SearchHit,
  SidebarBotState,
  Space,
} from "@rakazo/contracts";
import { reorderBotTo, runAccountSubscription } from "@rakazo/core";
import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { NavigateFunction } from "react-router-dom";
import { takeInitialBootstrap } from "../../shared/bootstrap";
import {
  applyAccountFrame,
  applyBotStatus,
  applyGroupRunStatus,
  botStatusFromRunEvent,
} from "../../shared/bot-run-status";
import { markOnce } from "../../shared/performance";
import { retryTransientRead } from "../../shared/read-retry";
import type { RecruitingChange } from "../../shared/recruiting-changes";
import { publishRecruitingChange } from "../../shared/recruiting-changes";
import { savedRecruitingReadsLoaded } from "../../shared/recruiting-read-cache";
import { isAccountRecruitingView } from "../../shared/recruiting-read-view";
import { rpc, selectedSpaceId, selectSpace } from "../../shared/rpc";
import { savedShell, watchRosterChanges } from "../../shared/saved-shell";
import { getToolActivityEnabled, subscribeToolActivity } from "../../shared/tool-activity-preference";
import { sidebarGroupsForSpaces } from "./space-sidebar";

export const ARCHIVED_GROUPS_PER_PAGE = 20;

/** One page of archived roles and their total; a routed archived role is added so its link opens. */
async function readArchivedGroups(page: number, routedId: string | null, rolesOnly: boolean) {
  const read = await rpc.groups.page({
    archived: true,
    ...(rolesOnly ? { rolesOnly } : {}),
    offset: page * ARCHIVED_GROUPS_PER_PAGE,
    limit: ARCHIVED_GROUPS_PER_PAGE,
  });
  let groups = read.items;
  if (routedId && !groups.some((group) => group.id === routedId)) {
    const routed = await rpc.groups.get({ groupId: routedId }).catch(() => null);
    if (routed?.archivedAt) {
      const { messages: _messages, ...group } = routed;
      groups = [...groups, group];
    }
  }
  return { groups, total: read.total ?? read.items.length, page, rolesOnly };
}

function collapsedSidebarSectionsStorageKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return `rakazo:collapsed-sidebar-sections:${userId}`;
}

function collapsedRosterParentsStorageKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return `rakazo:collapsed-roster-parents:${userId}`;
}

function readCollapsedIdSet(storageKey: string | null): Set<string> {
  if (!storageKey) return new Set();
  try {
    const value = window.localStorage.getItem(storageKey);
    const keys: unknown = value ? JSON.parse(value) : [];
    return new Set(
      Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [],
    );
  } catch {
    return new Set();
  }
}

function toggleCollapsedIdSet(
  previous: ReadonlySet<string>,
  id: string,
  storageKey: string | null,
): Set<string> {
  const next = new Set(previous);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  if (storageKey) {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Keep the UI usable when storage is unavailable.
    }
  }
  return next;
}

function readCollapsedSidebarSections(userId: string | null | undefined): Set<string> {
  return readCollapsedIdSet(collapsedSidebarSectionsStorageKey(userId));
}

function readCollapsedRosterParents(userId: string | null | undefined): Set<string> {
  return readCollapsedIdSet(collapsedRosterParentsStorageKey(userId));
}

export function firstThreadRoute(
  bots: readonly Pick<Bot, "id">[],
  groups: readonly Pick<Group, "id">[],
  recruiting = false,
): string {
  if (recruiting && groups[0]) return `/app/g/${groups[0].id}?view=home`;
  if (bots[0]) return `/app/${bots[0].id}`;
  if (groups[0]) return `/app/g/${groups[0].id}`;
  return "/app";
}
/** Links that open a panel over any conversation (Settings on Usage after a purchase) keep it. */
const LINKED_PARAMS = ["settings", "purchase"];

/** Replaces the route with a landing route, keeping the linked panel parameters. */
function landOn(
  navigate: (to: string, options: { replace: true }) => void,
  current: URLSearchParams,
  route: string,
) {
  const url = new URL(route, "http://app.local");
  for (const name of LINKED_PARAMS) {
    const value = current.get(name);
    if (value) url.searchParams.set(name, value);
  }
  navigate(`${url.pathname}${url.search}`, { replace: true });
}

export function useShellRoster({
  userId,
  botId,
  groupId,
  navigate,
  searchParamsRef,
  setMobileSidebarOpen,
  onBootstrapThread,
  pendingGroupCreations,
  bootstrapThreadSettled,
}: {
  /** Roles opened before the server created them; a refresh keeps them listed and open. */
  pendingGroupCreations: RefObject<Map<string, Promise<unknown>>>;
  bootstrapThreadSettled: RefObject<Promise<void>>;
  userId: string | undefined;
  botId: string | undefined;
  groupId: string | undefined;
  navigate: NavigateFunction;
  searchParamsRef: RefObject<URLSearchParams>;
  setMobileSidebarOpen: (open: boolean) => void;
  onBootstrapThread: (bootstrap: Awaited<ReturnType<typeof takeInitialBootstrap>>) => void;
}) {
  const [groups, setGroups] = useState<Group[]>([]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  const [bots, setBots] = useState<Bot[]>([]);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const botOrderEpochRef = useRef(0);
  const pendingBotOrderRef = useRef<string[] | null>(null);
  const savingBotOrderRef = useRef(false);
  const [botSections, setBotSections] = useState<BotSection[]>([]);
  const botSectionsRef = useRef(botSections);
  botSectionsRef.current = botSections;
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [archivedBots, setArchivedBots] = useState<Bot[]>([]);
  const [archivedGroups, setArchivedGroups] = useState<Group[]>([]);
  const archivedGroupsRef = useRef(archivedGroups);
  archivedGroupsRef.current = archivedGroups;
  const [archivedGroupTotal, setArchivedGroupTotal] = useState(0);
  const [archivedGroupPage, setArchivedGroupPage] = useState(0);
  const archivedGroupPageRef = useRef(archivedGroupPage);
  archivedGroupPageRef.current = archivedGroupPage;
  const applyArchivedGroups = useCallback(
    (read: Awaited<ReturnType<typeof readArchivedGroups>>) => {
      setArchivedGroups(read.groups);
      setArchivedGroupTotal(read.total);
      setArchivedGroupPage(read.page);
    },
    [],
  );

  const [collapsedSidebarSections, setCollapsedSidebarSections] = useState(() => new Set<string>());
  const [collapsedRosterParents, setCollapsedRosterParents] = useState(() => new Set<string>());

  useEffect(() => {
    setCollapsedSidebarSections(readCollapsedSidebarSections(userId));
    setCollapsedRosterParents(readCollapsedRosterParents(userId));
  }, [userId]);

  const [query, setQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);

  const botsRefreshEpoch = useRef(0);
  const botsRefreshApplied = useRef(0);
  const archivedBotsRefreshEpoch = useRef(0);
  const botsRefreshInFlight = useRef<Promise<void> | null>(null);
  const pendingBotsRefresh = useRef<{
    user: { id: string | undefined };
    request: number;
    archivedRequest: number | null;
    includeArchived: boolean;
    replaceBotOrder: boolean;
  } | null>(null);
  const botsRefreshUser = useRef({ id: userId });
  if (botsRefreshUser.current.id !== userId) {
    botsRefreshUser.current = { id: userId };
    pendingBotsRefresh.current = null;
    botsRefreshEpoch.current++;
    archivedBotsRefreshEpoch.current++;
  }

  const [initialBotsLoaded, setInitialBotsLoaded] = useState(false);
  /** The sidebar on screen is the saved copy a reload painted, not yet a server read. */
  const [rosterFromSaved, setRosterFromSaved] = useState(false);
  const [bootstrapMe, setBootstrapMe] = useState<Me | null>();

  const showToolActivity = useSyncExternalStore(
    subscribeToolActivity,
    () => getToolActivityEnabled(bootstrapMe?.isDeploymentOwner === true),
    () => false,
  );

  const showToolActivityRef = useRef<boolean | null>(null);
  showToolActivityRef.current = bootstrapMe ? showToolActivity : null;

  const routeBotId = useRef<string | undefined>(botId);
  routeBotId.current = botId;
  const routeGroupId = useRef<string | undefined>(groupId);
  routeGroupId.current = groupId;
  const isAccountRoute = () =>
    !routeGroupId.current &&
    !routeBotId.current &&
    (isAccountRecruitingView(searchParamsRef.current.get("view")) ||
      ["analytics", "todo", "roles", "company"].includes(searchParamsRef.current.get("view") ?? ""));

  const archivedPageRequest = useRef(0);
  const openArchivedGroupPage = useCallback(
    (page: number) => {
      const request = ++archivedPageRequest.current;
      const user = botsRefreshUser.current;
      return readArchivedGroups(page, null, showToolActivityRef.current === false).then((read) => {
        if (request === archivedPageRequest.current && user === botsRefreshUser.current)
          applyArchivedGroups(read);
      });
    },
    [applyArchivedGroups, botsRefreshUser],
  );
  const archiveMode = useRef<boolean | null>(null);
  useEffect(() => {
    if (!bootstrapMe) return;
    const previous = archiveMode.current;
    archiveMode.current = showToolActivity;
    if (previous !== null && previous !== showToolActivity)
      void openArchivedGroupPage(0).catch(() => undefined);
  }, [bootstrapMe, showToolActivity, openArchivedGroupPage]);
  const refreshBots = useCallback(
    (includeArchived = false, replaceBotOrder = false) => {
      const user = botsRefreshUser.current;
      if (!user.id) return Promise.resolve();
      const pending = pendingBotsRefresh.current;
      const request = ++botsRefreshEpoch.current;
      const archivedRequest = includeArchived ? ++archivedBotsRefreshEpoch.current : null;
      // ponytail: retain one pending refresh in this shell; merge triggers, never candidate data.
      pendingBotsRefresh.current = {
        user,
        request,
        archivedRequest:
          archivedRequest ?? (pending?.user === user ? pending.archivedRequest : null),
        includeArchived: includeArchived || (pending?.user === user && pending.includeArchived),
        replaceBotOrder: replaceBotOrder || (pending?.user === user && pending.replaceBotOrder),
      };
      if (botsRefreshInFlight.current) return botsRefreshInFlight.current;
      const refreshing = Promise.resolve().then(async () => {
        try {
          while (pendingBotsRefresh.current) {
            const { user, request, archivedRequest, includeArchived, replaceBotOrder } =
              pendingBotsRefresh.current;
            pendingBotsRefresh.current = null;
            if (user !== botsRefreshUser.current) continue;
            markOnce("rk:renderer:bots-request-start");
            const botOrderEpoch = botOrderEpochRef.current;
            const preserveBotOrder =
              savingBotOrderRef.current || pendingBotOrderRef.current !== null;
            const requests = [
              rpc.spaces.list(),
              includeArchived ? rpc.bots.listArchived() : Promise.resolve(null),
              includeArchived
                ? readArchivedGroups(
                    archivedGroupPageRef.current,
                    routeGroupId.current &&
                      !groupsRef.current.some((group) => group.id === routeGroupId.current)
                      ? routeGroupId.current
                      : null,
                    showToolActivityRef.current === false,
                  )
                : Promise.resolve(null),
            ] as const;
            try {
              const [navigation, archived, archivedGroupRead] = await Promise.all(requests);
              const archivedGroupList = archivedGroupRead?.groups ?? null;
              if (user !== botsRefreshUser.current) continue;
              const { bots: list, botSections: sections, groups: groupList } = navigation.current;
              markOnce("rk:renderer:bots-response");
              const botsFresh = request === botsRefreshEpoch.current;
              const archivedFresh =
                archivedRequest != null && archivedRequest === archivedBotsRefreshEpoch.current;
              if (!botsFresh && replaceBotOrder && botOrderEpoch === botOrderEpochRef.current) {
                const pending =
                  pendingBotsRefresh.current as (typeof pendingBotsRefresh)["current"];
                if (pending?.user === user) pending.replaceBotOrder = true;
              }
              if (!botsFresh && !archivedFresh) continue;
              if (archivedFresh && archived) setArchivedBots(archived);
              if (
                archivedFresh &&
                archivedGroupRead?.rolesOnly === (showToolActivityRef.current === false)
              )
                applyArchivedGroups(archivedGroupRead);
              if (!botsFresh) continue;
              if (
                botOrderEpoch === botOrderEpochRef.current &&
                (replaceBotOrder || (!preserveBotOrder && !savingBotOrderRef.current))
              ) {
                setBots(list);
              }
              setBotSections(sections);
              setGroups((current) => [
                ...current.filter(
                  (group) =>
                    pendingGroupCreations.current.has(group.id) &&
                    !groupList.some((listed) => listed.id === group.id),
                ),
                ...groupList,
              ]);
              setSpaces(navigation.spaces);
              setInitialBotsLoaded(true);
              setRosterFromSaved(false);
              botsRefreshApplied.current = request;
              if (showToolActivityRef.current === false && isAccountRoute()) continue;
              if (
                includeArchived &&
                list.length === 0 &&
                archived?.length === 0 &&
                groupList.length === 0 &&
                archivedGroupList?.length === 0 &&
                !navigation.spaces.some((space) => space.hasContent)
              ) {
                navigate("/onboarding", { replace: true });
                continue;
              }
              const developerView = showToolActivityRef.current;
              if (developerView === null) continue;
              const currentGroupId = routeGroupId.current;
              if (currentGroupId) {
                if (
                  !pendingGroupCreations.current.has(currentGroupId) &&
                  !groupList.some((group) => group.id === currentGroupId) &&
                  !(archivedGroupList ?? archivedGroupsRef.current).some(
                    (group) => group.id === currentGroupId,
                  )
                ) {
                  landOn(
                    navigate,
                    searchParamsRef.current,
                    firstThreadRoute(list, groupList, !developerView),
                  );
                }
                continue;
              }
              const currentBotId = routeBotId.current;
              if (!currentBotId || !list.some((bot) => bot.id === currentBotId)) {
                landOn(
                  navigate,
                  searchParamsRef.current,
                  firstThreadRoute(list, groupList, !developerView),
                );
              }
            } catch (error) {
              await Promise.allSettled(requests);
              // Other callers can enqueue while this failed batch settles.
              const pending = pendingBotsRefresh.current as (typeof pendingBotsRefresh)["current"];
              if (!pending) throw error;
              if (pending.user === user) {
                pending.includeArchived ||= includeArchived;
                pending.replaceBotOrder ||= replaceBotOrder;
                pending.archivedRequest ??= archivedRequest;
              }
            }
          }
        } finally {
          botsRefreshInFlight.current = null;
        }
      });
      botsRefreshInFlight.current = refreshing;
      return refreshing;
    },
    [navigate],
  );
  useEffect(() => {
    const spaceId = bootstrapMe?.spaceId;
    if (!spaceId || !userId) return;
    return watchRosterChanges(userId, spaceId, () => {
      void refreshBots(true).catch(() => undefined);
    });
  }, [userId, bootstrapMe?.spaceId, refreshBots]);

  // The account's one live stream keeps every bot and role current, in every tab, and passes on
  // recruiting data changes; each (re)connect opens with the full state, so nothing polls.
  const listsRef = useRef({ bots, groups });
  // A conversation being read for the first time, with the newest frame sent for it meanwhile.
  const readingGroups = useRef(new Map<string, SidebarBotState>());
  listsRef.current = { bots, groups };
  useEffect(() => {
    const spaceId = bootstrapMe?.spaceId;
    if (!userId || !spaceId) return;
    const abort = new AbortController();
    let attempted = false;
    void runAccountSubscription({
      signal: abort.signal,
      subscribe: async () => {
        const reconnecting = attempted;
        attempted = true;
        const stream = await rpc.spaces.subscribe({}, { signal: abort.signal });
        // The roster is replayed on reconnect. Recruiting row-change hints missed offline are not.
        if (reconnecting && !abort.signal.aborted) publishRecruitingChange({ roleId: null });
        return stream;
      },
      onFrame: (frame) => {
        if (frame.recruiting) {
          // The saved person a candidate row change belongs to, when the stream names one.
          const named = frame.recruiting as RecruitingChange;
          publishRecruitingChange({
            roleId: named.roleId,
            table: named.table ?? null,
            candidateKey: named.candidateKey ?? null,
            person: named.person ?? null,
          });
          return;
        }
        const next = applyAccountFrame(listsRef.current, frame);
        if (!next.known && frame.groupId && !frame.botId) {
          // A conversation opened elsewhere (a role Kruit just opened): read that one group, not the
          // whole roster (round AM: six new roles each re-read the roster, 99 statements each, as
          // their chats opened). The frame carries its role link and progress.
          const groupId = frame.groupId;
          // The stream sends a row only when it changes, so a frame that arrives during the read
          // is the row's latest state and is applied after it, never dropped.
          const reading = readingGroups.current.has(groupId);
          readingGroups.current.set(groupId, frame);
          if (reading) return;
          void rpc.groups
            .get({ groupId })
            .then(({ messages: _messages, ...group }) => {
              const latest = readingGroups.current.get(groupId) ?? frame;
              const lists = listsRef.current;
              if (group.archivedAt) return;
              const known = lists.groups.some((row) => row.id === groupId);
              const added = applyAccountFrame(
                known ? lists : { ...lists, groups: [group, ...lists.groups] },
                latest,
              );
              listsRef.current = { bots: added.bots, groups: added.groups };
              setGroups(added.groups);
              // A role opened under a client that is new here: read the roster so its client shows.
              if (
                group.sectionId &&
                !botSectionsRef.current.some((section) => section.id === group.sectionId)
              )
                void refreshBots().catch(() => undefined);
            })
            .catch(() => refreshBots().catch(() => undefined))
            .finally(() => readingGroups.current.delete(groupId));
          return;
        }
        if (!next.known) {
          void refreshBots().catch(() => undefined);
          return;
        }
        listsRef.current = { bots: next.bots, groups: next.groups };
        setBots(next.bots);
        setGroups(next.groups);
      },
    });
    return () => abort.abort();
  }, [userId, bootstrapMe?.spaceId, refreshBots]);
  // The open conversation's run events show at once; the account stream confirms them.
  const applyRunStatus = useCallback((event: ProductEvent) => {
    const status = botStatusFromRunEvent(event);
    if (!status) return;
    setBots((current) => applyBotStatus(current, event.botId, status));
    setGroups((current) => applyGroupRunStatus(current, event.threadId, status));
  }, []);

  useEffect(() => {
    let cancelled = false;
    const bootstrapAbort = new AbortController();
    const user = { id: userId };
    botsRefreshUser.current = user;
    const appliedAtStart = botsRefreshApplied.current;
    // A reload paints the last sidebar of this account at once; the read below replaces it.
    let answered = false;
    let releaseThread = () => {};
    bootstrapThreadSettled.current = new Promise<void>((resolve) => {
      releaseThread = resolve;
    });
    if (userId)
      // Panels restore their saved rows when the account is first known, so wait for those too.
      void Promise.all([
        savedShell.read(userId, selectedSpaceId()),
        savedRecruitingReadsLoaded,
      ]).then(([saved]) => {
        if (
          !saved ||
          answered ||
          cancelled ||
          botsRefreshUser.current !== user ||
          appliedAtStart !== botsRefreshApplied.current
        )
          return;
        setBootstrapMe(saved.me);
        setBots(saved.bots);
        setBotSections(saved.botSections);
        setGroups(saved.groups);
        setSpaces(saved.spaces);
        setInitialBotsLoaded(true);
        setRosterFromSaved(true);
        // Settle a route with no conversation now, as the server read would, so nothing the
        // user opens on the painted page is closed by a later redirect.
        const recruiting = !getToolActivityEnabled(saved.me.isDeploymentOwner === true);
        if (
          !routeGroupId.current &&
          !saved.bots.some((bot) => bot.id === routeBotId.current) &&
          !(recruiting && isAccountRoute()) &&
          (saved.bots.length > 0 || saved.groups.length > 0)
        )
          landOn(
            navigate,
            searchParamsRef.current,
            firstThreadRoute(saved.bots, saved.groups, recruiting),
          );
      });
    void takeInitialBootstrap(botId, groupId)
      .then((bootstrap) => {
        answered = true;
        if (cancelled || botsRefreshUser.current !== user) return releaseThread();
        if (bootstrap.me.userId === userId) void savedShell.save(bootstrap);
        const groupList = bootstrap.groups;
        const recruiting = !getToolActivityEnabled(bootstrap.me.isDeploymentOwner === true);
        showToolActivityRef.current = !recruiting;
        setBootstrapMe(bootstrap.me);
        // Skip list/route writes only if a later refreshBots() successfully
        // committed (failed refreshes bump epoch but not botsRefreshApplied).
        const applyBotLists = appliedAtStart === botsRefreshApplied.current;
        if (applyBotLists) {
          setBots(bootstrap.bots);
          setBotSections(bootstrap.botSections);
          setGroups(groupList);
          setSpaces(bootstrap.spaces);
          setInitialBotsLoaded(true);
          setRosterFromSaved(false);
        }
        const selectedThread =
          bootstrap.thread &&
          (groupId
            ? routeGroupId.current === groupId && bootstrap.thread.groupId === groupId
            : !routeGroupId.current &&
              routeBotId.current === botId &&
              bootstrap.thread.botId === botId);
        if (
          applyBotLists &&
          selectedThread &&
          bootstrap.thread &&
          !(groupId && searchParamsRef.current.get("m"))
        ) {
          onBootstrapThread(bootstrap);
          markOnce("rk:renderer:bots-response");
          markOnce("rk:renderer:thread-response");
        }
        releaseThread();
        if (!applyBotLists) return;
        // The shell can paint the role list before reading each role’s full sourcing progress.
        if (bootstrap.roleProgressDeferred) {
          void rpc.spaces.list(undefined, { signal: bootstrapAbort.signal }).then((navigation) => {
            if (cancelled || botsRefreshUser.current !== user || botsRefreshApplied.current !== appliedAtStart) return;
            const byId = new Map(navigation.current.groups.map((group) => [group.id, group]));
            setGroups((groups) => groups.map((group) => {
              const detail = byId.get(group.id);
              return detail ? { ...group, progress: detail.progress, searching: detail.searching } : group;
            }));
          }).catch(() => undefined);
        }
        // The archived lists were left out of the first read and fill in behind it.
        const routedArchived =
          groupId && !groupList.some((group) => group.id === groupId) ? groupId : null;
        const archived = Promise.all([
          rpc.bots.listArchived(),
          readArchivedGroups(0, routedArchived, recruiting),
        ]).then(([archivedBotList, archivedGroupRead]) => {
          if (cancelled || botsRefreshUser.current !== user) return null;
          if (
            appliedAtStart === botsRefreshApplied.current &&
            archivedGroupRead.rolesOnly === (showToolActivityRef.current === false)
          ) {
            setArchivedBots(archivedBotList);
            applyArchivedGroups(archivedGroupRead);
          }
          return archivedGroupRead.groups;
        });
        if (recruiting && isAccountRoute()) {
          void archived.catch(() => undefined);
          return;
        }
        if (
          bootstrap.bots.length === 0 &&
          groupList.length === 0 &&
          !bootstrap.spaces.some((space) => space.hasContent)
        ) {
          void archived.catch(() => undefined);
          navigate("/onboarding", { replace: true });
          return;
        }
        if (routeGroupId.current) {
          const routed = routeGroupId.current;
          if (groupList.some((group) => group.id === routed)) {
            void archived.catch(() => undefined);
            return;
          }
          // An archived role's link shows that role as archived, never a different role.
          return archived.then((archivedGroupList) => {
            if (
              archivedGroupList &&
              routeGroupId.current === routed &&
              !archivedGroupList.some((group) => group.id === routed)
            )
              landOn(
                navigate,
                searchParamsRef.current,
                firstThreadRoute(bootstrap.bots, groupList, recruiting),
              );
          });
        }
        void archived.catch(() => undefined);
        if (!bootstrap.bots.some((bot) => bot.id === routeBotId.current)) {
          landOn(
            navigate,
            searchParamsRef.current,
            firstThreadRoute(bootstrap.bots, groupList, recruiting),
          );
        }
      })
      .catch(() => {
        answered = true;
        releaseThread();
        if (cancelled || botsRefreshUser.current !== user) return;
        setBootstrapMe(null);
        showToolActivityRef.current = null;
        const spaceId = selectedSpaceId();
        // A deploy can refuse requests for about a minute; keep trying until the account answers.
        return retryTransientRead(() => rpc.me(), bootstrapAbort.signal)
          .then((me) => {
            if (
              cancelled ||
              botsRefreshUser.current !== user ||
              me.userId !== user.id ||
              spaceId !== selectedSpaceId() ||
              (spaceId !== null && me.spaceId !== spaceId)
            )
              return;
            setBootstrapMe(me);
            showToolActivityRef.current = getToolActivityEnabled(me.isDeploymentOwner === true);
            return refreshBots(true);
          })
          .catch(() => undefined);
      });
    return () => {
      cancelled = true;
      releaseThread();
      bootstrapAbort.abort();
      botsRefreshUser.current = { id: undefined };
      pendingBotsRefresh.current = null;
      botsRefreshEpoch.current++;
      archivedBotsRefreshEpoch.current++;
    };
  }, []);

  const sidebarGroups = useMemo(() => {
    const sidebarSpaces =
      spaces.length > 0
        ? spaces.map((space) =>
            space.id === bootstrapMe?.spaceId ? { ...space, bots, groups, botSections } : space,
          )
        : bootstrapMe
          ? [
              {
                id: bootstrapMe.spaceId,
                name: "Personal",
                isDefault: true,
                hasContent: true,
                canRename: false,
                canDelete: false,
                bots,
                groups,
                botSections,
              },
            ]
          : [];
    return sidebarGroupsForSpaces(sidebarSpaces, query);
  }, [bootstrapMe, botSections, bots, groups, spaces, query]);

  const openSpaceChat = useCallback(
    (spaceId: string, path: string) => {
      setMobileSidebarOpen(false);
      const previousSpaceId = selectedSpaceId();
      // Persist the active space (including primary) so voice/RPC headers match the chat.
      const selectionStored = selectSpace(spaceId);
      if (!selectionStored) return;
      const previousEffective = previousSpaceId ?? bootstrapMe?.spaceId;
      const boundaryChanged = previousEffective !== spaceId;
      // Soft-navigate within the same space; reload only when the auth boundary changes
      // so bootstrapped bots/groups match the request header.
      if (boundaryChanged) {
        window.location.assign(path);
        return;
      }
      navigate(path);
    },
    [bootstrapMe?.spaceId, navigate],
  );
  const flushBotOrder = useCallback(async () => {
    if (savingBotOrderRef.current) return;
    savingBotOrderRef.current = true;
    try {
      while (pendingBotOrderRef.current) {
        const botIds = pendingBotOrderRef.current;
        pendingBotOrderRef.current = null;
        try {
          await rpc.bots.reorder({ botIds });
        } catch {
          // Keep a newer order queued during this failed save; only roll back
          // when nothing else is pending.
          if (pendingBotOrderRef.current === null) {
            await refreshBots(false, true).catch(() => undefined);
          }
        }
      }
    } finally {
      savingBotOrderRef.current = false;
      // A reorder may have arrived while saving=true and returned early.
      if (pendingBotOrderRef.current) {
        void flushBotOrder();
      }
    }
  }, [refreshBots]);
  const reorderRosterBot = useCallback(
    (sourceId: string, targetId: string, groupBotIds: string[]) => {
      if (!groupBotIds.includes(sourceId) || !groupBotIds.includes(targetId)) return;
      const current = botsRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      const next = [...reordered];
      botOrderEpochRef.current += 1;
      botsRef.current = next;
      setBots(next);
      pendingBotOrderRef.current = next.map((bot) => bot.id);
      void flushBotOrder();
    },
    [flushBotOrder],
  );
  const toggleSidebarSection = useCallback(
    (key: string) => {
      setCollapsedSidebarSections((previous) =>
        toggleCollapsedIdSet(previous, key, collapsedSidebarSectionsStorageKey(userId)),
      );
    },
    [userId],
  );
  const toggleRosterParent = useCallback(
    (botId: string) => {
      setCollapsedRosterParents((previous) =>
        toggleCollapsedIdSet(previous, botId, collapsedRosterParentsStorageKey(userId)),
      );
    },
    [userId],
  );
  const spaceQuery = query.trim();
  const showSpaceSearch = spaceQuery.length > 0;

  useEffect(() => {
    if (!showSpaceSearch) {
      setSearchHits([]);
      setSearchLoading(false);
      return;
    }
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      setSearchLoading(true);
      void rpc.search
        .query({ q: spaceQuery })
        .then((result) => {
          if (!abort.signal.aborted) setSearchHits(result.hits);
        })
        .catch(() => {
          if (!abort.signal.aborted) setSearchHits([]);
        })
        .finally(() => {
          if (!abort.signal.aborted) setSearchLoading(false);
        });
    }, 200);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [showSpaceSearch, spaceQuery]);

  return {
    groups,
    setGroups,
    groupsRef,
    bots,
    setBots,
    botsRef,
    botSections,
    spaces,
    setSpaces,
    archivedBots,
    archivedGroups,
    archivedGroupTotal,
    archivedGroupPage,
    openArchivedGroupPage,
    collapsedSidebarSections,
    collapsedRosterParents,
    query,
    setQuery,
    searchHits,
    setSearchHits,
    searchLoading,
    botsRefreshUser,
    initialBotsLoaded,
    rosterFromSaved,
    bootstrapMe,
    setBootstrapMe,
    showToolActivity,
    refreshBots,
    applyRunStatus,
    sidebarGroups,
    openSpaceChat,
    reorderRosterBot,
    toggleSidebarSection,
    toggleRosterParent,
    showSpaceSearch,
  };
}
