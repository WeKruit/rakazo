import { lazyPanel } from "../../components/ErrorBoundary";
import { PreferenceFileEditor, usePreferenceFiles } from "../../components/StandingChoicesSettings";
import { withFeatureMessages } from "../../lib/i18n";
import { RoleIdeals } from "./RoleIdeals";
import { RoleRequirements } from "./RoleRequirements";

const Sources = lazyPanel(() =>
  withFeatureMessages(() => import("./SourceDocuments")).then((m) => m.Sources),
);

import { Trans, useLingui } from "@lingui/react/macro";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "@rakazo/ui-web";
import { RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import type { useRecruitingWorkspace } from "./useRecruitingWorkspace";

const FeedbackHistory = lazyPanel(() =>
  withFeatureMessages(() => import("./CandidateFeedback")).then((m) => m.FeedbackHistory),
);

/** A brief field key written as a label (「工作年限」, "Years of experience"), not an id or a question. */
function isBriefLabel(key: string) {
  return key.length <= 24 && !/[_?？:：]/.test(key);
}

function BriefSection({
  title,
  hint,
  children,
}: {
  title: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">{children}</CardContent>
    </Card>
  );
}

/** Which recruiter settings a group of sections holds for: this role only, or every role. */
function ScopeHeading({ children, detail }: { children: ReactNode; detail?: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2 pt-2">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {children}
      </h3>
      {detail ? (
        <span className="min-w-0 truncate text-xs text-muted-foreground" dir="auto">
          {detail}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The role's job brief: must-haves, nice-to-haves, ideals, role facts, where to search and the
 * client's feedback, then the recruiter's preferences for every role, from the role revision the
 * search and the count read. What the page edits it saves through the same writes the agents use.
 */
export function RecruitingSummary({ model }: { model: ReturnType<typeof useRecruitingWorkspace> }) {
  const { t } = useLingui();
  const {
    threadId,
    readCache,
    readCacheScope,
    refreshSignal,
    summary,
    workspaceSnapshot,
    refresh,
    setRefresh,
    loading,
    failed,
    denyAccess,
    workspace,
    criteria,
    brief,
    briefFieldLabels,
    roleSources,
    onClose,
  } = model;
  const preferenceFiles = usePreferenceFiles();
  if (!summary) return null;
  const facts = brief?.fields.filter((field) => field.value !== null) ?? [];
  const preferences = workspace?.revision.preferences ?? [];
  const saved = () => setRefresh((value) => value + 1);
  const roleFile = preferenceFiles.files?.find(
    (file) => workspace && file.roleId === workspace.role.id,
  );
  const accountFile = preferenceFiles.files?.find((file) => file.groupId === null);
  return (
    <section className="mx-auto w-full max-w-4xl space-y-4" aria-label={t`Job brief`}>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-medium">
            <Trans>Job brief</Trans>
          </h2>
          {workspace ? (
            <p className="truncate text-sm text-muted-foreground" dir="auto">
              {workspace.role.title}
            </p>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Refresh`}
          disabled={loading}
          onClick={saved}
        >
          <RefreshCw size={15} aria-hidden />
        </Button>
        {summary === "brief" ? (
          <Button variant="ghost" size="icon-sm" aria-label={t`Close job brief`} onClick={onClose}>
            <X size={17} aria-hidden />
          </Button>
        ) : null}
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not load recruiting. Refresh to try again.</Trans>
        </p>
      ) : loading && !workspaceSnapshot ? (
        <p role="status" className="text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      ) : workspace ? (
        <>
          <ScopeHeading detail={<Trans>Changes here apply to this role only</Trans>}>
            <Trans>This role</Trans>
          </ScopeHeading>
          <BriefSection
            title={<Trans>Must-haves</Trans>}
            hint={<Trans>Every person counted must meet each one.</Trans>}
          >
            <RoleRequirements
              threadId={threadId}
              roleId={workspace.role.id}
              revision={workspace.revision.revision}
              criteria={criteria}
              priority="hard"
              onSaved={saved}
            />
          </BriefSection>
          <BriefSection
            title={<Trans>Nice-to-haves</Trans>}
            hint={<Trans>Rank people higher; nobody is left out for missing one.</Trans>}
          >
            <RoleRequirements
              threadId={threadId}
              roleId={workspace.role.id}
              revision={workspace.revision.revision}
              criteria={criteria}
              priority="preferred"
              onSaved={saved}
            />
            {preferences.length ? (
              <ul className="list-disc space-y-2 ps-5">
                {preferences.map((preference) => (
                  <li key={preference} className="whitespace-pre-line break-words">
                    {preference}
                  </li>
                ))}
              </ul>
            ) : null}
          </BriefSection>
          <BriefSection
            title={<Trans>Ideal people, companies and industries</Trans>}
            hint={<Trans>Examples the search looks for more of; never a requirement.</Trans>}
          >
            <RoleIdeals
              threadId={threadId}
              roleId={workspace.role.id}
              revision={workspace.revision}
              onSaved={saved}
            />
          </BriefSection>
          {facts.length ? (
            <BriefSection title={<Trans>Role details</Trans>}>
              <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(8rem,auto)_1fr]">
                {facts.map((field) => (
                  <div key={field.key} className="contents">
                    <dt className="text-muted-foreground">
                      {Object.hasOwn(briefFieldLabels, field.key)
                        ? briefFieldLabels[field.key]
                        : isBriefLabel(field.key)
                          ? field.key
                          : null}
                    </dt>
                    <dd className="min-w-0 whitespace-pre-wrap break-words">
                      {field.value}
                      {field.state === "conflict" ? (
                        <Badge variant="outline" className="ms-2">
                          <Trans>Conflicting information</Trans>
                        </Badge>
                      ) : field.state !== "known" ? (
                        <Badge variant="outline" className="ms-2">
                          <Trans>Unknown</Trans>
                        </Badge>
                      ) : null}
                      {field.origin === "inferred" ? (
                        <Badge variant="outline" className="ms-2">
                          <Trans>Assumption</Trans>
                        </Badge>
                      ) : null}
                    </dd>
                  </div>
                ))}
              </dl>
            </BriefSection>
          ) : null}
          {brief?.searchFilters.length ? (
            <BriefSection title={<Trans>Where to search</Trans>}>
              <ul className="space-y-1.5">
                {brief.searchFilters.map((filter) => (
                  <li key={filter.id} className="flex gap-2">
                    <Badge variant="outline" className="shrink-0">
                      {filter.mode === "include" ? (
                        <Trans>Include</Trans>
                      ) : filter.mode === "exclude" ? (
                        <Trans>Exclude</Trans>
                      ) : (
                        <Trans>Prefer</Trans>
                      )}
                    </Badge>
                    <span className="min-w-0 break-words">{filter.statement}</span>
                  </li>
                ))}
              </ul>
            </BriefSection>
          ) : null}
          <BriefSection title={<Trans>Client feedback</Trans>}>
            <FeedbackHistory
              key={workspace.role.id}
              roleId={workspace.role.id}
              refreshSignal={(refreshSignal ?? 0) + refresh}
              readCache={readCache}
              readCacheScope={readCacheScope}
              onAccessError={denyAccess}
              showEmpty
            />
          </BriefSection>
          {roleFile ? (
            <BriefSection title={<Trans>Notes for this role</Trans>}>
              <PreferenceFileEditor file={roleFile} onSaved={preferenceFiles.replace} compact />
            </BriefSection>
          ) : null}
          {roleSources.length ? (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">
                <Trans>Role sources</Trans>
              </summary>
              <Sources
                sourceTarget={{ kind: "role", threadId, roleRevisionId: workspace.revision.id }}
                sources={roleSources}
                showDiagnostics={false}
              />
            </details>
          ) : null}
          {accountFile ? (
            <>
              <ScopeHeading detail={<Trans>Every role follows these</Trans>}>
                <Trans>All your roles</Trans>
              </ScopeHeading>
              <BriefSection title={<Trans>Your preferences</Trans>}>
                <PreferenceFileEditor file={accountFile} onSaved={preferenceFiles.replace} compact />
              </BriefSection>
            </>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          <Trans>No role linked yet. Describe the role in this conversation.</Trans>
        </p>
      )}
    </section>
  );
}
