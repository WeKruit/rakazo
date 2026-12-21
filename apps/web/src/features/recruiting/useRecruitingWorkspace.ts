import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { ListRecruitingCandidatesOutput, RecruitingCandidate } from "@rakazo/contracts";
import { RecruitingEmploymentRuleSchema } from "@rakazo/contracts";
import { recruitingBriefClarifications } from "@rakazo/core";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { retryTransientRead } from "../../shared/read-retry";
import {
  clearRecruitingReads,
  rememberRecruitingRead,
  savedRecruitingRead,
} from "../../shared/recruiting-read-cache";
import { readResearchViewPages } from "../../shared/recruiting-read-view";
import type { RecruitingPanelState } from "../../shared/right-panel-state";
import {
  readRecruitingPanelState,
  rightPanelStorageKey,
  writeRecruitingPanelState,
} from "../../shared/right-panel-state";
import { rpc } from "../../shared/rpc";
import type { CriteriaEdit } from "./criteria-draft";
import { criteriaDraft, rebaseCriteriaEdit, searchFilterDraft } from "./criteria-draft";
import { useArrivals, useKeyedRead } from "./shared";
import type { CandidateDiscussionContext, Props, Snapshot } from "./workspace-types";
import { noteShortlistFailure } from "./ShortlistSaveError";

/** Candidates per numbered page. */
const CANDIDATE_PAGE = 30;

/** Equal filter values, whatever their key order or an unset key written as undefined. */
function sameFilters(a: RecruitingPanelState["filters"], b: RecruitingPanelState["filters"]) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof typeof a>;
  return [...keys].every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

export function useRecruitingWorkspace({
  workspaceRead,
  shortlistWeekFilter,
  onClearShortlistWeekFilter,
  userId,
  threadId,
  botId,
  groupId,
  readCache,
  readCacheScope,
  refreshSignal,
  onClose,
  onBrowseCandidates,
  onDiscussCandidate,
  onAskChat,
  onImportFile,
  onAddCandidate,
  onCandidateFeedback,
  candidateFeedbackRecipients,
  showDiagnostics = false,
  presentation = "panel",
  summary,
  view = "results",
  tab,
  onTabChange,
}: Props & { userId?: string }) {
  const { t } = useLingui();
  const shortlistFilterId = useId();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const workspaceCacheKey = readCacheScope ? `${readCacheScope}:workspace` : undefined;
  const [workspaceSnapshot, setWorkspaceSnapshot] = useState<Pick<Snapshot, "workspace"> | null>(
    () =>
      workspaceCacheKey
        ? ((savedRecruitingRead(readCache, workspaceCacheKey) as
            | Pick<Snapshot, "workspace">
            | undefined) ?? null)
        : null,
  );
  const initialStorageKey =
    workspaceSnapshot?.workspace && userId
      ? `${rightPanelStorageKey(userId, workspaceSnapshot.workspace.role.spaceId, botId ? "bot" : "group", threadId)}:recruiting:${workspaceSnapshot.workspace.role.id}`
      : null;
  const [refresh, setRefresh] = useState(0);
  // The role read this page validated; a live refresh revalidates it without renaming it, so
  // reads that wait for a validated role do not stall while a search updates every second.
  const workspaceReadKey = JSON.stringify([threadId, refresh]);
  const [validatedWorkspaceRead, setValidatedWorkspaceRead] = useState<string>();
  const [feedbackRefresh, setFeedbackRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [candidateList, setCandidateList] = useState(() =>
    readRecruitingPanelState(initialStorageKey),
  );
  const activeTab = tab ?? (presentation === "workspace" ? "evidence" : candidateList.tab);
  const contactsView = presentation === "workspace" && view === "contacts";
  const shortlistView = presentation === "workspace" && view === "shortlist";
  const candidateWorkspace =
    presentation === "workspace" && !showDiagnostics && activeTab === "evidence" && !summary;
  const requestedTab = useRef(tab);
  requestedTab.current = tab;
  useEffect(() => {
    if (tab) setCandidateList((current) => (current.tab === tab ? current : { ...current, tab }));
  }, [tab]);
  useEffect(() => {
    if (workspaceSnapshot) onTabChange?.(activeTab);
  }, [activeTab, workspaceSnapshot, onTabChange]);
  const [candidateStorageKey, setCandidateStorageKey] = useState<string | null>(initialStorageKey);
  const tabsList = useRef<HTMLDivElement>(null);
  const {
    candidateView,
    filters: storedCandidateFilters,
    detailOpen: candidateDetailOpen,
  } = candidateList;
  const filteredShortlistWeek = Boolean(shortlistWeekFilter);
  const candidateFilters = useMemo(
    (): RecruitingPanelState["filters"] =>
      filteredShortlistWeek
        ? { shortlisted: true as const, sort: storedCandidateFilters.sort }
        : presentation === "workspace" && view === "shortlist"
          ? { ...storedCandidateFilters, search: undefined, shortlisted: true as const }
          : // A role searched more than once lists its newest search unless another is chosen.
            { search: "latest", ...storedCandidateFilters },
    [presentation, view, storedCandidateFilters, filteredShortlistWeek],
  );
  // Every returned candidate keeps the search's own result fields in the workspace table.
  const candidateTableDetails = presentation === "workspace" && !contactsView;
  const [selection, setSelection] = useState<RecruitingCandidate | null>(null);
  const candidateTrigger = useRef<HTMLButtonElement>(null);
  const candidateClose = useRef<HTMLButtonElement>(null);
  const candidateHandoff = useRef<(() => void) | null>(null);
  const [candidatePage, setCandidatePage] = useState<ListRecruitingCandidatesOutput | null>(null);
  const candidateKeys = useMemo(
    () => candidatePage?.items.map((item) => item.candidateKey),
    [candidatePage],
  );
  const arrival = useArrivals(candidateKeys);
  function setCandidateFilters(
    update: (current: RecruitingPanelState["filters"]) => RecruitingPanelState["filters"],
  ) {
    // The same filters again (the tab already open clicked once more) are the same list: nothing
    // is re-read, so nothing is cleared. The rows are swapped by the list-change effect below
    // once the list really changes (prod 12-20: clicking the open search tab cleared the rows
    // and the tabs, and no read followed, leaving "No candidates yet").
    if (sameFilters(update(candidateList.filters), candidateList.filters)) return;
    candidateGeneration.current++;
    setContactsLimit(CANDIDATE_PAGE);
    setCandidateList((current) => ({
      ...current,
      filters: update(current.filters),
      page: 1,
      contactPage: 1,
    }));
  }
  function setCandidateDetailOpen(detailOpen: boolean) {
    setCandidateList((current) => ({ ...current, detailOpen }));
  }
  const [appendLoading, setAppendLoading] = useState(false);
  const [candidateFailed, setCandidateFailed] = useState(false);
  const [shortlistPending, setShortlistPending] = useState<string | null>(null);
  const [shortlistFailed, setShortlistFailed] = useState<string | null>(null);
  const shortlistMutation = useRef<object | null>(null);
  const candidateGeneration = useRef(0);
  // A "Load more" page appended by cursor; a new list or a role change abandons it.
  const appendAbort = useRef<AbortController | null>(null);
  useEffect(() => () => appendAbort.current?.abort(), []);
  const loadingMore = useRef(false);
  // How many Contacts rows "Load more" has shown: a refresh while a search saves people re-reads
  // that many, not only the first page (round H 12-09: "Load more" fell back to the first 30).
  const [contactsLimit, setContactsLimit] = useState(CANDIDATE_PAGE);
  const readEpoch = useRef(0);
  const candidateValidation = useRef<number | undefined>(undefined);
  // Asks the shared read to revalidate the list (an action waiting for current rows).
  const [candidateRefresh, setCandidateRefresh] = useState(0);
  // State, not a ref: a landed read can repeat the rows already shown (TanStack keeps equal data),
  // and only a state change re-renders the actions it enables.
  const [candidateValidatedRead, setCandidateValidatedRead] = useState<string>();
  const displayedCandidateQuery = useRef<string | undefined>(undefined);
  const denyAccess = useCallback(
    (error: unknown) => {
      console.error(
        "Recruiting request failed",
        JSON.stringify({
          name: error instanceof Error ? error.name : undefined,
          code: error instanceof ORPCError ? error.code : undefined,
          message: error instanceof Error ? error.message : undefined,
        }),
      );
      if (
        !(error instanceof ORPCError) ||
        !["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(error.code)
      )
        return;
      readEpoch.current++;
      clearRecruitingReads(readCache, readCacheScope);
      candidateGeneration.current++;
      setSnapshot(null);
      setWorkspaceSnapshot(null);
      setCandidatePage(null);
      setSelection(null);
      setCandidateList((current) => ({
        ...current,
        selectedCandidateKey: null,
        detailOpen: false,
      }));
      candidateHandoff.current = null;
      setCriteriaEdit(null);
      shortlistMutation.current = null;
      setShortlistPending(null);
      setFailed(true);
      editScope.current.roleId = null;
      editScope.current.generation++;
    },
    [readCache, readCacheScope],
  );
  const [criteriaEdit, setCriteriaEdit] = useState<CriteriaEdit | null>(null);
  const [savingCriteria, setSavingCriteria] = useState(false);
  // "changed": the same requirement was saved elsewhere since the edit opened; the edit is kept.
  const [criteriaFailed, setCriteriaFailed] = useState<false | "failed" | "changed">(false);
  // Set once the requirements were changed or restored from this page, for its note on grades.
  const [requirementsChanged, setRequirementsChanged] = useState(false);
  const [restoringCriteria, setRestoringCriteria] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const editScope = useRef({
    active: true,
    roleId: workspaceSnapshot?.workspace?.role.id ?? (null as string | null),
    generation: 0,
  });
  useEffect(() => {
    editScope.current.active = true;
    return () => {
      editScope.current.active = false;
      editScope.current.generation++;
      candidateHandoff.current = null;
    };
  }, []);
  const sharedWorkspaceRead =
    workspaceRead?.threadId === threadId &&
    workspaceRead.refreshSignal === (refreshSignal ?? 0) &&
    refresh === 0
      ? workspaceRead
      : undefined;
  const workspaceWaiting = Boolean(
    sharedWorkspaceRead && sharedWorkspaceRead.workspace === undefined,
  );
  useEffect(() => {
    if (!workspaceWaiting) return;
    setLoading(true);
    setValidatedWorkspaceRead(undefined);
    candidateValidation.current = undefined;
    setCandidateValidatedRead(undefined);
  }, [workspaceWaiting]);
  // Each new binding the shell hands over is a refresh of the same read.
  const sharedWorkspace = sharedWorkspaceRead?.workspace;
  const sharedWorkspaceSeen = useRef<{ workspace: unknown; count: number }>({
    workspace: sharedWorkspace,
    count: 0,
  });
  if (sharedWorkspaceSeen.current.workspace !== sharedWorkspace)
    sharedWorkspaceSeen.current = {
      workspace: sharedWorkspace,
      count: sharedWorkspaceSeen.current.count + 1,
    };
  // The shared keyed read owns the workspace and research read: a live refresh revalidates it, a
  // read in flight finishes and is read once more, instead of each update abandoning the chain.
  useKeyedRead(
    workspaceWaiting
      ? null
      : JSON.stringify([
          "workspace",
          userId,
          threadId,
          botId,
          refresh,
          summary,
          candidateWorkspace,
          readCacheScope,
        ]),
    (signal?: AbortSignal) => loadWorkspace(signal ?? new AbortController().signal),
    {},
    [refreshSignal, sharedWorkspaceSeen.current.count],
  );
  async function loadWorkspace(abortSignal: AbortSignal) {
    const epoch = readEpoch.current;
    let cacheEpoch = readCache?.epoch;
    setLoading(true);
    setFailed(false);
    const updateEditScope = (workspace: Snapshot["workspace"]) => {
      const roleId = workspace?.role.id ?? null;
      if (editScope.current.roleId === roleId) return;
      const changingRole = editScope.current.roleId !== null;
      if (changingRole) {
        clearRecruitingReads(readCache, readCacheScope);
        cacheEpoch = readCache?.epoch;
      }
      editScope.current.roleId = roleId;
      editScope.current.generation++;
      candidateGeneration.current++;
      setContactsLimit(CANDIDATE_PAGE);
      setCriteriaEdit(null);
      setSavingCriteria(false);
      setCriteriaFailed(false);
      setRequirementsChanged(false);
      setRestoringCriteria(false);
      setRestoreFailed(false);
      const key =
        userId && workspace
          ? `${rightPanelStorageKey(userId, workspace.role.spaceId, botId ? "bot" : "group", threadId)}:recruiting:${roleId}`
          : null;
      setCandidateStorageKey(key);
      const saved = readRecruitingPanelState(key);
      setCandidateList((current) => ({
        ...saved,
        tab: requestedTab.current ?? (changingRole ? current.tab : saved.tab),
      }));
      setCandidatePage(null);
      setSelection(null);
      candidateHandoff.current = null;
      shortlistMutation.current = null;
      setShortlistPending(null);
      setShortlistFailed(null);
    };
    const onReadError = (error: unknown): never => {
      if (!abortSignal.aborted && epoch === readEpoch.current) denyAccess(error);
      throw error;
    };
    /** Retries a deploy's or an edge's transient failure before reporting it. */
    const read = <T>(call: () => Promise<T>) =>
      retryTransientRead(call, abortSignal).catch(onReadError);
    async function load() {
      try {
        let workspace = sharedWorkspaceRead
          ? sharedWorkspaceRead.workspace!
          : await read(() =>
              rpc.recruiting.getWorkspace({ threadId }, { context: { readPriority: "page" } }),
            );
        while (!abortSignal.aborted && epoch === readEpoch.current) {
          updateEditScope(workspace);
          setSnapshot((current) =>
            current?.workspace?.role.id !== workspace?.role.id ||
            current?.workspace?.revision.id !== workspace?.revision.id
              ? null
              : current,
          );
          setWorkspaceSnapshot((current) =>
            current && JSON.stringify(current.workspace) === JSON.stringify(workspace)
              ? current
              : { workspace },
          );
          rememberRecruitingRead(readCache, workspaceCacheKey, { workspace }, cacheEpoch);
          setValidatedWorkspaceRead(workspaceReadKey);
          if (summary) return;
          const roleId = workspace?.role.id;
          let verifiedResearch: Awaited<ReturnType<typeof rpc.recruiting.getWorkspace>> | undefined;
          const [research, documents] = await Promise.all([
            roleId
              ? candidateWorkspace
                ? read(async () => {
                    const view = await readResearchViewPages(
                      {
                        threadId,
                        roleId,
                        roleRevisionId: workspace!.revision.id,
                      },
                      rpc.recruiting.readView,
                      abortSignal,
                    );
                    if (view.kind !== "research") throw new Error("Recruiting read kind changed");
                    verifiedResearch = view.workspace;
                    if (
                      !view.data &&
                      view.workspace?.role.id === roleId &&
                      view.workspace.revision.id === workspace!.revision.id
                    ) {
                      setCandidatePage(null);
                      candidateValidation.current = undefined;
                      setCandidateValidatedRead(undefined);
                      clearRecruitingReads(readCache, readCacheScope);
                      throw new ORPCError("CONFLICT", {
                        message: "Recruiting read provenance changed",
                      });
                    }
                    return view.data ?? { observations: [] };
                  })
                : read(() => rpc.recruiting.listResearch({ roleId }))
              : Promise.resolve({ observations: [] }),
            candidateWorkspace
              ? Promise.resolve([])
              : Promise.all([
                  read(() => rpc.memory.list({ scope: "user" })),
                  ...(botId ? [read(() => rpc.memory.list({ scope: "bot", botId }))] : []),
                ]).then((lists) => lists.flat()),
          ]);
          if (abortSignal.aborted || epoch !== readEpoch.current) return;
          const verified =
            verifiedResearch !== undefined
              ? verifiedResearch
              : await read(() => rpc.recruiting.getWorkspace({ threadId }));
          if (abortSignal.aborted || epoch !== readEpoch.current) return;
          if (
            workspace?.role.id !== verified?.role.id ||
            workspace?.revision.id !== verified?.revision.id
          ) {
            setCandidatePage(null);
            candidateValidation.current = undefined;
            setCandidateValidatedRead(undefined);
            clearRecruitingReads(readCache, readCacheScope);
            workspace = verified;
            continue;
          }
          setSnapshot({
            workspace,
            research,
            documents,
          });
          return;
        }
      } catch {
        if (!abortSignal.aborted) setFailed(true);
      } finally {
        if (!abortSignal.aborted) setLoading(false);
      }
    }
    await load();
    return true;
  }
  const workspace = workspaceSnapshot?.workspace;
  // After a save refused because the same requirement changed elsewhere, the kept edit moves onto
  // the newer version as it loads, so the next Save is made against what the page now shows.
  useEffect(() => {
    if (criteriaFailed !== "changed" || !workspace) return;
    setCriteriaEdit((current) =>
      current &&
      current.roleId === workspace.role.id &&
      current.revision.revision < workspace.revision.revision
        ? rebaseCriteriaEdit(current, workspace.revision)
        : current,
    );
  }, [criteriaFailed, workspace]);
  const criteria = workspace?.revision.criteria ?? [];
  const brief = workspace?.revision.brief;
  const briefClarifications = brief ? recruitingBriefClarifications(brief) : [];
  const briefFieldLabels: Record<string, string> = {
    salary_range: t`Salary range`,
    location: t`Location`,
    company_deck: t`Company deck`,
  };
  const unphrasedBriefFields = (brief?.fields ?? []).filter(
    (field) =>
      briefClarifications.some(({ fieldKey }) => fieldKey === field.key) &&
      !Object.hasOwn(briefFieldLabels, field.key) &&
      !brief?.questions.some(
        (question) => question.fieldKey === field.key && !question.answeredBySourceRefId,
      ),
  );
  const roleQuestions = [
    ...new Set([
      ...briefClarifications.flatMap(({ fieldKey, question }) => {
        const saved = brief?.questions.find(
          (item) => item.fieldKey === fieldKey && !item.answeredBySourceRefId,
        );
        if (saved) return [saved.question];
        if (fieldKey === "salary_range") return [t`What salary range may be stated in outreach?`];
        if (fieldKey === "location") return [t`What location or remote work scope applies?`];
        if (fieldKey === "company_deck") return [t`Is a company deck available?`];
        // ponytail: arbitrary keys have no display label; only saved prose identifies the question.
        return showDiagnostics ? [question] : [];
      }),
      // A saved open question stays visible even when its detail does not change who fits.
      ...(brief?.questions ?? [])
        .filter((item) => !item.answeredBySourceRefId)
        .map((item) => item.question),
      ...(workspace?.revision.definitionQuestions ?? []),
      ...criteria.flatMap((criterion) => criterion.definitionQuestions),
    ]),
  ];
  const roleSources = [
    ...new Map(
      [
        ...(workspace?.revision.sourceRefs ?? []),
        ...criteria.flatMap((criterion) => criterion.sourceRefs),
      ].map((source) => [source.id, source]),
    ).values(),
  ];
  const roleId = workspace?.role.id;
  const roleRevisionId = workspace?.revision.id;
  // Contacts merges search results with CRM rows and still appends; the other lists are numbered.
  const candidatePageIndex = contactsView ? 0 : candidateList.page - 1;
  const candidateOffset = candidatePageIndex * CANDIDATE_PAGE;
  // The list identity; another page of it keeps the current rows on screen while it loads.
  const candidateListKey = JSON.stringify([
    userId,
    threadId,
    roleId,
    roleRevisionId,
    candidateFilters,
  ]);
  const candidateQueryKey = `${candidateListKey}:${candidateOffset}`;
  // The candidate list goes through the one shared read (useKeyedRead): live updates
  // revalidate the same list, a read in flight is kept and read once more after it lands, and
  // the rows shown stay until the next read lands (rounds J-L 12-09: four fixes to a private
  // read path that dropped or aborted reads while a search updated every second).
  const candidateLimit = contactsView ? Math.min(200, contactsLimit) : CANDIDATE_PAGE;
  // Typing in the search box waits 250 ms; a restored or first query of a role reads at once.
  const candidateReadable =
    !!roleId && !!roleRevisionId && !summary && validatedWorkspaceRead === workspaceReadKey;
  const candidateScope = JSON.stringify([userId, threadId, roleId, roleRevisionId]);
  const [readQuery, setReadQuery] = useState<{ scope: string; query?: string }>();
  const typing =
    readQuery?.scope === candidateScope && readQuery.query !== candidateFilters.query;
  useEffect(() => {
    if (!candidateReadable) return;
    const settle = () => setReadQuery({ scope: candidateScope, query: candidateFilters.query });
    if (!typing) {
      if (readQuery?.scope !== candidateScope) settle();
      return;
    }
    const timer = setTimeout(settle, 250);
    return () => clearTimeout(timer);
  }, [candidateReadable, candidateScope, candidateFilters.query, typing, readQuery?.scope]);
  const candidateReadKey =
    roleId && roleRevisionId && !summary && !typing
      ? JSON.stringify([candidateQueryKey, candidateLimit])
      : null;
  const candidateRead = useKeyedRead(
    candidateReadKey,
    async (signal) => {
      const denial = readEpoch.current;
      const epoch = readCache?.epoch;
      const result = await rpc.recruiting.readView(
        {
          kind: "candidates",
          threadId,
          roleId: roleId!,
          roleRevisionId: roleRevisionId!,
          query: {
            limit: candidateLimit,
            ...candidateFilters,
            ...(candidateOffset ? { offset: candidateOffset } : {}),
          },
        },
        { signal, context: { readPriority: "page" } },
      );
      return { key: candidateReadKey, result, epoch, denial, readAt: Date.now() };
    },
    {},
    [workspaceReadKey, refreshSignal, feedbackRefresh, candidateRefresh],
    // A refresh the shell has not answered with its binding yet waits for it.
    validatedWorkspaceRead === workspaceReadKey && !workspaceWaiting,
  );
  const candidateFetching = candidateRead.fetching;
  const candidateLoading = appendLoading || (candidateReadKey !== null && candidateFetching);
  const candidateFresh =
    !candidateLoading &&
    !candidateFailed &&
    validatedWorkspaceRead === workspaceReadKey &&
    candidateValidatedRead === `${workspaceReadKey}:${candidateQueryKey}:${readCache?.epoch}` &&
    (!readCache || candidateValidation.current === readCache.epoch);
  const latestCandidates = useRef({ fresh: candidateFresh, items: candidatePage?.items });
  latestCandidates.current = { fresh: candidateFresh, items: candidatePage?.items };
  // Actions started while the list re-reads wait for it, then save against the current rows.
  const candidateWaiters = useRef(new Set<() => void>());
  useEffect(() => {
    if (!candidateFresh) return;
    for (const wake of candidateWaiters.current) wake();
  });
  const candidatesCacheKey =
    readCacheScope && roleId && roleRevisionId
      ? `${readCacheScope}:candidates:${JSON.stringify([roleId, roleRevisionId, candidateFilters, candidateOffset])}`
      : undefined;
  useEffect(() => {
    const list = tabsList.current;
    const selectedTab = list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!list || !selectedTab) return;
    const listBounds = list.getBoundingClientRect();
    const tabBounds = selectedTab.getBoundingClientRect();
    const left =
      tabBounds.left < listBounds.left
        ? tabBounds.left - listBounds.left
        : Math.max(0, tabBounds.right - listBounds.right);
    if (left) list.scrollBy({ left });
  }, [activeTab, roleId]);
  useEffect(() => {
    if (candidateStorageKey) writeRecruitingPanelState(candidateStorageKey, candidateList);
  }, [candidateStorageKey, candidateList]);
  const showCrm = Boolean(
    candidatePage?.crmTarget || candidatePage?.items.some((item) => item.crm),
  );
  const selectedPageCandidate = candidatePage?.items.find(
    (item) => item.candidateKey === selection?.candidateKey,
  );
  const selectedCrm = selectedPageCandidate?.crm ?? null;
  const selectedCrmTarget = selectedPageCandidate
    ? (selectedCrm?.target ?? candidatePage?.crmTarget?.target)
    : undefined;
  const candidateQuery = useRef({ ...candidateList, roleRevisionId, selection });
  candidateQuery.current = {
    ...candidateList,
    filters: candidateFilters,
    roleRevisionId,
    selection,
  };
  const resetUnavailableCandidateSort = useCallback(
    (page: ListRecruitingCandidatesOutput, filters: RecruitingPanelState["filters"]) => {
      const sort = filters.sort ?? "ranking";
      if (
        (sort === "rank" || sort === "tier" || sort === "score") &&
        !page.sortAvailability[sort]
      ) {
        // Keep the provider's ordering when one exists: score, then rank, then tier, then name.
        const fallback =
          (["score", "rank", "tier"] as const).find((key) => page.sortAvailability[key]) ?? "name";
        setCandidatePage(null);
        setCandidateList((current) => ({
          ...current,
          filters: { ...current.filters, sort: fallback },
          page: 1,
          contactPage: 1,
        }));
        return true;
      }
      return false;
    },
    [],
  );
  // Another list, or another page of it: show its saved rows or none; another limit or a
  // refresh of the same list keeps the rows on screen until the new read lands.
  useEffect(() => {
    const retain = displayedCandidateQuery.current === candidateListKey;
    setCandidateFailed(false);
    setCandidatePage(
      (current) =>
        (candidatesCacheKey
          ? (savedRecruitingRead(readCache, candidatesCacheKey) as
              | ListRecruitingCandidatesOutput
              | undefined)
          : undefined) ?? (retain ? current : null),
    );
    displayedCandidateQuery.current = candidateListKey;
  }, [candidateQueryKey, candidateListKey, candidatesCacheKey, readCache]);
  const candidateError = candidateRead.failed ? candidateRead.error : undefined;
  useEffect(() => {
    if (candidateError === undefined) return;
    denyAccess(candidateError);
    setCandidateFailed(true);
  }, [candidateError, denyAccess]);
  const landed = candidateRead.data;
  useEffect(() => {
    if (!landed || landed.key !== candidateReadKey || !roleId) return;
    // Access was denied after this read started: its rows must not come back.
    if (landed.denial !== readEpoch.current) return;
    const { result, epoch: cacheEpoch } = landed;
    let cancelled = false;
    const abort = new AbortController();
    const generation = candidateGeneration.current;
    const isCurrent = () =>
      !cancelled && generation === candidateGeneration.current && landed.denial === readEpoch.current;
    void (async () => {
      if (
        result.kind !== "candidates" ||
        !result.data ||
        result.workspace?.role.id !== roleId ||
        result.workspace.revision.id !== roleRevisionId
      ) {
        setCandidatePage(null);
        candidateValidation.current = undefined;
        setCandidateValidatedRead(undefined);
        clearRecruitingReads(readCache, readCacheScope);
        setRefresh((value) => value + 1);
        return;
      }
      const page = result.data;
      if (resetUnavailableCandidateSort(page, candidateFilters)) return;
      if (candidateOffset && !page.items.length) {
        // The list shrank or the filters changed under a saved page: open its last page.
        const last = Math.max(0, Math.ceil(page.total / CANDIDATE_PAGE) - 1);
        setCandidateList((current) => ({ ...current, page: last + 1 }));
        return;
      }
      setCandidateFailed(false);
      setCandidatePage(page);
      // Rows read before a later invalidation are shown, but actions wait for a read that
      // started after it.
      if (!readCache || cacheEpoch === readCache.epoch) {
        candidateValidation.current = cacheEpoch;
        setCandidateValidatedRead(`${workspaceReadKey}:${candidateQueryKey}:${cacheEpoch}`);
        rememberRecruitingRead(
          readCache,
          candidatesCacheKey,
          { ...page, crmTarget: null, items: page.items.map((item) => ({ ...item, crm: null })) },
          cacheEpoch,
        );
      } else setCandidateRefresh((value) => value + 1);
      const selectedCandidateKey = candidateQuery.current.selectedCandidateKey;
      const { sourceEffectId, search } = candidateFilters;
      const explicitSource = sourceEffectId !== undefined;
      let restored = page.items.find((item) => item.candidateKey === selectedCandidateKey);
      if (
        !restored &&
        selectedCandidateKey &&
        (!candidateQuery.current.selection || explicitSource)
      ) {
        let cursor: string | undefined;
        do {
          const selectedPage = await rpc.recruiting.listCandidates(
            {
              roleId,
              limit: CANDIDATE_PAGE,
              query: selectedCandidateKey,
              ...(sourceEffectId !== undefined ? { sourceEffectId } : {}),
              ...(search !== undefined ? { search } : {}),
              ...(cursor ? { cursor } : {}),
            },
            { signal: abort.signal },
          );
          if (!isCurrent()) return;
          if (selectedPage.roleId !== roleId || selectedPage.roleRevisionId !== roleRevisionId) {
            setRefresh((value) => value + 1);
            return;
          }
          restored = selectedPage.items.find((item) => item.candidateKey === selectedCandidateKey);
          cursor = selectedPage.nextCursor ?? undefined;
        } while (!restored && cursor);
      }
      if (!isCurrent()) return;
      setSelection((current) =>
        current?.roleId === roleId
          ? (page.items.find((item) => item.candidateKey === current.candidateKey) ??
            (current.candidateKey === selectedCandidateKey
              ? (restored ?? (explicitSource ? null : current))
              : current))
          : (restored ?? null),
      );
    })().catch((error: unknown) => {
      if (!isCurrent()) return;
      denyAccess(error);
      setCandidateFailed(true);
    });
    return () => {
      cancelled = true;
      abort.abort();
    };
    // Each landed read is processed once; the values it compares with are read as they are now.
  }, [landed]);
  function selectCandidate(candidate: RecruitingCandidate, trigger: HTMLButtonElement) {
    candidateHandoff.current = null;
    candidateTrigger.current = trigger;
    setSelection(candidate);
    setCandidateList((current) => ({
      ...current,
      selectedCandidateKey: candidate.candidateKey,
      detailOpen: true,
    }));
  }
  function discussCandidate(
    candidate: RecruitingCandidate,
    intent: CandidateDiscussionContext["intent"],
  ) {
    if (
      !workspace ||
      !onDiscussCandidate ||
      !candidateFresh ||
      (readCache && candidateValidation.current !== readCache.epoch)
    )
      return;
    onDiscussCandidate({
      threadId,
      roleTitle: workspace.role.title,
      roleId: workspace.role.id,
      roleRevisionId: workspace.revision.id,
      roleVersion: workspace.revision.revision,
      candidateKey: candidate.candidateKey,
      name: candidate.name,
      title: candidate.title,
      company: candidate.company,
      linkedinUrl: candidate.linkedinUrl,
      resumeUrl: candidate.resumeUrl,
      intent,
    });
  }
  function goToCandidatePage(index: number) {
    setCandidateList((current) => ({ ...current, page: index + 1 }));
  }
  async function loadMoreCandidates() {
    if (!candidatePage?.nextCursor || !roleId || loadingMore.current) return;
    if (contactsView && candidatePage.items.length < 200) {
      // The contacts list is the first N rows. Live search updates re-run the main read and
      // drop a separate cursor read, so a longer first page through that read is what sticks.
      setContactsLimit(Math.min(200, candidatePage.items.length + CANDIDATE_PAGE));
      return;
    }
    const generation = candidateGeneration.current;
    const epoch = readEpoch.current;
    appendAbort.current?.abort();
    appendAbort.current = new AbortController();
    const signal = appendAbort.current.signal;
    loadingMore.current = true;
    setAppendLoading(true);
    setCandidateFailed(false);
    try {
      const page = await rpc.recruiting.listCandidates(
        {
          roleId,
          limit: CANDIDATE_PAGE,
          ...candidateFilters,
          // The next page continues the search this page listed, even if a newer one started.
          ...(candidatePage.searches ? { search: candidatePage.search ?? "all" } : {}),
          cursor: candidatePage.nextCursor,
        },
        { signal },
      );
      if (
        signal?.aborted ||
        generation !== candidateGeneration.current ||
        epoch !== readEpoch.current
      )
        return;
      if (
        page.roleId !== roleId ||
        page.roleRevisionId !== roleRevisionId ||
        page.crmTarget?.bindingEffectId !== candidatePage.crmTarget?.bindingEffectId
      ) {
        setCandidatePage(null);
        setRefresh((value) => value + 1);
        return;
      }
      if (resetUnavailableCandidateSort(page, candidateFilters)) return;
      setCandidatePage((current) => {
        const next = current ? { ...page, items: current.items.concat(page.items) } : page;
        return next;
      });
    } catch (error) {
      if (
        !signal?.aborted &&
        generation === candidateGeneration.current &&
        epoch === readEpoch.current
      ) {
        denyAccess(error);
        setCandidateFailed(true);
      }
    } finally {
      // A refresh that replaced this read must not leave "Load more" disabled for good.
      loadingMore.current = false;
      if (
        !signal?.aborted &&
        generation === candidateGeneration.current &&
        epoch === readEpoch.current
      )
        setAppendLoading(false);
    }
  }
  const candidatesCurrent = () =>
    latestCandidates.current.fresh &&
    (!readCache || candidateValidation.current === readCache.epoch);
  async function waitForCurrentCandidates() {
    if (candidatesCurrent()) return true;
    // Another panel's change can leave the list unverified with no read running; start one.
    setCandidateRefresh((value) => value + 1);
    const deadline = Date.now() + 15_000;
    while (!candidatesCurrent()) {
      if (!editScope.current.active || Date.now() > deadline) return false;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          candidateWaiters.current.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, 1_000);
        candidateWaiters.current.add(wake);
      });
    }
    return true;
  }
  async function setShortlist(target: RecruitingCandidate, shortlisted: boolean) {
    // An open profile can hold this action from an earlier render; check the list as it is now.
    if (shortlistMutation.current || !(await waitForCurrentCandidates())) return false;
    if (shortlistMutation.current) return false;
    const candidate =
      latestCandidates.current.items?.find(
        (item) => item.roleId === target.roleId && item.candidateKey === target.candidateKey,
      ) ?? target;
    const mutation = {};
    shortlistMutation.current = mutation;
    const roleGeneration = editScope.current.generation;
    const epoch = readEpoch.current;
    const isCurrent = () =>
      shortlistMutation.current === mutation &&
      editScope.current.active &&
      editScope.current.generation === roleGeneration &&
      editScope.current.roleId === candidate.roleId &&
      epoch === readEpoch.current;
    setShortlistPending(candidate.candidateKey);
    setShortlistFailed(null);
    try {
      const saved = await rpc.recruiting.setCandidateShortlist({
        threadId,
        roleId: candidate.roleId,
        candidateKey: candidate.candidateKey,
        expectedRevision: candidate.revision,
        shortlisted,
      });
      if (!isCurrent()) return false;
      if (
        saved.roleId !== candidate.roleId ||
        saved.candidateKey !== candidate.candidateKey ||
        saved.shortlisted !== shortlisted
      )
        throw new Error("Shortlist receipt does not match the submitted candidate");
      clearRecruitingReads(readCache, readCacheScope);
      setCandidatePage((current) =>
        current
          ? {
              ...current,
              items: current.items.map((item) =>
                item.candidateKey === saved.candidateKey ? { ...item, ...saved } : item,
              ),
            }
          : current,
      );
      setSelection((current) =>
        current?.candidateKey === saved.candidateKey ? { ...current, ...saved } : current,
      );
      // Reuse the role-verified loader for authoritative counts after this saved change.
      setRefresh((value) => value + 1);
      return true;
    } catch (error) {
      if (isCurrent()) {
        denyAccess(error);
        noteShortlistFailure(error);
        setShortlistFailed(candidate.candidateKey);
        if (error instanceof ORPCError && error.code === "CONFLICT") setRefresh((value) => value + 1);
      }
      return false;
    } finally {
      if (isCurrent()) {
        shortlistMutation.current = null;
        setShortlistPending(null);
      }
    }
  }
  const normalizedCriteria =
    criteriaEdit?.criteria.map((criterion) => ({
      ...criterion,
      atoms: criterion.atoms.map((atom) =>
        "employmentRule" in atom
          ? {
              ...atom,
              employmentRule: {
                ...atom.employmentRule,
                qualificationDefinition: atom.employmentRule.qualificationDefinition.trim(),
              },
            }
          : { ...atom, statement: atom.statement.trim() },
      ),
    })) ?? [];
  const originalCriteria = criteriaEdit ? criteriaDraft(criteriaEdit.revision) : [];
  const criteriaChanges = normalizedCriteria.filter(
    (criterion, index) =>
      JSON.stringify(criteriaEdit?.criteria[index]) !== JSON.stringify(originalCriteria[index]) &&
      JSON.stringify(criterion) !== JSON.stringify(originalCriteria[index]),
  );
  const searchFiltersChanged = Boolean(
    criteriaEdit &&
      JSON.stringify(criteriaEdit.searchFilters) !==
        JSON.stringify(searchFilterDraft(criteriaEdit.revision)),
  );
  const invalidSearchFilters =
    criteriaEdit?.searchFilters.some((filter) => !filter.statement.trim()) ?? false;
  const invalidCriteria = normalizedCriteria.some((criterion) =>
    criterion.atoms.some((atom) =>
      "employmentRule" in atom
        ? !RecruitingEmploymentRuleSchema.safeParse(atom.employmentRule).success
        : !atom.statement,
    ),
  );
  async function saveCriteria() {
    if (
      loading ||
      failed ||
      !criteriaEdit ||
      savingCriteria ||
      invalidCriteria ||
      invalidSearchFilters ||
      (!criteriaChanges.length && !searchFiltersChanged)
    )
      return;
    const submitted = criteriaEdit;
    const generation = editScope.current.generation;
    const isCurrent = () =>
      editScope.current.active &&
      editScope.current.generation === generation &&
      editScope.current.roleId === submitted.roleId;
    setSavingCriteria(true);
    setCriteriaFailed(false);
    try {
      const saved = await rpc.recruiting.editCriteria({
        threadId,
        roleId: submitted.roleId,
        expectedRevision: submitted.revision.revision,
        criteria: criteriaChanges.length ? criteriaChanges : originalCriteria,
        ...(searchFiltersChanged ? { searchFilters: submitted.searchFilters } : {}),
      });
      if (!isCurrent()) return;
      setCriteriaEdit((current) =>
        current === submitted ? null : current ? { ...current, revision: saved.revision } : null,
      );
      setRequirementsChanged(true);
      setRefresh((value) => value + 1);
    } catch (error) {
      if (!isCurrent()) return;
      const changedMeanwhile = error instanceof ORPCError && error.code === "CONFLICT";
      setCriteriaFailed(changedMeanwhile ? "changed" : "failed");
      if (changedMeanwhile) setRefresh((value) => value + 1);
    } finally {
      if (isCurrent()) setSavingCriteria(false);
    }
  }
  /** Back to the previous requirements version, saved as a new version by the server. */
  async function restorePreviousCriteria() {
    if (loading || failed || !workspace || criteriaEdit || restoringCriteria) return;
    if (workspace.revision.revision < 2) return;
    const roleId = workspace.role.id;
    const generation = editScope.current.generation;
    const isCurrent = () =>
      editScope.current.active &&
      editScope.current.generation === generation &&
      editScope.current.roleId === roleId;
    setRestoringCriteria(true);
    setRestoreFailed(false);
    try {
      await rpc.recruiting.restorePreviousCriteria({
        threadId,
        roleId,
        expectedRevision: workspace.revision.revision,
      });
      if (!isCurrent()) return;
      setRequirementsChanged(true);
      setRefresh((value) => value + 1);
    } catch (error) {
      if (!isCurrent()) return;
      setRestoreFailed(true);
      if (error instanceof ORPCError && error.code === "CONFLICT") setRefresh((value) => value + 1);
    } finally {
      if (isCurrent()) setRestoringCriteria(false);
    }
  }
  return {
    shortlistWeekFilter,
    onClearShortlistWeekFilter,
    threadId,
    botId,
    groupId,
    readCache,
    readCacheScope,
    refreshSignal,
    onClose,
    onBrowseCandidates,
    onDiscussCandidate,
    onAskChat,
    onImportFile,
    onAddCandidate,
    onCandidateFeedback,
    candidateFeedbackRecipients,
    showDiagnostics,
    presentation,
    summary,
    view,
    tab,
    onTabChange,
    t,
    shortlistFilterId,
    snapshot,
    workspaceSnapshot,
    refresh,
    setRefresh,
    feedbackRefresh,
    setFeedbackRefresh,
    loading,
    failed,
    setCandidateList,
    activeTab,
    contactsView,
    shortlistView,
    tabsList,
    candidateDetailOpen,
    candidateView,
    filteredShortlistWeek,
    candidateFilters,
    candidateTableDetails,
    selection,
    candidateTrigger,
    candidateClose,
    candidateHandoff,
    candidatePage: displayedCandidateQuery.current === candidateListKey ? candidatePage : null,
    arrival,
    setCandidateFilters,
    setCandidateDetailOpen,
    candidateLoading,
    candidateFailed,
    shortlistPending,
    shortlistFailed,
    candidateValidation,
    denyAccess,
    criteriaEdit,
    setCriteriaEdit,
    savingCriteria,
    criteriaFailed,
    setCriteriaFailed,
    workspace,
    criteria,
    brief,
    briefFieldLabels,
    unphrasedBriefFields,
    roleQuestions,
    roleSources,
    roleId,
    roleRevisionId,
    candidateFresh,
    showCrm,
    selectedCrm,
    selectedCrmTarget,
    selectCandidate,
    discussCandidate,
    loadMoreCandidates,
    // Round L: "Load more" showed no change while the longer page was still being read.
    candidateMoreLoading: Boolean(
      contactsView &&
        candidatePage?.nextCursor &&
        contactsLimit > candidatePage.items.length,
    ),
    contactPageIndex: (candidateList.contactPage ?? 1) - 1,
    goToCandidatePage,
    candidatePageIndex,
    setShortlist,
    criteriaChanges,
    searchFiltersChanged,
    invalidSearchFilters,
    invalidCriteria,
    saveCriteria,
    requirementsChanged,
    restoringCriteria,
    restoreFailed,
    restorePreviousCriteria,
  };
}
