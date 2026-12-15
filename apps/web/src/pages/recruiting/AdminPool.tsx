import { Trans, useLingui } from "@lingui/react/macro";
import type { AdminOrganizationKind, AdminOrganizationsOutput, Group } from "@rakazo/contracts";
import { Button, Input, Tabs, TabsList, TabsTrigger } from "@rakazo/ui-web";
import { Search } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ListPager } from "../../components/ListPager";
import { rpc } from "../../lib/rpc";
import { LabelSets, LabelSetView } from "../AdminLabels";
import { AllContacts } from "./AllContacts";
import { CompanyLogo } from "./CompanyLogo";
import { LinkedInIcon } from "./LinkedInIcon";
import { RetryNotice } from "./RetryNotice";
import { RecruitingReadCacheContext, TabLoading, useKeyedRead } from "./shared";

const PAGE_SIZE = 50;
const tabs = ["people", "companies", "schools", "labels"] as const;
type Tab = (typeof tabs)[number];

/**
 * WeKruit staff's view of the internal people pool, its companies and schools, and the label
 * sets. People are the Candidates table and profile drawer over the pool; a company or school
 * opens that table filtered to it. The server refuses every read for accounts that are not staff.
 */
export function AdminPool({
  accountKey,
  spaceId,
  groups,
  refreshSignal,
}: {
  accountKey: string;
  spaceId?: string;
  groups: readonly Group[];
  refreshSignal: number;
}) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab: Tab = tabs.find((value) => value === params.get("tab")) ?? "people";
  const company = params.get("company") ?? undefined;
  const school = params.get("school") ?? undefined;
  const labelSetId = params.get("set") ?? undefined;
  const update = (next: Record<string, string | undefined>) => {
    const merged = new URLSearchParams(params);
    for (const [name, value] of Object.entries(next))
      value ? merged.set(name, value) : merged.delete(name);
    setParams(merged);
  };
  const reset = { company: undefined, school: undefined, set: undefined };
  return (
    <div className="min-w-0 space-y-3" data-testid="admin-page">
      <div className="flex flex-wrap items-center gap-2">
        <Tabs
          className="flex-1"
          value={tab}
          onValueChange={(value) =>
            update({ ...reset, tab: value === "people" ? undefined : String(value) })
          }
        >
          <TabsList aria-label={t`Pools`}>
            <TabsTrigger value="people">
              <Trans>People</Trans>
            </TabsTrigger>
            <TabsTrigger value="companies">
              <Trans>Companies</Trans>
            </TabsTrigger>
            <TabsTrigger value="schools">
              <Trans>Schools</Trans>
            </TabsTrigger>
            <TabsTrigger value="labels">
              <Trans>Labels</Trans>
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button variant="outline" size="sm" onClick={() => navigate("/app")}>
          <Trans>Customer view</Trans>
        </Button>
      </div>
      {tab === "people" ? (
        <AllContacts
          key={JSON.stringify([company, school])}
          pool
          initialText={{ ...(company ? { company } : {}), ...(school ? { school } : {}) }}
          accountKey={accountKey}
          spaceId={spaceId}
          groups={groups}
          refreshSignal={refreshSignal}
        />
      ) : tab === "labels" ? (
        labelSetId ? (
          <>
            <Button variant="ghost" size="sm" onClick={() => update({ set: undefined })}>
              <Trans>All roles</Trans>
            </Button>
            <LabelSetView setId={labelSetId} />
          </>
        ) : (
          <LabelSets onOpen={(setId) => update({ set: setId })} />
        )
      ) : (
        <PoolOrganizations
          key={tab}
          accountKey={accountKey}
          kind={tab === "schools" ? "school" : "company"}
          refreshSignal={refreshSignal}
          onOpen={(name) =>
            update({ ...reset, tab: undefined, [tab === "schools" ? "school" : "company"]: name })
          }
        />
      )}
    </div>
  );
}

/** The pool's companies or schools in the Contacts table's look and pager, most people first. */
function PoolOrganizations({
  accountKey,
  kind,
  refreshSignal,
  onOpen,
}: {
  accountKey: string;
  kind: AdminOrganizationKind;
  refreshSignal: number;
  onOpen: (name: string) => void;
}) {
  const { t } = useLingui();
  const cache = useContext(RecruitingReadCacheContext);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  useEffect(() => setPage(0), [search]);
  const key = JSON.stringify([accountKey, kind, search, page]);
  const { data, loading, failed } = useKeyedRead<AdminOrganizationsOutput>(
    key,
    (signal) =>
      rpc.admin.organizations(
        {
          kind,
          ...(search ? { query: search } : {}),
          limit: PAGE_SIZE,
          ...(page ? { cursor: String(page * PAGE_SIZE) } : {}),
        },
        { signal },
      ),
    { cache, key: `admin-organizations:${key}` },
    [reload, refreshSignal],
  );
  const rows = data?.items ?? [];
  const openOnLinkedIn = (name: string) => t`Open ${name} on LinkedIn`;
  return (
    <section
      aria-label={kind === "school" ? t`Schools` : t`Companies`}
      className="min-w-0 space-y-3"
    >
      <div className="relative w-full min-w-0 sm:max-w-md">
        <Search
          size={15}
          aria-hidden
          className="absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          className="pl-9"
          type="search"
          value={query}
          placeholder={t`Search`}
          aria-label={t`Search`}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {failed ? (
        <RetryNotice onRetry={() => setReload((value) => value + 1)}>
          <Trans>Could not load</Trans>
        </RetryNotice>
      ) : null}
      {loading && !data ? <TabLoading /> : null}
      {data ? (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {data.total ? (
              <Trans>
                {page * PAGE_SIZE + 1}–{page * PAGE_SIZE + rows.length} of {data.total}
              </Trans>
            ) : (
              <Trans>No matches</Trans>
            )}
          </p>
          {rows.length ? (
            <div className="hire-contact-table-scroll max-h-[65vh] max-w-full overflow-auto rounded-xl border border-border">
              <table
                className="w-full min-w-[640px] table-fixed text-left text-sm"
                aria-busy={loading}
              >
                <colgroup>
                  <col className="w-72" />
                  <col />
                  <col className="w-24" />
                </colgroup>
                <thead className="sticky top-0 z-20 bg-muted text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">
                      <Trans>Name</Trans>
                    </th>
                    <th className="px-3 py-2 font-medium">
                      <Trans>Industry</Trans>
                    </th>
                    <th className="px-3 py-2 text-right font-medium">
                      <Trans>People</Trans>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((organization) => (
                    <tr key={organization.id} className="border-t border-border align-middle">
                      <td className="px-3 py-2 font-medium">
                        <div className="flex min-w-0 items-center gap-2">
                          <CompanyLogo name={organization.name} small />
                          <button
                            type="button"
                            className="min-w-0 flex-1 truncate text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                            title={organization.name}
                            onClick={() => onOpen(organization.name)}
                          >
                            {organization.name}
                          </button>
                          {organization.linkedinUrl ? (
                            <a
                              className="flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                              href={organization.linkedinUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={openOnLinkedIn(organization.name)}
                            >
                              <LinkedInIcon className="size-4" />
                            </a>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <p
                          className="line-clamp-2 break-words text-muted-foreground"
                          title={organization.description ?? undefined}
                        >
                          {organization.industry ?? "—"}
                        </p>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {organization.people.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {data.total > PAGE_SIZE ? (
            <div className="sticky bottom-0 z-10 flex min-h-12 items-center gap-2 border-t bg-background py-2">
              <ListPager
                page={page}
                pageCount={Math.ceil(data.total / PAGE_SIZE)}
                onPage={setPage}
                disabled={loading}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
