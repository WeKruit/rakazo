import { Trans, useLingui } from "@lingui/react/macro";
import { type ListRecruitingCandidatesInput, recruitingGradeFilters } from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Input,
  NativeSelect,
  NativeSelectOption,
  TabsContent,
} from "@rakazo/ui-web";
import type { VirtualItem } from "@tanstack/react-virtual";
import { ListFilter, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { lazyPanel } from "../../shared/components/ErrorBoundary";
import { withFeatureMessages } from "../../shared/i18n";
import { ContactsTab } from "./ContactsTab";
import { RetryNotice } from "./RetryNotice";
import { ShortlistDirectory } from "./ShortlistDirectory";
import { TalentInsights } from "./TalentInsights";

const RecruitingLegacyResults = lazyPanel(() =>
  withFeatureMessages(() => import("./RecruitingLegacyResults")).then(
    (m) => m.RecruitingLegacyResults,
  ),
);

import { TabLoading } from "./shared";
import type { useRecruitingWorkspace } from "./useRecruitingWorkspace";
export function RecruitingEvidenceTab({
  model,
}: {
  model: ReturnType<typeof useRecruitingWorkspace>;
}) {
  const { t } = useLingui();
  const [insights, setInsights] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => setInsights(false), [model.workspace?.role.id]);
  const {
    shortlistWeekFilter,
    onClearShortlistWeekFilter,
    botId,
    groupId,
    readCache,
    readCacheScope,
    refreshSignal,
    onDiscussCandidate,
    onImportFile,
    onAddCandidate,
    view,
    shortlistFilterId,
    snapshot,
    refresh,
    setFeedbackRefresh,
    setCandidateList,
    contactsView,
    shortlistView,
    candidateView,
    filteredShortlistWeek,
    candidateFilters,
    selection,
    candidatePage,
    setCandidateFilters,
    candidateLoading,
    candidateFailed,
    shortlistPending,
    shortlistFailed,
    workspace,
    candidateFresh,
    selectCandidate,
    discussCandidate,
    loadMoreCandidates,
    candidateMoreLoading,
    setShortlist,
  } = model;
  const activeFilters = [
    candidateFilters.rankingGroup,
    candidateFilters.state,
    candidateFilters.sourceEffectId,
    !shortlistView && candidateFilters.shortlisted,
    candidateFilters.starred,
  ].filter(Boolean).length;
  const listedSearch = candidatePage?.searches?.find(
    (search) => search.id === candidatePage.search,
  );
  const candidateKeys = useMemo(
    () => candidatePage?.items.map((item) => item.candidateKey),
    [candidatePage],
  );
  const candidateOffsets = useRef({
    table: { offset: 0, measurements: [] as VirtualItem[] },
    cards: { offset: 0, measurements: [] as VirtualItem[] },
  });
  if (insights && workspace && view === "shortlist")
    return (
      <TabsContent value="evidence">
        <TalentInsights
          roleId={workspace.role.id}
          roleTitle={workspace.role.title}
          filters={candidateFilters}
          onBack={() => setInsights(false)}
        />
      </TabsContent>
    );
  return (
    <TabsContent value="evidence" className="@container/results min-w-0 space-y-2">
      {workspace ? (
        <>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div className={filteredShortlistWeek ? "hidden" : "contents"}>
              <div className="relative min-w-0 basis-full @xl/results:min-w-44 @xl/results:flex-1">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  className="pl-9"
                  aria-label={t`Search candidates`}
                  placeholder={t`Search candidates`}
                  value={candidateFilters.query ?? ""}
                  onChange={(event) =>
                    setCandidateFilters((current) => ({
                      ...current,
                      query: event.target.value || undefined,
                    }))
                  }
                />
              </div>
              <Button
                variant="outline"
                aria-expanded={filtersOpen}
                aria-controls={`${shortlistFilterId}-filters`}
                onClick={() => setFiltersOpen((open) => !open)}
              >
                <ListFilter aria-hidden />
                <Trans>Filter</Trans>
                {activeFilters > 0 ? (
                  <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">
                    {activeFilters}
                  </span>
                ) : null}
              </Button>
              {activeFilters > 0 ? (
                <Button
                  size="icon"
                  variant="ghost"
                  title={t`Clear filters`}
                  aria-label={t`Clear filters`}
                  onClick={() =>
                    setCandidateFilters((current) => ({
                      ...current,
                      rankingGroup: undefined,
                      state: undefined,
                      sourceEffectId: undefined,
                      shortlisted: shortlistView ? current.shortlisted : undefined,
                      starred: undefined,
                    }))
                  }
                >
                  <X aria-hidden />
                </Button>
              ) : null}
              {candidatePage ? (
                <NativeSelect
                  className="min-w-0 max-w-full flex-auto @lg/results:flex-none"
                  aria-label={t`Candidate sort`}
                  value={candidateFilters.sort ?? "ranking"}
                  onChange={(event) => {
                    setCandidateFilters((current) => ({
                      ...current,
                      sort: event.target.value as ListRecruitingCandidatesInput["sort"],
                    }));
                    setCandidateList((current) => ({ ...current, userSort: true }));
                  }}
                >
                  <NativeSelectOption value="ranking">
                    <Trans>Best match</Trans>
                  </NativeSelectOption>
                  {candidatePage.sortAvailability.rank ? (
                    <NativeSelectOption value="rank">
                      <Trans>Rank</Trans>
                    </NativeSelectOption>
                  ) : null}
                  {candidatePage.sortAvailability.tier ? (
                    <NativeSelectOption value="tier">
                      <Trans>Match tier</Trans>
                    </NativeSelectOption>
                  ) : null}
                  {candidatePage.sortAvailability.score ? (
                    <NativeSelectOption value="score">
                      <Trans>Match score</Trans>
                    </NativeSelectOption>
                  ) : null}
                  <NativeSelectOption value="name">
                    <Trans>Name</Trans>
                  </NativeSelectOption>
                  <NativeSelectOption value="recent">
                    <Trans>Recently discovered</Trans>
                  </NativeSelectOption>
                </NativeSelect>
              ) : null}
            </div>
            {view === "shortlist" ? (
              <Button variant="outline" onClick={() => setInsights(true)}>
                <Trans>View insights</Trans>
              </Button>
            ) : null}
          </div>
          <fieldset
            id={`${shortlistFilterId}-filters`}
            aria-label={t`Filter`}
            className={
              filtersOpen && !filteredShortlistWeek
                ? "flex min-w-0 flex-wrap items-center gap-3 rounded-lg border p-3"
                : "hidden"
            }
          >
            <NativeSelect
              className="min-w-0 max-w-full flex-auto"
              aria-label={t`Role match grade`}
              value={candidateFilters.rankingGroup ?? "all"}
              onChange={(event) =>
                setCandidateFilters((current) => ({
                  ...current,
                  rankingGroup:
                    event.target.value === "all"
                      ? undefined
                      : (event.target.value as ListRecruitingCandidatesInput["rankingGroup"]),
                }))
              }
            >
              <NativeSelectOption value="all">
                <Trans>All role match grades</Trans>
              </NativeSelectOption>
              {recruitingGradeFilters.map(({ grade, group }) => (
                <NativeSelectOption key={group} value={group}>
                  {grade}
                </NativeSelectOption>
              ))}
              <NativeSelectOption value="unscored">
                <Trans>No search grade recorded</Trans>
              </NativeSelectOption>
            </NativeSelect>
            <NativeSelect
              className="min-w-0 max-w-full flex-auto"
              aria-label={t`Current hard requirements`}
              value={candidateFilters.state ?? "all"}
              onChange={(event) =>
                setCandidateFilters((current) => ({
                  ...current,
                  state:
                    event.target.value === "all"
                      ? undefined
                      : (event.target.value as ListRecruitingCandidatesInput["state"]),
                }))
              }
            >
              <NativeSelectOption value="all">
                <Trans>All requirement states</Trans>
              </NativeSelectOption>
              <NativeSelectOption value="verified">
                <Trans>Meets requirements</Trans>
              </NativeSelectOption>
              <NativeSelectOption value="pending">
                <Trans>More evidence needed</Trans>
              </NativeSelectOption>
              <NativeSelectOption value="ineligible">
                <Trans>Ineligible</Trans>
              </NativeSelectOption>
            </NativeSelect>
            <NativeSelect
              className="min-w-0 max-w-full flex-auto"
              aria-label={t`Research round`}
              disabled={!snapshot}
              value={
                candidateFilters.sourceEffectId
                  ? `source:${candidateFilters.sourceEffectId}`
                  : "all"
              }
              onChange={(event) => {
                const value = event.target.value;
                setCandidateFilters((current) => ({
                  ...current,
                  sourceEffectId: value.startsWith("source:") ? value.slice(7) : undefined,
                }));
              }}
            >
              <NativeSelectOption value="all">
                <Trans>All rounds</Trans>
              </NativeSelectOption>
              {snapshot?.research.observations.map((observation) => (
                <NativeSelectOption
                  key={`source:${observation.effectId}`}
                  value={`source:${observation.effectId}`}
                >
                  <Trans>Saved results</Trans>
                  {" · "}
                  {new Date(observation.observedAt).toLocaleString(undefined, {
                    timeZone: "America/Los_Angeles",
                    timeZoneName: "short",
                  })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {!shortlistView ? (
              <label htmlFor={shortlistFilterId} className="flex items-center gap-2">
                <Checkbox
                  id={shortlistFilterId}
                  checked={candidateFilters.shortlisted === true}
                  onCheckedChange={(checked) =>
                    setCandidateFilters((current) => ({
                      ...current,
                      shortlisted: checked ? true : undefined,
                    }))
                  }
                />
                <Trans>Shortlisted only</Trans>
              </label>
            ) : null}
            <label htmlFor={`${shortlistFilterId}-starred`} className="flex items-center gap-2">
              <Checkbox
                id={`${shortlistFilterId}-starred`}
                checked={candidateFilters.starred !== undefined}
                onCheckedChange={(checked) =>
                  setCandidateFilters((current) => ({
                    ...current,
                    starred: checked ? "any" : undefined,
                  }))
                }
              />
              <Trans>Starred</Trans>
            </label>
            {candidateFilters.starred ? (
              <label
                htmlFor={`${shortlistFilterId}-no-next-step`}
                className="flex items-center gap-2"
              >
                <Checkbox
                  id={`${shortlistFilterId}-no-next-step`}
                  checked={candidateFilters.starred === "no_next_step"}
                  onCheckedChange={(checked) =>
                    setCandidateFilters((current) => ({
                      ...current,
                      starred: checked ? "no_next_step" : "any",
                    }))
                  }
                />
                <Trans>No next step</Trans>
              </label>
            ) : null}
          </fieldset>
          {candidatePage?.searches && !filteredShortlistWeek ? (
            <fieldset className="flex flex-wrap gap-1" aria-label={t`Searches`}>
              {candidatePage.searches.map((search, index) => (
                <Button
                  key={search.id}
                  size="sm"
                  variant={candidatePage.search === search.id ? "secondary" : "ghost"}
                  aria-pressed={candidatePage.search === search.id}
                  title={new Date(search.startedAt).toLocaleString()}
                  onClick={() =>
                    setCandidateFilters((current) => ({ ...current, search: search.id }))
                  }
                >
                  <Trans>Search {index + 1}</Trans>
                </Button>
              ))}
              <Button
                size="sm"
                variant={candidatePage.search ? "ghost" : "secondary"}
                aria-pressed={!candidatePage.search}
                onClick={() => setCandidateFilters((current) => ({ ...current, search: "all" }))}
              >
                <Trans>All searches</Trans>
              </Button>
            </fieldset>
          ) : null}
          {!contactsView && !shortlistView ? (
            <fieldset className="flex gap-1" aria-label={t`Saved candidates`}>
              <Button
                size="sm"
                variant={candidateView === "cards" ? "secondary" : "ghost"}
                aria-pressed={candidateView === "cards"}
                onClick={() =>
                  setCandidateList((current) => ({ ...current, candidateView: "cards" }))
                }
              >
                <Trans>Cards</Trans>
              </Button>
              <Button
                size="sm"
                variant={candidateView === "table" ? "secondary" : "ghost"}
                aria-pressed={candidateView === "table"}
                onClick={() =>
                  setCandidateList((current) => ({ ...current, candidateView: "table" }))
                }
              >
                <Trans>Table</Trans>
              </Button>
            </fieldset>
          ) : null}
          {contactsView ? (
            <ContactsTab
              onClearFilters={
                candidateFilters.query?.trim() || activeFilters || candidatePage?.search
                  ? () => setCandidateFilters(({ sort }) => ({ sort, search: "all" }))
                  : undefined
              }
              directory={{
                page: model.contactPageIndex,
                onPage: (page) =>
                  setCandidateList((current) => ({ ...current, contactPage: page + 1 })),
                layout: {
                  view: candidateView,
                  change: (next) =>
                    setCandidateList((current) => ({ ...current, candidateView: next })),
                },
              }}
              selectionActions={{ roleTitle: workspace.role.title, onAskChat: model.onAskChat }}
              onImport={onImportFile}
              onAddCandidate={onAddCandidate}
              shortlistWeekFilter={shortlistWeekFilter}
              onClearShortlistWeekFilter={onClearShortlistWeekFilter}
              roleId={workspace.role.id}
              spaceId={workspace.role.spaceId}
              criterionRevision={workspace.revision}
              conversation={groupId ? { groupId } : botId ? { botId } : undefined}
              crmTarget={workspace.crmTarget?.target ?? null}
              refreshSignal={(refreshSignal ?? 0) + refresh}
              readCache={readCache}
              readCacheScope={readCacheScope}
              sourced={{
                items: candidatePage?.items ?? [],
                loading: candidateLoading && !candidatePage,
                failed: candidateFailed,
                retry: () => setFeedbackRefresh((value) => value + 1),
                total: candidatePage?.total ?? null,
                hasMore: Boolean(candidatePage?.nextCursor),
                loadMore: () => void loadMoreCandidates(),
                loadingMore: candidateMoreLoading,
                unscoredThreadId:
                  candidateFilters.rankingGroup === "unscored" ? model.threadId : undefined,
                includeCrm:
                  (!candidateFilters.rankingGroup ||
                    candidateFilters.rankingGroup === "unscored") &&
                  !candidateFilters.shortlisted &&
                  !candidateFilters.starred &&
                  !candidateFilters.state &&
                  !candidateFilters.sourceEffectId &&
                  !candidatePage?.search,
                query: candidateFilters.query,
                ...(listedSearch?.counted !== undefined &&
                candidatePage?.total === listedSearch.people
                  ? { counted: listedSearch.counted }
                  : {}),
                selectedKey: selection?.candidateKey,
                ready: candidateFresh && shortlistPending === null,
                shortlistFailedKey: shortlistFailed,
                setShortlist: (candidate, shortlisted) => setShortlist(candidate, shortlisted),
                sendEmail: onDiscussCandidate
                  ? (candidate) => discussCandidate(candidate, "email_draft")
                  : undefined,
                openEvidence: (candidate, trigger) =>
                  selectCandidate(candidate, trigger as HTMLButtonElement),
              }}
            />
          ) : candidateFailed ? (
            <RetryNotice onRetry={() => setFeedbackRefresh((value) => value + 1)}>
              <Trans>Could not load candidates</Trans>
            </RetryNotice>
          ) : candidateLoading && !candidatePage ? (
            <TabLoading />
          ) : null}
          {!contactsView && candidatePage ? (
            shortlistView ? (
              <ShortlistDirectory model={model} />
            ) : (
              <RecruitingLegacyResults
                model={model}
                candidateKeys={candidateKeys}
                candidateOffsets={candidateOffsets}
              />
            )
          ) : null}
        </>
      ) : (
        <p className="text-muted-foreground">
          <Trans>No role linked</Trans>
        </p>
      )}
    </TabsContent>
  );
}
