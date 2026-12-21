import { Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCandidate } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import type { VirtualItem } from "@tanstack/react-virtual";
import { ChevronDown, Columns3, FileText, LayoutGrid, MapPin, Table2 } from "lucide-react";
import type { ReactNode } from "react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTableColumns } from "../../shared/table-columns-pref";
import { preloadCandidateDetail } from "../chat/preload-detail";
import { CandidateWindow, CandidateWindowEnd } from "./CandidateWindow";
import { RequirementEvidence } from "./RequirementEvidence";
import { CompanyLogo, useOrganizationHref } from "./CompanyLogo";
import { CurrentHardRequirements } from "./CurrentHardRequirements";
import {
  ContactCell,
  IndustryCell,
  personIndustries,
  personLinks,
  ProfilesCell,
  personHonors,
  personPapers,
  personSkills,
  SkillsCell,
} from "./PersonColumns";
import { PersonAvatar } from "./ProfileImage";
import { ProfileSourceIcon } from "./ProfileSourceIcon";
import type { ProfileCriterionRevision } from "./profile";
import { candidateSections, withSavedProfile } from "./profile";
import {
  organizationLogo,
  profileAssets,
  profileContentFields,
  profileImageUrl,
} from "./profileAssets";
import { parseTimeline, structuredProfileTimeline } from "./profileTimelineModel";
import { organizationHosts, organizationKey } from "./quickOutput";
import { statusText } from "./shared";
import type { RoleCandidate } from "./useRoleCandidates";
import { useRoleMatchGrade } from "./useRoleMatchGrade";

export type CandidateDirectoryProps = {
  showQualification?: boolean;
  rows: readonly RoleCandidate[];
  board?: boolean;
  layout?: { view: "table" | "cards"; change: (view: "table" | "cards") => void };
  selection?: { keys: ReadonlySet<string>; set: (keys: Set<string>) => void };
  criterionRevision?: ProfileCriterionRevision;
  selectedKey?: string;
  toolbar?: ReactNode;
  onOpen: (row: RoleCandidate, index: number, trigger: HTMLElement) => void;
  /** Rows whose current résumé is on file get a direct way to read it. */
  resume?: {
    has: (row: RoleCandidate) => boolean;
    open: (row: RoleCandidate, index: number, trigger: HTMLElement) => void;
  };
  renderActions?: (row: RoleCandidate, index: number) => ReactNode;
  /** Paging after the last row, inside the table's scroll box (see CandidateWindow). */
  footer?: ReactNode;
  onEndReached?: () => void;
};

const hasRoleAssessment = (row: RoleCandidate) =>
  row.sourced ? row.sourced.origin !== "recruiter_outreach" : row.roleRanking !== undefined;

export function directoryProfile(
  row: Pick<RoleCandidate, "sourced" | "crm" | "roleRanking" | "linkedinUrl">,
  revision?: ProfileCriterionRevision,
) {
  const fields = withSavedProfile(
    row.sourced?.savedProfile,
    row.sourced?.latestSource?.report?.fields ?? [],
  );
  const company = row.crm?.company ?? row.sourced?.company ?? null;
  const assets = profileAssets(fields, company);
  const sections = candidateSections(profileContentFields(fields), {
    roleRevisionId: row.sourced?.latestSource?.roleRevisionId,
    revision,
  });
  const now = new Date();
  const school =
    sections.education.flatMap((field) =>
      field.structuredValue === undefined
        ? []
        : structuredProfileTimeline(field.structuredValue, "education", now, field.sourceUrlsById),
    )[0] ?? parseTimeline(sections.education[0]?.value, "education", now)[0];
  const hosts = organizationHosts(sections.quick.entities, {
    name: company,
    host: sections.company.host,
  });
  const host = (name: string | null | undefined) =>
    name ? hosts.get(organizationKey(name)) : undefined;
  return {
    ranking: row.sourced?.ranking ?? row.roleRanking ?? undefined,
    company,
    companyHost: host(company),
    assets,
    sections,
    school,
    schoolHost: school?.website ?? host(school?.primary),
    profileUrl: profileImageUrl(row.linkedinUrl),
  };
}

type DirectoryProfile = ReturnType<typeof directoryProfile>;

function OrganizationName({
  name,
  href: supplied,
  host,
}: {
  name: string;
  href: string | null;
  host?: string | null;
}) {
  const href = useOrganizationHref(name, supplied, host);
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="break-words hover:underline focus-visible:underline"
    >
      {name}
    </a>
  ) : (
    <span className="break-words">{name}</span>
  );
}

// Row cells take only stable per-row values, so opening a person re-renders just the selection.
const Company = memo(function Company({
  profile,
  title,
  companyOnly = false,
}: {
  profile: DirectoryProfile;
  title: string | null;
  companyOnly?: boolean;
}) {
  const { company, assets } = profile;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {company ? (
        <span className="shrink-0 [&>span]:size-6 [&>span]:text-[9px]">
          <CompanyLogo
            name={company}
            src={organizationLogo(company, assets.company)}
            host={profile.companyHost}
          />
        </span>
      ) : null}
      <div className="min-w-0">
        <p className="truncate font-medium" title={title ?? undefined}>
          {companyOnly && company ? (
            <OrganizationName
              name={company}
              href={organizationLogo(company, assets.companyLink)}
              host={profile.companyHost}
            />
          ) : (
            (title ?? "—")
          )}
        </p>
        {company && !companyOnly ? (
          <p className="mt-0.5 truncate text-xs text-muted-foreground" title={company}>
            <OrganizationName
              name={company}
              href={organizationLogo(company, assets.companyLink)}
              host={profile.companyHost}
            />
          </p>
        ) : null}
      </div>
    </div>
  );
});

const Education = memo(function Education({
  profile,
  compact = false,
}: {
  profile: DirectoryProfile;
  compact?: boolean;
}) {
  const { school, assets } = profile;
  if (!school) return <span className="text-muted-foreground">—</span>;
  const qualification = [school.secondary, school.detail].filter(Boolean).join(" · ");
  return (
    <div className={`flex min-w-0 items-center ${compact ? "gap-2" : "gap-2.5"}`}>
      {school.organization !== null ? (
        <span className={compact ? "shrink-0 [&>span]:size-6 [&>span]:text-[9px]" : "shrink-0"}>
          <CompanyLogo
            name={school.primary}
            src={profileImageUrl(school.logoUrl) ?? organizationLogo(school.primary, assets.school)}
            host={profile.schoolHost}
          />
        </span>
      ) : null}
      <div className="min-w-0">
        <p
          className={`${compact ? "truncate" : "line-clamp-2 break-words"} text-xs font-medium`}
          title={[school.primary, qualification, school.dateLabel].filter(Boolean).join(" · ")}
        >
          {school.organization === null ? school.primary : (
            <OrganizationName
              name={school.primary}
              href={
                profileImageUrl(school.organizationUrl) ??
                organizationLogo(school.primary, assets.schoolLink)
              }
              host={profile.schoolHost}
            />
          )}
        </p>
        {qualification ? (
          <p
            className={`mt-0.5 ${compact ? "truncate" : "line-clamp-2 break-words"} text-xs text-muted-foreground`}
            title={qualification}
          >
            {qualification}
          </p>
        ) : null}
      </div>
    </div>
  );
});

/** The search's per-criterion verdict and evidence for one person. */
export function CriteriaRows({
  criteria,
  compact = false,
}: {
  criteria: DirectoryProfile["sections"]["requirements"];
  compact?: boolean;
}) {
  const { t } = useLingui();
  return (
    <>
      {criteria.map((criterion) => {
        const name =
          criterion.label ?? (criterion.criterionId ? t`Criterion name unavailable` : null);
        const status =
          criterion.status === "match"
            ? t`Match`
            : criterion.status === "gap"
              ? t`Gap`
              : criterion.status === "partial"
                ? t`Partial match`
                : criterion.status === "not_checked"
                  ? t`Not checked`
                  : t`Unknown`;
        return (
          <div key={criterion.key} className="space-y-1 border-t border-border py-2">
            <p className="flex items-start gap-1.5 text-sm leading-5">
              <span
                className={`mt-1 size-1.5 shrink-0 rounded-full ${
                  criterion.status === "match"
                    ? "bg-success"
                    : criterion.status === "gap"
                      ? "bg-destructive"
                      : criterion.status === "partial"
                        ? "bg-warning"
                        : "bg-muted-foreground"
                }`}
                aria-hidden
              />
              <span
                className={
                  compact ? "flex min-w-0 flex-1 items-center gap-1" : "min-w-0 break-words"
                }
                title={
                  compact
                    ? [name, criterion.criterionId, status].filter(Boolean).join(" · ")
                    : undefined
                }
              >
                {name ? (
                  <span className={compact ? "truncate font-medium" : "font-medium"}>
                    {name} ·{" "}
                  </span>
                ) : null}
                {criterion.criterionId ? (
                  <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                    {criterion.criterionId} ·{" "}
                  </span>
                ) : null}
                <span
                  className={
                    compact ? "shrink-0 text-muted-foreground" : "text-muted-foreground"
                  }
                >
                  {status}
                </span>
              </span>
            </p>
            {criterion.text || criterion.pendingReason || criterion.languageEvidence || criterion.sourceUrls.length ? (
              <details className="ms-3 min-w-0 text-sm wrap-anywhere">
                <summary className="cursor-pointer py-1 text-muted-foreground hover:underline">
                  <Trans>Source text</Trans>
                </summary>
                <RequirementEvidence row={criterion} />
              </details>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export const Fit = memo(function Fit({
  sections,
  compact = false,
  expandEvidence = false,
  ranking,
  showCriteria = true,
}: {
  ranking?: DirectoryProfile["ranking"];
  /** The table shows the criteria with the hard requirements instead. */
  showCriteria?: boolean;
  sections: DirectoryProfile["sections"];
  compact?: boolean;
  expandEvidence?: boolean;
}) {
  const { t } = useLingui();
  const { original, label, summary } = useRoleMatchGrade(ranking);
  const criteria = sections.requirements;
  // Use the search's own verdict. The grade reason may contain an entire source passage.
  const match = criteria.find((row) => row.status === "match" && (row.brief?.name || row.label));
  const name = match?.brief?.name || match?.label;
  const headline = name ? [t`Match`, name].join(" · ") : t`Search evidence`;
  return (
    <div className={compact ? "space-y-1" : "space-y-1.5"}>
      <div className="flex flex-wrap gap-1">
        {original?.score != null ? (
          <Badge variant="secondary" title={t`Match score`}>
            {original.score}
          </Badge>
        ) : null}
        <Badge variant="outline" title={label} className="h-auto max-w-full whitespace-normal">
          {original?.grade ?? summary}
        </Badge>
      </div>
      {original?.reason ? (
        <details className="group/reason min-w-0 text-sm">
          <summary className="flex cursor-pointer items-start gap-1 rounded-sm text-muted-foreground hover:text-foreground">
            <span
              className={compact ? "line-clamp-2 min-w-0 flex-1 text-xs" : "line-clamp-2 min-h-10 min-w-0 flex-1 leading-5"}
              title={headline}
            >
              {headline}
            </span>
            <ChevronDown size={14} aria-hidden className="mt-1 shrink-0 group-open/reason:rotate-180" />
          </summary>
          <p className="mt-1 max-h-48 overflow-y-auto border-s-2 ps-2 whitespace-pre-wrap wrap-anywhere">
            {original.reason}
          </p>
        </details>
      ) : null}
      {showCriteria && criteria.length ? (
        <details open={expandEvidence} className="text-sm">
          <summary className="cursor-pointer py-1 font-medium hover:underline">
            <Trans>Criteria</Trans>
          </summary>
          <CriteriaRows criteria={criteria} compact={compact} />
        </details>
      ) : null}
    </div>
  );
});

/** Passed on: a recorded pass, or the recruiter's own "not a fit" with no decision after it. */
const passed = (row: RoleCandidate) =>
  row.sourced?.decision === "pass" ||
  (!row.sourced?.decision && row.sourced?.recruiterVerdict === "not_fit");

const Status = memo(function Status({ row }: { row: RoleCandidate }) {
  const { t } = useLingui();
  const stage = row.crm?.stage ? statusText(row.crm.stage) : null;
  const decision = row.sourced?.decision === "hold" ? t`On hold` : passed(row) ? t`Passed` : null;
  const labels = [...new Set([stage, decision].filter((value): value is string => Boolean(value)))];
  return (
    <div className="flex flex-wrap gap-1">
      {labels.map((label) => (
        <Badge key={label} variant="outline" className="max-w-full whitespace-normal break-words">
          {label}
        </Badge>
      ))}
      {row.sourced?.shortlisted ? (
        <Badge variant="secondary">
          <Trans>Shortlisted</Trans>
        </Badge>
      ) : null}
      {!labels.length && !row.sourced?.shortlisted ? (
        <span className="text-muted-foreground">—</span>
      ) : null}
    </div>
  );
});

/** Source-only contact presentation. Loading, permissions, writes and profile navigation stay with the caller. */
export function CandidateDirectory({
  rows,
  board = false,
  layout,
  showQualification = false,
  selection,
  criterionRevision,
  selectedKey,
  toolbar,
  onOpen,
  resume,
  renderActions,
  footer,
  onEndReached,
}: CandidateDirectoryProps) {
  const { t } = useLingui();
  const [localView, setLocalView] = useState<"table" | "cards" | "board">("table");
  const view = layout?.view ?? localView;
  const setView = (next: "table" | "cards" | "board") => {
    if (layout && next !== "board") layout.change(next);
    else setLocalView(next);
  };
  useEffect(preloadCandidateDetail, []);
  const profiles = useMemo(
    () => rows.map((row) => directoryProfile(row, criterionRevision)),
    [rows, criterionRevision],
  );
  const itemKeys = useMemo(() => rows.map((row) => row.key), [rows]);
  const offsets = useRef({
    table: { offset: 0, measurements: [] as VirtualItem[] },
    cards: { offset: 0, measurements: [] as VirtualItem[] },
  });
  const [expandEvidence, setExpandEvidence] = useState(false);
  const [hiddenColumns, toggleHidden] = useTableColumns("roleCandidatesHidden", []);
  const showEducation =
    !hiddenColumns.has("education") && profiles.some((profile) => profile.school);
  const showFit = !hiddenColumns.has("fit") && rows.some(hasRoleAssessment);
  const sourceLink = (profile: DirectoryProfile, name: string) =>
    profile.profileUrl ? (
      <a
        href={profile.profileUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={t`Open ${name}'s source profile`}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
      >
        {view !== "table" ? <Trans>Profile</Trans> : null}
        <ProfileSourceIcon href={profile.profileUrl} className="size-4 shrink-0" />
      </a>
    ) : null;
  const recordedStage = (row: RoleCandidate) =>
    row.crm?.stage ||
    (row.sourced?.decision === "hold"
      ? t`On hold`
      : passed(row)
        ? t`Passed`
        : row.sourced?.shortlisted
          ? t`Shortlisted`
          : t`Saved`);
  const selectPerson = (row: RoleCandidate, name: string) =>
    selection ? (
      <Checkbox
        aria-label={t`Select ${name}`}
        checked={selection.keys.has(row.key)}
        onCheckedChange={(checked) => {
          const next = new Set(selection.keys);
          if (checked) next.add(row.key);
          else next.delete(row.key);
          selection.set(next);
        }}
      />
    ) : null;
  const nameButton = (row: RoleCandidate, index: number) => {
    const name = row.name ?? row.email ?? t`Unnamed candidate`;
    const withResume = resume?.has(row);
    return (<>
      <span className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          data-candidate-name
          aria-label={t`View ${name}`}
          aria-haspopup="dialog"
          aria-current={selectedKey === row.key ? "true" : undefined}
          className={`${view === "table" ? "truncate" : "line-clamp-2 break-words"} ${withResume ? "min-w-0" : "w-full"} text-left font-semibold hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2`}
          title={row.name ?? row.email ?? undefined}
          onClick={(event) => onOpen(row, index, event.currentTarget)}
        >
          {name}
        </button>
        {withResume ? (
          <button
            type="button"
            aria-label={t`Read ${name}'s résumé`}
            title={t`Résumé`}
            className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            onClick={(event) => resume!.open(row, index, event.currentTarget)}
          >
            <FileText size={14} aria-hidden />
          </button>
        ) : null}
        {view !== "table" ? selectPerson(row, name) : null}
      </span>
      {row.sourced?.origin === "recruiter_outreach" ? (
        <span className="block text-xs text-muted-foreground">
          <Trans>Recruiter-provided · contacted</Trans>
        </span>
      ) : null}
    </>);
  };
  if (!rows.length) return null;
  return (
    <div className="@container/directory min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-1.5 bg-background pb-1 @lg/directory:sticky @lg/directory:top-0 @lg/directory:z-20">
        {toolbar}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button size="sm" variant="outline" aria-label={t`Display columns`} title={t`Display columns`} />
            }
          >
            <Columns3 size={15} aria-hidden />
            <span className="sr-only @5xl/directory:not-sr-only">
              <Trans>Display columns</Trans>
            </span>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {[
              ["industry", t`Industry`],
              ["education", t`Education`],
              ["skills", t`Skills`],
              ["contact", t`Contact`],
              ["profiles", t`Profiles`],
              ["location", t`Location`],
              ["fit", t`Role match grade`],
            ].map(([key, label]) => (
              <DropdownMenuCheckboxItem
                key={key}
                checked={!hiddenColumns.has(key!)}
                onCheckedChange={(checked) => toggleHidden(key!, !checked)}
              >
                {label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {view === "table" &&
        showQualification &&
        showFit &&
        profiles.some(({ sections }) => sections.requirements.length) ? (
          <Button
            size="sm"
            variant={expandEvidence ? "secondary" : "ghost"}
            aria-pressed={expandEvidence}
            onClick={() => setExpandEvidence((value) => !value)}
          >
            <Trans>Evidence</Trans>
          </Button>
        ) : null}
        <fieldset className="ml-auto flex min-w-0 justify-end" aria-label={t`Contact layout`}>
          <div className="flex gap-0.5 rounded-lg bg-muted p-0.5">
            <Button
              size="sm"
              variant="ghost"
              className="aria-pressed:bg-background aria-pressed:shadow-xs"
              aria-pressed={view === "table"}
              onClick={() => setView("table")}
            >
              <Table2 size={14} aria-hidden />
              <Trans>Table</Trans>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="aria-pressed:bg-background aria-pressed:shadow-xs"
              aria-pressed={view === "cards"}
              onClick={() => setView("cards")}
            >
              <LayoutGrid size={14} aria-hidden />
              <Trans>Cards</Trans>
            </Button>
            {board ? (
              <Button
                size="sm"
                variant="ghost"
                className="aria-pressed:bg-background aria-pressed:shadow-xs"
                aria-pressed={view === "board"}
                onClick={() => setView("board")}
              >
                <LayoutGrid size={14} aria-hidden />
                <Trans>Board</Trans>
              </Button>
            ) : null}
          </div>
        </fieldset>
      </div>
      {view === "board" ? (
        <section
          className="flex max-w-full gap-3 overflow-x-auto pb-3"
          aria-label={t`Shortlist board`}
        >
          {[...new Set(rows.map(recordedStage))].map((stage) => {
            const members = rows
              .map((row, index) => ({ row, index }))
              .filter(({ row }) => recordedStage(row) === stage);
            return (
              <section
                key={stage}
                aria-label={stage}
                className="w-64 shrink-0 space-y-2 rounded-lg bg-muted/50 p-2"
              >
                <h3 className="flex items-center justify-between px-1 py-2 text-sm font-medium">
                  {statusText(stage)}
                  <span className="tabular-nums text-muted-foreground">{members.length}</span>
                </h3>
                {members.map(({ row, index }) => (
                  <article key={row.key} className="space-y-3 rounded-lg border bg-card p-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <PersonAvatar
                        name={row.name ?? row.email ?? t`Unnamed candidate`}
                        src={profiles[index]!.assets.photo}
                        size="sm"
                      />
                      <div className="min-w-0 flex-1">{nameButton(row, index)}</div>
                    </div>
                    <p className="line-clamp-2 break-words text-xs text-muted-foreground">
                      {[row.title, profiles[index]!.company].filter(Boolean).join(" · ")}
                    </p>
                    {showQualification ? (
                      <CurrentHardRequirements
                        qualification={row.sourced?.qualification}
                        withHeading
                      />
                    ) : null}
                    {renderActions ? (
                      <div className="flex flex-wrap gap-2">{renderActions(row, index)}</div>
                    ) : null}
                  </article>
                ))}
              </section>
            );
          })}
        </section>
      ) : view === "table" ? (
        <CandidateWindow
          key="table"
          mode="table"
          footer={footer}
          onEndReached={onEndReached}
          tableClassName="w-full table-fixed border-collapse text-left text-sm"
          itemKeys={itemKeys}
          offsets={offsets}
          label={t`Candidate table`}
          header={
            <thead className="sticky top-0 z-20 whitespace-nowrap bg-muted text-xs text-muted-foreground">
              <tr>
                {selection ? (
                  <th scope="col" className="sticky left-0 z-20 w-10 bg-muted px-3 py-2">
                    <Checkbox
                      aria-label={t`Select all on this page`}
                      checked={rows.every((row) => selection.keys.has(row.key))}
                      indeterminate={
                        !rows.every((row) => selection.keys.has(row.key)) &&
                        rows.some((row) => selection.keys.has(row.key))
                      }
                      onCheckedChange={(checked) =>
                        selection.set(checked ? new Set(rows.map((row) => row.key)) : new Set())
                      }
                    />
                  </th>
                ) : null}
                <th
                  scope="col"
                  className={`sticky ${selection ? "left-10" : "left-0"} z-20 w-36 bg-muted px-3 py-2 font-medium @lg/directory:w-44 @5xl/directory:w-56`}
                >
                  <Trans>Name</Trans>
                </th>
                {showFit ? (
                  <th scope="col" className="w-40 whitespace-normal px-3 py-2 font-medium @lg/directory:w-52 @5xl/directory:w-64">
                    <Trans>Role match grade</Trans>
                  </th>
                ) : null}
                {showQualification ? (
                  <th scope="col" className="w-48 whitespace-normal px-3 py-2 font-medium">
                    <Trans>Current hard requirements</Trans>
                  </th>
                ) : null}
                <th scope="col" className="w-40 px-3 py-2 font-medium @5xl/directory:w-52">
                  <Trans>Current role</Trans>
                </th>
                <th scope="col" className="w-40 px-3 py-2 font-medium @5xl/directory:w-44">
                  <Trans>Company</Trans>
                </th>
                {!hiddenColumns.has("industry") ? (
                  <th scope="col" className="w-40 px-3 py-2 font-medium">
                    <Trans>Industry</Trans>
                  </th>
                ) : null}
                {showEducation ? (
                  <th scope="col" className="w-48 px-3 py-2 font-medium">
                    <Trans>Education</Trans>
                  </th>
                ) : null}
                {!hiddenColumns.has("skills") ? (
                  <th scope="col" className="w-48 px-3 py-2 font-medium">
                    <Trans>Skills</Trans>
                  </th>
                ) : null}
                {!hiddenColumns.has("contact") ? (
                  <th scope="col" className="w-48 px-3 py-2 font-medium">
                    <Trans>Contact</Trans>
                  </th>
                ) : null}
                {!hiddenColumns.has("profiles") ? (
                  <th scope="col" className="w-28 px-3 py-2 font-medium">
                    <Trans>Profiles</Trans>
                  </th>
                ) : null}
                {!hiddenColumns.has("location") ? (
                  <th scope="col" className="w-36 px-3 py-2 font-medium">
                    <Trans>Location</Trans>
                  </th>
                ) : null}
                <th scope="col" className="w-32 px-3 py-2 font-medium">
                  <Trans>Status</Trans>
                </th>
                <th scope="col" className="w-28 px-3 py-2 font-medium">
                  <Trans>Outreach</Trans>
                </th>
                <th scope="col" className="w-28 px-3 py-2 font-medium">
                  <Trans>Date added</Trans>
                </th>
                {renderActions ? (
                  <th scope="col" className="w-80 px-3 py-2 font-medium">
                    <Trans>Actions</Trans>
                  </th>
                ) : null}
              </tr>
            </thead>
          }
          renderRow={(index) => {
            const row = rows[index]!;
            const profile = profiles[index]!;
            const name = row.name ?? row.email ?? t`Unnamed candidate`;
            return (
              <tr
                key={row.key}
                data-selected={selectedKey === row.key || undefined}
                className="border-t border-border align-middle hover:bg-muted/40 data-selected:bg-muted"
              >
                {selection ? (
                  <td className="sticky left-0 z-10 bg-background px-3 py-2 in-data-selected:bg-muted">
                    {selectPerson(row, name)}
                  </td>
                ) : null}
                <th
                  scope="row"
                  className={`sticky ${selection ? "left-10" : "left-0"} z-10 bg-background px-3 py-2 font-normal in-data-selected:bg-muted`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <PersonAvatar name={name} src={profile.assets.photo} size="sm" />
                    <div className="min-w-0 flex-1">
                      {nameButton(row, index)}
                      <p className="truncate text-xs text-muted-foreground @3xl/directory:hidden" title={[row.title, profile.company].filter(Boolean).join(" · ")}>
                        {[row.title, profile.company].filter(Boolean).join(" · ")}
                      </p>
                      {hiddenColumns.has("profiles") ? sourceLink(profile, name) : null}
                    </div>
                  </div>
                </th>
                {showFit ? (
                  <td className="px-3 py-2">
                    {hasRoleAssessment(row) ? (
                      <Fit
                        ranking={profile.ranking}
                        sections={profile.sections}
                        compact
                        expandEvidence={expandEvidence}
                        showCriteria={!showQualification}
                      />
                    ) : null}
                  </td>
                ) : null}
                {showQualification ? (
                  <td className="px-3 py-2">
                    <CurrentHardRequirements
                      qualification={row.sourced?.qualification}
                      clamp
                      expanded={expandEvidence}
                      evidence={
                        profile.sections.requirements.length ? (
                          <CriteriaRows criteria={profile.sections.requirements} />
                        ) : undefined
                      }
                    />
                  </td>
                ) : null}
                <td className="truncate px-3 py-2" title={row.title ?? undefined}>
                  {row.title ?? "—"}
                </td>
                <td className="px-3 py-2">
                  <Company profile={profile} title={null} companyOnly />
                </td>
                {!hiddenColumns.has("industry") ? (
                  <td className="px-3 py-2">
                    <IndustryCell industries={personIndustries(row.sourced?.savedProfile)} />
                  </td>
                ) : null}
                {showEducation ? (
                  <td className="px-3 py-2">
                    <Education profile={profile} compact />
                  </td>
                ) : null}
                {!hiddenColumns.has("skills") ? (
                  <td className="px-3 py-2">
                    <SkillsCell skills={personSkills(row.sourced?.savedProfile)} />
                  </td>
                ) : null}
                {!hiddenColumns.has("contact") ? (
                  <td className="px-3 py-2">
                    <ContactCell
                      email={row.email}
                      phone={row.crm?.phone}
                      lookingUpEmail={row.sourced?.contactLookup === "still_looking"}
                      notice={lookupNotice(row.sourced?.contactLookup, row.email)}
                    />
                  </td>
                ) : null}
                {!hiddenColumns.has("profiles") ? (
                  <td className="px-3 py-2">
                    <ProfilesCell
                      name={name}
                      links={personLinks(row.linkedinUrl, row.sourced?.savedProfile)}
                      papers={personPapers(row.sourced?.savedProfile)}
                      honors={personHonors(row.sourced?.savedProfile)}
                    />
                  </td>
                ) : null}
                {!hiddenColumns.has("location") ? (
                  <td
                    className="truncate px-3 py-2 text-xs text-muted-foreground"
                    title={row.location ?? undefined}
                  >
                    {row.location ?? "—"}
                  </td>
                ) : null}
                <td className="px-3 py-2">
                  <Status row={row} />
                </td>
                <td className="px-3 py-2 text-xs">
                  {row.crm?.outreachStatus ? (
                    <Badge variant="outline">{statusText(row.crm.outreachStatus)}</Badge>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="px-3 py-2 whitespace-nowrap text-xs">
                  {row.sourced?.firstDiscoveredAt
                    ? new Date(row.sourced.firstDiscoveredAt).toLocaleDateString()
                    : "—"}
                </td>
                {renderActions ? (
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {renderActions(row, index)}
                    </div>
                  </td>
                ) : null}
              </tr>
            );
          }}
        />
      ) : (
        <CandidateWindow
          key="cards"
          mode="cards"
          cardGridClassName="grid min-w-0 grid-cols-1 gap-3 @xl/directory:grid-cols-2 @5xl/directory:grid-cols-3"
          footer={footer}
          onEndReached={onEndReached}
          itemKeys={itemKeys}
          offsets={offsets}
          label={t`Candidate cards`}
          renderRow={(index) => {
            const row = rows[index]!;
            const profile = profiles[index]!;
            const name = row.name ?? row.email ?? t`Unnamed candidate`;
            return (
              <li
                key={row.key}
                data-selected={selectedKey === row.key || undefined}
                className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-4 data-selected:ring-2 data-selected:ring-ring"
              >
                <div className="flex items-start gap-3 @xl/directory:min-h-28">
                  <div className="relative mb-1 shrink-0">
                    <PersonAvatar name={name} src={profile.assets.photo} />
                    {profile.company ? (
                      <span className="absolute -right-1 -bottom-1 rounded-md border-2 border-card [&>span]:size-6 [&>span]:text-[9px]">
                        <CompanyLogo
                          name={profile.company}
                          src={organizationLogo(profile.company, profile.assets.company)}
                          host={profile.companyHost}
                        />
                      </span>
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1 text-sm">
                    {nameButton(row, index)}
                    <p className="line-clamp-2 break-words text-xs">{row.title ?? "—"}</p>
                    {profile.company ? (
                      <p className="text-xs text-muted-foreground">
                        <OrganizationName
                          name={profile.company}
                          href={organizationLogo(profile.company, profile.assets.companyLink)}
                          host={profile.companyHost}
                        />
                      </p>
                    ) : null}
                    {sourceLink(profile, name)}
                  </div>
                </div>
                {showFit && hasRoleAssessment(row) ? (
                  <div className="mt-3 border-t border-border pt-3">
                    <p className="mb-1 text-xs text-muted-foreground">
                      <Trans>Role match grade</Trans>
                    </p>
                    <Fit ranking={profile.ranking} sections={profile.sections} expandEvidence={expandEvidence} />
                  </div>
                ) : null}
                {showQualification ? (
                  <div className="mt-3">
                    <CurrentHardRequirements
                      qualification={row.sourced?.qualification}
                      clamp
                      withHeading
                    />
                  </div>
                ) : null}
                {row.location ? (
                  <p className="mt-4 flex items-start gap-2 break-words text-xs text-muted-foreground">
                    <MapPin size={13} className="shrink-0" aria-hidden />
                    <span className="min-w-0 break-words">{row.location}</span>
                  </p>
                ) : null}
                {profile.school ? (
                  <div className="mt-4">
                    <Education profile={profile} />
                  </div>
                ) : null}
                <div className="mt-3 flex-1">
                  <Status row={row} />
                </div>
                {renderActions ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
                    {renderActions(row, index)}
                  </div>
                ) : null}
              </li>
            );
          }}
        />
      )}
      {view === "board" ? <CandidateWindowEnd footer={footer} onEndReached={onEndReached} /> : null}
    </div>
  );
}

/** The lookup's doubt about the address a row shows, when the shown address is the looked-up one. */
function lookupNotice(lookup: RecruitingCandidate["contactLookup"], email: string | null | undefined) {
  return typeof lookup === "object" && lookup.address === email ? lookup.notice : undefined;
}
