import { Trans, useLingui } from "@lingui/react/macro";
import type { AdminOrganization, AdminOrganizationKind, AdminPoolPerson } from "@rakazo/contracts";
import { Badge, Button, Input, Tabs, TabsList, TabsTrigger } from "@rakazo/ui-web";
import { ExternalLink, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { rpc } from "../lib/rpc";
import { LabelSets, LabelSetView } from "./AdminLabels";
import { WindowChrome } from "./WindowChrome";

type Tab = "people" | "companies" | "schools" | "labels";
type Page<T> = { items: T[]; nextPageToken?: string };

const count = (value: number) => new Intl.NumberFormat().format(value);

/** One keyset-paged listing: the first page on every input change, more on request. */
function usePaged<T>(load: (pageToken?: string) => Promise<Page<T>>, key: string) {
  const [page, setPage] = useState<Page<T> | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed" | "forbidden">("loading");
  const [attempt, setAttempt] = useState(0);
  // The key names every input of load.
  useEffect(() => {
    let active = true;
    setState("loading");
    setPage(null);
    load().then(
      (value) => {
        if (!active) return;
        setPage(value);
        setState("ready");
      },
      (error: { code?: string }) => {
        if (active) setState(error?.code === "FORBIDDEN" ? "forbidden" : "failed");
      },
    );
    return () => {
      active = false;
    };
  }, [key, attempt]);
  const [loadingMore, setLoadingMore] = useState(false);
  async function more() {
    if (!page?.nextPageToken) return;
    setLoadingMore(true);
    try {
      const next = await load(page.nextPageToken);
      setPage({ items: [...page.items, ...next.items], nextPageToken: next.nextPageToken });
    } catch {
      setState("failed");
    } finally {
      setLoadingMore(false);
    }
  }
  return { page, state, loadingMore, more, retry: () => setAttempt((value) => value + 1) };
}

function Listing<T>({
  paged,
  render,
}: {
  paged: ReturnType<typeof usePaged<T>>;
  render: (item: T) => React.ReactNode;
}) {
  const { page, state, loadingMore, more, retry } = paged;
  if (state === "forbidden")
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        <Trans>Only WeKruit staff can open this view</Trans>
      </p>
    );
  if (state === "failed")
    return (
      <div className="flex items-center justify-between gap-4" role="alert">
        <p className="text-sm text-destructive">
          <Trans>Could not load</Trans>
        </p>
        <Button variant="outline" size="sm" onClick={retry}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  if (!page)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        <Trans>Loading…</Trans>
      </p>
    );
  return (
    <>
      {page.items.length ? (
        <ul>{page.items.map(render)}</ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          <Trans>No matches</Trans>
        </p>
      )}
      {page.nextPageToken ? (
        <Button
          className="mt-3"
          variant="outline"
          size="sm"
          disabled={loadingMore}
          onClick={() => void more()}
        >
          <Trans>Show more</Trans>
        </Button>
      ) : null}
    </>
  );
}

function LinkedIn({ href }: { href: string | null }) {
  const { t } = useLingui();
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={t`LinkedIn`}
      className="shrink-0 text-muted-foreground hover:text-foreground"
    >
      <ExternalLink className="size-3.5" strokeWidth={1.75} />
    </a>
  ) : null;
}

function Person({ person }: { person: AdminPoolPerson }) {
  const job = [person.job?.title, person.job?.company].filter(Boolean).join(" · ");
  return (
    <li className="space-y-1 border-t border-border py-3 text-[13px]">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-foreground">{person.headline ?? job}</p>
        <LinkedIn href={person.linkedinUrl} />
      </div>
      {person.headline && job ? <p className="text-muted-foreground">{job}</p> : null}
      {person.schools.length ? (
        <p className="text-xs text-muted-foreground">{person.schools.join(" · ")}</p>
      ) : null}
    </li>
  );
}

function Organization({
  organization,
  onPeople,
}: {
  organization: AdminOrganization;
  onPeople: (organization: AdminOrganization) => void;
}) {
  return (
    <li className="space-y-1 border-t border-border py-3 text-[13px]">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="min-w-0 flex-1 truncate text-start text-foreground hover:underline"
          onClick={() => onPeople(organization)}
        >
          {organization.name}
        </button>
        <Badge variant="secondary" className="tabular-nums">
          {count(organization.people)}
        </Badge>
        <LinkedIn href={organization.linkedinUrl} />
      </div>
      {organization.industry ? (
        <p className="text-xs text-muted-foreground">{organization.industry}</p>
      ) : null}
      {organization.description ? (
        <p className="line-clamp-2 text-xs text-muted-foreground">{organization.description}</p>
      ) : null}
    </li>
  );
}

function OrganizationList({
  kind,
  query,
  onPeople,
}: {
  kind: AdminOrganizationKind;
  query: string;
  onPeople: (organization: AdminOrganization) => void;
}) {
  const paged = usePaged<AdminOrganization>(
    (pageToken) =>
      rpc.admin
        .organizations({ kind, query: query || undefined, pageToken })
        .then((page) => ({ items: page.organizations, nextPageToken: page.nextPageToken })),
    JSON.stringify([kind, query]),
  );
  return (
    <Listing
      paged={paged}
      render={(organization) => (
        <Organization key={organization.id} organization={organization} onPeople={onPeople} />
      )}
    />
  );
}

function PeopleList({ query, organizationId }: { query: string; organizationId?: string }) {
  const paged = usePaged<AdminPoolPerson>(
    (pageToken) =>
      rpc.admin
        .poolPeople({ query: query || undefined, organizationId, pageToken })
        .then((page) => ({ items: page.people, nextPageToken: page.nextPageToken })),
    JSON.stringify([query, organizationId]),
  );
  return <Listing paged={paged} render={(person) => <Person key={person.id} person={person} />} />;
}

/**
 * WeKruit staff's view of the internal people pool and its companies and schools. Customers never
 * reach it: the server refuses every read for accounts outside the staff domain.
 */
export function AdminPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab: Tab =
    (["companies", "schools", "labels"] as const).find((v) => v === params.get("tab")) ?? "people";
  const query = params.get("q") ?? "";
  const organizationId = params.get("org") ?? undefined;
  const organizationName = params.get("orgName") ?? "";
  const labelSetId = params.get("set") ?? undefined;
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query]);
  const update = (next: Record<string, string | undefined>) => {
    const merged = new URLSearchParams(params);
    for (const [name, value] of Object.entries(next))
      value ? merged.set(name, value) : merged.delete(name);
    setParams(merged);
  };
  const openPeople = (organization: AdminOrganization) =>
    update({ tab: undefined, q: undefined, org: organization.id, orgName: organization.name });

  return (
    <div className="flex h-dvh flex-col bg-background" data-testid="admin-page">
      <WindowChrome />
      <header className="flex items-center gap-3 border-b border-border px-4 py-3 md:px-8">
        <h1 className="flex-1 text-base font-medium">
          <Trans>Admin</Trans>
        </h1>
        <Button variant="outline" size="sm" onClick={() => navigate("/app")}>
          <Trans>Customer view</Trans>
        </Button>
      </header>
      <main className="rk-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-8">
        <div className="mx-auto max-w-3xl space-y-4">
          <Tabs
            value={tab}
            onValueChange={(value) =>
              update({
                tab: value === "people" ? undefined : String(value),
                q: undefined,
                org: undefined,
                orgName: undefined,
                set: undefined,
              })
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
          {tab === "labels" ? (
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
          ) : null}
          <form
            hidden={tab === "labels"}
            onSubmit={(event) => {
              event.preventDefault();
              update({ q: draft.trim() || undefined });
            }}
          >
            <Input
              type="search"
              aria-label={t`Search`}
              placeholder={t`Search`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </form>
          {tab === "people" && organizationId ? (
            <Badge variant="secondary" className="gap-1">
              {organizationName}
              <button
                type="button"
                aria-label={t`Clear`}
                onClick={() => update({ org: undefined, orgName: undefined })}
              >
                <X className="size-3" />
              </button>
            </Badge>
          ) : null}
          {tab === "labels" ? null : tab === "people" ? (
            <PeopleList query={query} organizationId={organizationId} />
          ) : (
            <OrganizationList
              kind={tab === "schools" ? "school" : "company"}
              query={query}
              onPeople={openPeople}
            />
          )}
        </div>
      </main>
    </div>
  );
}
