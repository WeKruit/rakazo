import type { RecruitingCandidateSelection } from "@rakazo/contracts";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCandidate, RecruitingCorrespondence } from "@rakazo/contracts";
import { vendorNeutralServiceName } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { Bookmark, Sparkles, Upload, UserPlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { EmailNotice } from "../../shared/components/EmailNotice";
import { ListPager } from "../../shared/components/ListPager";
import { rpc } from "../../shared/rpc";
import { AddCandidateDialog } from "./AddCandidateDialog";
import { CandidateDirectory, type CandidateDirectoryProps } from "./CandidateDirectory";
import type { ShortlistWeekFilter } from "./dashboard-drilldown";
import { isInShortlistWeek } from "./dashboard-drilldown";
import type { RecruitingDetailTarget } from "./detail";
import { pendingDetailTarget, useRecruitingDetail } from "./detail";
import { BulkFindEmail, emailLookup } from "./FindEmail";
import { LinkedInIcon } from "./LinkedInIcon";
import { ProfileMailIcon } from "./ProfileMailIcon";
import type { ProfileCriterionRevision } from "./profile";
import { candidateSections } from "./profile";
import { RetryNotice } from "./RetryNotice";
import { linkedinIdentity } from "./roleCandidates";
import { SelectedCandidatesBar } from "./SelectedCandidatesBar";
import { ShortlistSaveError } from "./ShortlistSaveError";
import type { RecruitingTabProps } from "./shared";
import {
  CrmGate,
  formatDate,
  LoadMore,
  statusText,
  TabLoading,
  TabNotice,
  useSavedCorrespondence,
  useKeyedRead,
} from "./shared";
import type { RoleCandidate, SourcedCandidatesRead } from "./useRoleCandidates";
import { useRoleCandidates } from "./useRoleCandidates";

type SavedContact = RecruitingCorrespondence["contacts"][number];

/** What only the workbench that owns search results can do for one of them. */
export type SourcedCandidateActions = {
  /** Writes are allowed only while the shown results are the validated current read. */
  ready: boolean;
  shortlistFailedKey: string | null;
  setShortlist: (candidate: RecruitingCandidate, shortlisted: boolean) => Promise<boolean>;
  /** Asks the role chat for a draft to approve; never sends. */
  sendEmail?: (candidate: RecruitingCandidate) => void;
  /** The full saved evidence, assessment and feedback for the result. */
  openEvidence: (candidate: RecruitingCandidate, trigger: HTMLElement) => void;
  selectedKey?: string;
};

/**
 * The role's one candidate list: search results and the role's CRM contacts with the same
 * columns and one row per person. Each source renders when it loads and retries on its own; a row
 * opens the person in the detail panel beside the page.
 */
/** Rows on one page of a role's list, as on all candidates. */
const PAGE_SIZE = 50;

export function ContactsTab(
  props: RecruitingTabProps & {
    sourced?: SourcedCandidatesRead & SourcedCandidateActions;
    onClearFilters?: () => void;
    directory?: {
      page: number;
      onPage: (index: number) => void;
      layout: CandidateDirectoryProps["layout"];
    };
    shortlistWeekFilter?: ShortlistWeekFilter;
    onClearShortlistWeekFilter?: () => void;
    criterionRevision?: ProfileCriterionRevision;
    onRefine?: () => void;
    onImport?: (files: FileList) => void;
    /** Sends the role a request to add one person by LinkedIn link or by hand. */
    onAddCandidate?: (message: string) => void;
    /** The role's ticked people and what can be asked about them in its chat. */
    selectionActions?: { roleTitle: string; onAskChat?: (message: string, selection?: RecruitingCandidateSelection) => void };
  },
) {
  const { t } = useLingui();
  const importInput = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const { sourced } = props;
  const [lookupReload, setLookupReload] = useState(0);
  const saved = useSavedCorrespondence(
    { ...props, refreshSignal: (props.refreshSignal ?? 0) + lookupReload },
    "contacts",
  );
  const lookups = saved.data?.contacts ?? [];
  const lookupsFor = (row: RoleCandidate): SavedContact[] =>
    lookups.filter((contact) =>
      row.sourced
        ? contact.candidateKey === row.sourced.candidateKey
        : linkedinIdentity(contact.linkedinUrl) !== null &&
          linkedinIdentity(contact.linkedinUrl) === linkedinIdentity(row.linkedinUrl),
    );
  const list = useRoleCandidates({
    ...props,
    sourced: sourced && {
      ...sourced,
      ...(props.shortlistWeekFilter ? { includeCrm: false } : {}),
      email: (candidate) =>
        lookups.find((contact) => contact.candidateKey === candidate.candidateKey)?.emails[0]
          ?.address ?? null,
    },
  });
  const filter = props.shortlistWeekFilter;
  const rows = useMemo(
    () =>
      filter
        ? list.rows.filter(
            (row) =>
              props.roleId === filter.roleId &&
              row.sourced?.roleId === filter.roleId &&
              isInShortlistWeek(row.sourced, filter),
          )
        : list.rows,
    [list.rows, filter, props.roleId],
  );
  const detail = useRecruitingDetail(rows);
  const loadedCount = rows.length;
  // One page of the list at a time (the same pager as all candidates); a page past the loaded rows
  // asks the list for its next server pages.
  const [localPage, setLocalPage] = useState(0);
  const pageScope = JSON.stringify([props.roleId, sourced?.query, filter]);
  useEffect(() => setLocalPage(0), [pageScope]);
  // A weekly drill-down is transient. Never overwrite the underlying directory page.
  const paging = filter ? undefined : props.directory;
  const requested = paging?.page ?? localPage;
  const setPage = paging?.onPage ?? setLocalPage;
  // On restore the first read can contain just 30 people. Let the cursor load the
  // saved page before treating a shorter, fully loaded list as the new last page.
  const complete =
    !list.more.hasMore &&
    !list.more.moreFailed &&
    !list.more.loadingMore &&
    !list.crmRead.loading &&
    !list.crmRead.failed &&
    !list.sourced?.loading &&
    !list.sourced?.failed &&
    (!sourced || sourced.total !== null);
  // Show the last available page without changing the page to restore after retry.
  const partial =
    list.more.moreFailed ||
    list.more.loadingMore ||
    ((list.crmRead.failed || list.sourced?.failed) && !list.more.hasMore);
  const page =
    complete || partial
      ? Math.min(requested, Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1))
      : requested;
  useEffect(() => {
    if (complete && page !== requested) setPage(page);
  }, [complete, page, requested, setPage]);
  const offset = page * PAGE_SIZE;
  const pageRows = useMemo(() => rows.slice(offset, offset + PAGE_SIZE), [rows, offset]);
  useEffect(() => {
    if (rows.length >= offset + PAGE_SIZE) return;
    if (list.more.hasMore && !list.more.loadingMore && !list.more.moreFailed) list.more.loadMore();
  }, [rows.length, offset, list.more]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const selectionScope = JSON.stringify([props.roleId, sourced?.query]);
  useEffect(() => setSelected(new Set()), [selectionScope]);
  const chosen = rows.filter((row) => selected.has(row.key));
  const total = filter
    ? list.more.hasMore || list.sourced?.loading || list.sourced?.failed
      ? null
      : rows.length
    : list.total;
  const pageCount = Math.max(
    1,
    Math.ceil((total ?? rows.length + (list.more.hasMore ? 1 : 0)) / PAGE_SIZE),
  );
  const unmatched = filter
    ? []
    : lookups.filter(
        (contact) => !contact.imported && !rows.some((row) => lookupsFor(row).includes(contact)),
      );
  const failures = [
    list.sourced?.failed ? (
      <RetryNotice key="sourced" onRetry={list.sourced.retry}>
        <Trans>Could not load search results</Trans>
      </RetryNotice>
    ) : null,
    list.crmRead.failed || list.more.moreFailed ? (
      <RetryNotice
        key="crm"
        onRetry={list.more.moreFailed ? list.more.loadMore : list.crmRead.retry}
      >
        <Trans>Could not load candidate records</Trans>
      </RetryNotice>
    ) : null,
    saved.failed || saved.data?.status === "failed" ? (
      <RetryNotice key="lookups" onRetry={() => setLookupReload((value) => value + 1)}>
        <Trans>Could not load contact details</Trans>
      </RetryNotice>
    ) : null,
  ].filter(Boolean);
  // A failed read never sits next to a loading one: retry first, then rows fill in.
  const loading = !failures.length && Boolean(list.sourced?.loading || list.crmRead.loading);
  const empty = !loading && !failures.length && !rows.length;
  const role = { roleId: props.roleId, spaceId: props.spaceId, conversation: props.conversation };
  const findEmails =
    sourced && props.conversation
      ? emailLookup(props.conversation, props.roleId, () => {
          setLookupReload((value) => value + 1);
          sourced.retry();
        })
      : undefined;

  function target(index: number, row = rows[index]): RecruitingDetailTarget | undefined {
    if (!row) return undefined;
    const crm = row.crm;
    const candidate = row.sourced;
    const rowLookups = lookupsFor(row);
    const sections = candidateSections(candidate?.latestSource?.report?.fields);
    return {
      view: "contact",
      ...(index >= 0 ? { collection: { label: t`Contacts`, index, total: rows.length } } : {}),
      role,
      criterionRevision: props.criterionRevision,
      crm: Boolean(crm),
      ...(candidate ? { candidate } : {}),
      roleRanking: row.roleRanking,
      person: {
        candidateId: crm?.candidateId ?? candidate!.candidateKey,
        name: row.name ?? row.email ?? t`Unnamed candidate`,
        email: row.email ?? rowLookups[0]?.emails[0]?.address ?? sections.email,
        phone: crm?.phone ?? rowLookups[0]?.phones[0]?.number ?? sections.phone,
        title: row.title,
        company: crm?.company ?? candidate?.company ?? null,
        profile: crm?.profile,
        location: row.location,
        linkedinUrl: row.linkedinUrl,
        stage: crm?.stage ?? null,
        contactStatus: crm?.contactStatus ?? null,
        outreachStatus: crm?.outreachStatus ?? null,
      },
      ...(candidate && sourced
        ? {
            actions: {
              ...(sourced.sendEmail ? { emailDraft: () => sourced.sendEmail!(candidate) } : {}),
              ...(findEmails ? { findEmail: () => findEmails([candidate.candidateKey]) } : {}),
              ...(candidate.origin !== "recruiter_outreach" && {
                shortlist: {
                  shortlisted: candidate.shortlisted,
                  set: (value: boolean) => sourced.setShortlist(candidate, value),
                },
                openEvidence: (trigger: HTMLElement) => sourced.openEvidence(candidate, trigger),
              }),
            },
          }
        : {}),
      ...(index >= 0 ? { walk: (step: number) => target(index + step) } : {}),
    };
  }
  const openRow = (index: number, trigger: HTMLElement, view?: "resume") => {
    const row = rows[index]!;
    const next = target(index);
    if (detail && next) detail.open(view ? { ...next, view } : next);
    else if (row.sourced) sourced?.openEvidence(row.sourced, trigger);
  };
  const resumeHolders = useKeyedRead(
    JSON.stringify(["resume-holders", props.roleId]),
    () => rpc.recruiting.notes.resumeHolders({ roleId: props.roleId }),
    {},
    props.refreshSignal,
  );
  const holders = new Set(resumeHolders.data?.candidateKeys);
  const resume = detail && holders.size
    ? {
        has: (row: RoleCandidate) =>
          (row.sourced != null && holders.has(`sourced:${row.sourced.candidateKey}`)) ||
          (row.crm != null && holders.has(`crm:${row.crm.candidateId}`)),
        open: (_row: RoleCandidate, index: number, trigger: HTMLElement) =>
          openRow(offset + index, trigger, "resume"),
      }
    : undefined;
  const openId = detail?.current?.person.candidateId;
  // Shared links can name someone outside the list visible underneath the panel.
  const pendingDetail = detail?.pending;
  // Chat links prefix the source. Email and restored detail links use the raw key,
  // including dots in addresses. Never substitute a similarly named list person.
  const id = pendingDetail?.match(/^[a-z]+\.(.+)$/)?.[1];
  const key = id?.startsWith("crm:") ? undefined : id?.replace(/^sourced:/, "");
  const offPage =
    key && !rows.some((row) => row.sourced?.candidateKey === key || row.crm?.candidateId === id);
  const profile = useKeyedRead(
    offPage ? JSON.stringify(["publishedCandidate", props.spaceId, props.roleId, key]) : null,
    async (signal) => {
      if (!key) return null;
      let cursor: string | undefined;
      do {
        const page = await rpc.recruiting.listCandidates(
          { roleId: props.roleId, query: key.slice(0, 240), search: "all", limit: 30, cursor },
          { signal },
        );
        const candidate = page.items.find(
          (item) => item.candidateKey === key && item.roleId === props.roleId,
        );
        if (candidate) return candidate;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return null;
    },
  );
  useEffect(() => {
    if (!pendingDetail || !detail) return;
    for (let index = 0; index < rows.length; index += 1) {
      const candidate = target(index);
      const restored = candidate && pendingDetailTarget(candidate, pendingDetail);
      if (restored) return detail.restore(restored);
    }
    if (profile.fetching) return;
    const person = profile.data;
    if (key && person?.candidateKey === key && person.roleId === props.roleId) {
      const found = target(-1, {
        key: `sourced:${key}`,
        name: person.name,
        title: person.title,
        location: person.location,
        email: person.email ?? null,
        linkedinUrl: person.linkedinUrl,
        sourced: person,
        crm: null,
      });
      const restored = found && pendingDetailTarget(found, pendingDetail);
      if (restored) detail.restore(restored);
    }
  }, [pendingDetail, rows, profile.data, profile.fetching, props.roleId]);

  const toolbar = (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground @lg/directory:w-auto @lg/directory:flex-auto">
      {total !== null ? (
        <p
          className="font-medium tabular-nums"
          data-count="people"
          data-count-value={total}
          data-count-scope={filter || !(sourced?.includeCrm ?? true) || sourced?.unscoredThreadId ? "filtered" : "role"}
        >
          <Plural value={total} _1="# person listed" other="# people listed" />
          {sourced?.counted !== undefined ? (
            <span data-count="search-counted" data-count-value={sourced.counted}>
              {" · "}
              <Trans>{sourced.counted} counted</Trans>
            </span>
          ) : null}
        </p>
      ) : null}
      {props.onAddCandidate ? (
        <Button
          size="sm"
          variant="outline"
          title={t`Add candidate`}
          className="ml-auto"
          onClick={() => setAdding(true)}
        >
          <UserPlus size={14} aria-hidden />
          <span className="@lg/directory:sr-only @4xl/directory:not-sr-only">
            <Trans>Add candidate</Trans>
          </span>
        </Button>
      ) : null}
      {props.onAddCandidate ? (
        <AddCandidateDialog open={adding} onOpenChange={setAdding} onAdd={props.onAddCandidate} />
      ) : null}
      {props.onImport ? (
        <Button
          size="sm"
          variant="outline"
          className={props.onAddCandidate ? undefined : "ml-auto"}
          title={t`Import CSV`}
          onClick={() => importInput.current?.click()}
        >
          <Upload size={14} aria-hidden />
          <span className="@lg/directory:sr-only @4xl/directory:not-sr-only">
            <Trans>Import CSV</Trans>
          </span>
        </Button>
      ) : null}
      {props.onImport ? (
        <input
          ref={importInput}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          data-testid="import-candidates"
          onChange={(event) => {
            if (event.currentTarget.files?.length) props.onImport?.(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
      ) : null}
      {props.onRefine ? (
        <Button
          size="sm"
          variant="outline"
          className={props.onImport || props.onAddCandidate ? undefined : "ml-auto"}
          onClick={props.onRefine}
        >
          <Sparkles size={14} aria-hidden />
          <Trans>Refine in chat</Trans>
        </Button>
      ) : null}
    </div>
  );

  return (
    <section aria-label={t`Contacts`}>
      {filter ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <p>
            <Trans>Shortlisted</Trans> · {new Date(filter.from).toLocaleDateString()} –{" "}
            {new Date(Date.parse(filter.before) - 1).toLocaleDateString()}
          </p>
          <Button size="sm" variant="outline" onClick={props.onClearShortlistWeekFilter}>
            <Trans>Clear date filter</Trans>
          </Button>
          {filter.roleId !== props.roleId ? (
            <p role="alert">
              <Trans>This filter belongs to another role.</Trans>
            </p>
          ) : null}
        </div>
      ) : null}
      {!rows.length && (props.onRefine || props.onImport || props.onAddCandidate) ? (
        <div className="mb-2">{toolbar}</div>
      ) : null}
      {!sourced && list.crm.status !== "loading" && list.crm.status !== "failed" ? (
        <CrmGate crm={list.crm} />
      ) : null}
      {sourced && (saved.data?.partial || saved.data?.status === "unsupported") ? (
        <p className="text-muted-foreground">
          <Trans>Some saved contact details could not be displayed.</Trans>
        </p>
      ) : null}
      {total === null && loadedCount > 0 ? (
        <p className="mb-2 text-sm text-muted-foreground">
          <Trans>{loadedCount} loaded</Trans>
        </p>
      ) : null}
      {props.selectionActions ? (
        <SelectedCandidatesBar
          roleId={props.roleId}
          chosen={chosen}
          roleTitle={props.selectionActions.roleTitle}
          onAskChat={props.selectionActions.onAskChat}
          onClear={() => setSelected(new Set())}
        >
          {findEmails ? (
            <BulkFindEmail
              find={findEmails}
              candidates={chosen.flatMap((row) =>
                row.sourced && !row.email && !lookupsFor(row).some((contact) => contact.emails.length)
                  ? [row.sourced]
                  : [],
              )}
            />
          ) : null}
        </SelectedCandidatesBar>
      ) : null}
      {rows.length ? (
        <CandidateDirectory
          selection={props.selectionActions ? { keys: selected, set: setSelected } : undefined}
          showQualification={Boolean(sourced)}
          rows={pageRows}
          layout={props.directory?.layout}
          footer={
            loading ? null : pageCount > 1 ? (
              <div className="flex justify-end pt-2">
                <ListPager
                  page={page}
                  pageCount={pageCount}
                  onPage={setPage}
                  disabled={list.more.loadingMore}
                />
              </div>
            ) : list.more.moreFailed ? null : (
              <LoadMore pages={list.more} />
            )
          }
          criterionRevision={props.criterionRevision}
          toolbar={toolbar}
          selectedKey={
            rows.find(
              (row) =>
                openId === (row.crm?.candidateId ?? row.sourced?.candidateKey) ||
                (!detail && row.sourced && sourced?.selectedKey === row.sourced.candidateKey),
            )?.key
          }
          onOpen={(_row, index, trigger) => openRow(offset + index, trigger)}
          resume={resume}
          renderActions={(row, index) => {
            const candidate = row.sourced;
            const person = row.crm;
            const name = row.name ?? row.email ?? t`Unnamed candidate`;
            return (
              <>
                <span className="flex flex-wrap items-center gap-2">
                  {candidate && sourced && candidate.origin !== "recruiter_outreach" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-pressed={candidate.shortlisted}
                      aria-label={
                        candidate.shortlisted
                          ? t`Remove ${name} from shortlist`
                          : t`Add ${name} to shortlist`
                      }
                      disabled={!sourced.ready}
                      onClick={() => sourced.setShortlist(candidate, !candidate.shortlisted)}
                    >
                      <Bookmark
                        size={14}
                        aria-hidden
                        fill={candidate.shortlisted ? "currentColor" : "none"}
                      />
                      {candidate.shortlisted ? (
                        <Trans>Shortlisted</Trans>
                      ) : (
                        <Trans>Shortlist</Trans>
                      )}
                    </Button>
                  ) : null}
                  {detail && props.conversation && (row.email || lookupsFor(row).some(lookup => lookup.emails.length)) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={t`Email contact permissions for ${name}`}
                      onClick={() => {
                        const next = target(offset + index);
                        if (next) detail.open(next);
                      }}
                    >
                      <Trans>Email contact permissions</Trans>
                    </Button>
                  ) : null}
                  {candidate && sourced?.sendEmail ? (
                    <Button
                      size="sm"
                      disabled={!sourced.ready || (!candidate.name && !candidate.linkedinUrl)}
                      onClick={() => sourced.sendEmail!(candidate)}
                    >
                      <ProfileMailIcon className="size-3.5" />
                      <Trans>Email draft</Trans>
                    </Button>
                  ) : !candidate && person && detail ? (
                    <Button
                      size="sm"
                      onClick={() => {
                        const next = target(offset + index);
                        if (next) detail.open({ ...next, view: "thread" });
                      }}
                    >
                      <ProfileMailIcon className="size-3.5" />
                      <Trans>Email draft</Trans>
                    </Button>
                  ) : null}
                </span>
                {candidate && sourced?.shortlistFailedKey === candidate.candidateKey ? (
                  <p role="alert" className="mt-1 text-xs text-destructive">
                    <ShortlistSaveError />
                  </p>
                ) : null}
              </>
            );
          }}
        />
      ) : null}
      {loading ? <TabLoading /> : null}
      {failures}
      {empty ? (
        <TabNotice>
          {filter ? (
            <Trans>No loaded candidates match this date filter.</Trans>
          ) : props.onClearFilters ? (
            <>
              <Trans>No candidates match these filters.</Trans>{" "}
              <Button size="sm" variant="outline" onClick={props.onClearFilters}>
                <Trans>Clear filters</Trans>
              </Button>
            </>
          ) : sourced ? (
            <Trans>No candidates yet</Trans>
          ) : (
            <Trans>No contacts for this role yet.</Trans>
          )}
        </TabNotice>
      ) : null}
      {!loading && !rows.length && !list.more.moreFailed ? <LoadMore pages={list.more} /> : null}
      {unmatched.length ? (
        <section className="mt-6" aria-label={t`Saved contact lookups`}>
          <h3 className="mb-2 text-sm font-semibold">
            <Trans>Saved contact lookups</Trans>
          </h3>
          <ul className="space-y-2 text-sm">
            {unmatched.map((contact, index) => (
              <li
                key={`${contact.candidateKey}:${index}`}
                className="rounded-lg border border-border p-3"
              >
                {contact.linkedinUrl ? (
                  <a
                    href={contact.linkedinUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 underline"
                  >
                    <LinkedInIcon className="size-4" />
                    <Trans>LinkedIn</Trans>
                  </a>
                ) : null}
                <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                  {contact.emails.map((email, emailIndex) => (
                    <li key={`${email.address}:${emailIndex}`}>
                      {email.address}
                      {email.type === "work" ? ` · ${t`Work`}` : email.type === "personal" ? ` · ${t`Personal`}` : ""}
                      {email.origin === "profile" ? ` · ${t`From their profile`}` : ""} ·{" "}
                      {email.status ? statusText(email.status) : t`Not checked`}
                      <EmailNotice notice={email.notice} className="ms-2" />
                    </li>
                  ))}
                  {contact.phones.length ? (
                    <li>{contact.phones.map((phone) => phone.number).join(", ")}</li>
                  ) : null}
                  <li>
                    {vendorNeutralServiceName(contact.source)} · {formatDate(contact.checkedAt)}
                  </li>
                </ul>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
