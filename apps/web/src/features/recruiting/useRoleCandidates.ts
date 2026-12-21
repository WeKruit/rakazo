import type {
  RecruitingCandidate,
  RecruitingCrmDataOutput,
  RecruitingRoleCandidate,
} from "@rakazo/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { rpc } from "../../shared/rpc";
import type { RoleCandidateRow } from "./roleCandidates";
import { isRecordId, mergeRoleCandidates } from "./roleCandidates";
import type { RecruitingTabProps } from "./shared";
import { useCrmPages, useRecruitingQueryCache, useRefreshRevalidation, useRoleCrm } from "./shared";

export type CrmCandidate = Extract<
  RecruitingCrmDataOutput,
  { operation: "candidates" }
>["items"][number];

/** The role's search results as the workbench already reads and validates them. */
export type SourcedCandidatesRead = {
  items: readonly RecruitingCandidate[];
  loading: boolean;
  failed: boolean;
  retry: () => void;
  total: number | null;
  hasMore: boolean;
  loadMore: () => void;
  /** A longer page was asked for and has not landed yet. */
  loadingMore?: boolean;
  /** Saved contact lookup email for a result, used to recognise the same CRM contact. */
  email?: (candidate: RecruitingCandidate) => string | null;
  /** False while a search-only filter (shortlist, round, verdict) is active. */
  includeCrm: boolean;
  /** Request the server-joined membership when a missing-grade filter includes CRM contacts. */
  unscoredThreadId?: string;
  query?: string;
  /** The listed search's people the find-N request counts, when the list is that whole search. */
  counted?: number;
};

type DirectoryContact = Pick<
  NonNullable<RecruitingRoleCandidate["crm"]>,
  "candidateId" | "phone" | "company" | "profile" | "stage" | "contactStatus" | "outreachStatus"
>;
export type RoleCandidate = RoleCandidateRow<RecruitingCandidate, DirectoryContact> & {
  /** A joined role read can establish the grade even when only the CRM profile is loaded. */
  roleRanking?: RecruitingCandidate["ranking"] | null;
};

/**
 * The role's one candidate list. Each source renders as soon as it loads, fails and retries on
 * its own, and the merged rows are what the table shows. This hook is the single place that
 * knows where the rows come from, so a merged server read can replace both reads here.
 */
export function useRoleCandidates(props: RecruitingTabProps & { sourced?: SourcedCandidatesRead }) {
  const { sourced } = props;
  const [reload, setReload] = useState(0);
  const [bindingReload, setBindingReload] = useState(0);
  const crm = useRoleCrm(
    sourced?.includeCrm === false ? { ...props, crmTarget: null } : props,
    bindingReload,
  );
  const query = sourced?.query?.trim();
  const unscoredThread =
    sourced?.includeCrm && crm.status === "ready" ? sourced.unscoredThreadId : undefined;
  const cache = useRecruitingQueryCache(props.readCache);
  const unscoredKey = [
    "recruiting",
    `${props.readCacheScope ?? ""}:unscored-contacts`,
    props.spaceId,
    props.roleId,
    unscoredThread,
    props.crmTarget,
    query,
    reload,
  ];
  const unscored = useInfiniteQuery(
    {
      queryKey: unscoredKey,
      enabled: !!unscoredThread && !!props.conversation,
      initialPageParam: undefined as string | undefined,
      queryFn: ({ pageParam, signal }) =>
        rpc.recruiting.roleCandidates(
          {
            ...props.conversation!,
            threadId: unscoredThread!,
            rankingGroup: "unscored",
            limit: 100,
            query,
            cursor: pageParam,
          },
          { signal },
        ),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    },
    cache.client,
  );
  // A live update revalidates the loaded pages in place instead of starting a new list.
  useRefreshRevalidation(
    cache,
    unscoredKey,
    unscoredThread ? JSON.stringify(unscoredKey) : null,
    props.refreshSignal,
    unscored.refetch,
    !!unscoredThread,
  );
  const crmPages = useCrmPages(
    crm,
    "candidates",
    crm.status === "ready" && !unscoredThread && (sourced?.includeCrm ?? true)
      ? { crmRoleId: crm.target.crmRoleId, ...(query ? { query } : {}) }
      : null,
    { ...props, reload },
  );
  const crmData = unscoredThread ? undefined : crmPages.data;
  const sourcedItems = sourced?.items;
  const binding = crm.status === "ready" ? crm.target : null;
  const identitiesComplete =
    !!sourced &&
    !sourced.loading &&
    !sourced.failed &&
    !sourced.hasMore &&
    sourced.total === sourced.items.length &&
    !!crmData &&
    !crmPages.loading &&
    !crmPages.failed &&
    !crmPages.hasMore &&
    crmData.total === crmData.items.length;
  // The email lookup is a new function on every parent render; its answers are what matter.
  const emails = (sourcedItems ?? []).map(
    (candidate) => candidate.email ?? sourced?.email?.(candidate) ?? null,
  );
  const emailKey = emails.join("\n");
  // Merged rows keep their identity across renders, so the table and its per-row profile
  // parsing do not redo work when only the open person or a tab changes.
  const localRows = useMemo(
    () =>
      mergeRoleCandidates({
        sourced: (sourcedItems ?? []).map((candidate, index) => {
          const target = candidate.crm?.target;
          const sameBinding =
            !!target &&
            !!binding &&
            target.mcpServerId === binding.mcpServerId &&
            target.serverRevision === binding.serverRevision &&
            target.organizationId === binding.organizationId &&
            target.crmRoleId === binding.crmRoleId;
          return {
            key: `sourced:${candidate.candidateKey}`,
            crmCandidateId: sameBinding ? candidate.crm?.receipt?.candidate_id : undefined,
            crmCandidateIds: sameBinding ? candidate.crmCandidateIds : undefined,
            name: candidate.name,
            title: candidate.title,
            location: candidate.location,
            email: emails[index] ?? null,
            linkedinUrl: candidate.linkedinUrl,
            value: candidate,
          };
        }),
        crm: (crmData?.items ?? []).map((person) => ({
          key: `crm:${person.candidateId}`,
          crmCandidateId: person.candidateId,
          name: person.name,
          title: person.title,
          location: person.location,
          email: person.email,
          linkedinUrl: person.linkedinUrl,
          // Some imported records hold an internal company id where the name belongs.
          value: isRecordId(person.company) ? { ...person, company: null } : person,
        })),
        complete: identitiesComplete,
      }),
    [sourcedItems, crmData, binding, identitiesComplete, emailKey],
  );
  // The missing-grade filter still includes CRM-only people. Its server pages resolve CRM
  // identities against the whole role, including graded people outside the filtered search page.
  const rows = useMemo((): RoleCandidate[] => {
    if (!unscoredThread) return localRows;
    const joined = new Map(
      unscored.data?.pages.flatMap((page) =>
        page.items.map((person) => [person.key, person] as const),
      ),
    );
    const rows: RoleCandidate[] = localRows.map((row) => {
      const person = joined.get(row.key);
      joined.delete(row.key);
      return person
        ? {
            ...row,
            name: person.name,
            title: person.title,
            location: person.location,
            linkedinUrl: person.linkedinUrl,
            email: person.email ?? row.email,
            crm: person.crm,
          }
        : row;
    });
    for (const person of joined.values()) {
      // Once the saved search is exhausted a CRM alias may be the only text match.
      if (!person.crm || (person.sourced && sourced?.hasMore)) continue;
      rows.push({
        ...person,
        sourced: null,
        ...(person.sourced?.origin !== "recruiter_outreach" && {
          roleRanking: person.sourced?.ranking ?? null,
        }),
      });
    }
    return rows;
  }, [localRows, unscoredThread, unscored.data, sourced?.hasMore]);
  const crmTotal = crmData?.total ?? null;
  const contactsRead = unscoredThread
    ? {
        loading: unscored.isPending,
        failed:
          unscored.isError ||
          Boolean(unscored.data?.pages.some((page) => page.crmStatus === "unavailable")),
        hasMore: unscored.hasNextPage,
        loadMore: () => void unscored.fetchNextPage(),
        loadingMore: unscored.isFetchingNextPage,
        moreFailed: unscored.isFetchNextPageError,
      }
    : crmPages;
  const crmRead = {
    loading: crm.status === "loading" || contactsRead.loading,
    failed: crm.status === "failed" || contactsRead.failed,
    retry: () => {
      if (crm.status === "failed") setBindingReload((value) => value + 1);
      else setReload((value) => value + 1);
    },
  };
  const sourcedMore = Boolean(sourced?.hasMore);
  const includeCrm = (sourced?.includeCrm ?? true) && crm.status !== "unbound";
  const sourcedReady = !sourced || (!sourced.loading && !sourced.failed && sourced.total !== null);
  const crmReady = !includeCrm || (crm.status === "ready" && !!crmPages.data && !crmRead.failed);
  // Separate source totals cannot establish the union: unseen pages may contain overlaps.
  // Keep the source total for a successful single-source read, and count the merged rows
  // only after both included sources have been exhausted.
  const total = unscoredThread
    ? sourcedReady && !crmRead.failed
      ? (unscored.data?.pages[0]?.total ?? null)
      : null
    : !sourcedReady || !crmReady
      ? null
      : !includeCrm
        ? (sourced?.total ?? null)
        : !sourced
          ? crmTotal
          : identitiesComplete
            ? rows.length
            : null;
  return {
    crm,
    rows,
    sourced: sourced && { loading: sourced.loading, failed: sourced.failed, retry: sourced.retry },
    crmRead,
    /** Exact displayed-record total only when source and deduplication coverage permit it. */
    total,
    /** Already merged visible records; not an estimate of the complete population. */
    loadedCount: rows.length,
    more: {
      hasMore: sourcedMore || contactsRead.hasMore,
      loadMore: sourcedMore ? sourced!.loadMore : contactsRead.loadMore,
      loadingMore: sourcedMore ? Boolean(sourced!.loadingMore) : contactsRead.loadingMore,
      moreFailed: contactsRead.moreFailed,
    },
  };
}
