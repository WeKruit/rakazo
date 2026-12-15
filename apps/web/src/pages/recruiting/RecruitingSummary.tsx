import { lazyPanel } from "../../components/ErrorBoundary";
import { withFeatureMessages } from "../../lib/i18n";

import { CriteriaExpression } from "./CriteriaEditor";
import { RoleIdeals } from "./RoleIdeals";

const Sources = lazyPanel(() =>
  withFeatureMessages(() => import("./SourceDocuments")).then((m) => m.Sources),
);

import { Trans, useLingui } from "@lingui/react/macro";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "@rakazo/ui-web";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import type { useRecruitingWorkspace } from "./useRecruitingWorkspace";

const FeedbackHistory = lazyPanel(() =>
  withFeatureMessages(() => import("./CandidateFeedback")).then((m) => m.FeedbackHistory),
);

/** A brief field key written as a label (「工作年限」, "Years of experience"), not an id or a question. */
function isBriefLabel(key: string) {
  return key.length <= 24 && !/[_?？:：]/.test(key);
}

function BriefSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">{children}</CardContent>
    </Card>
  );
}

/**
 * The role's job brief: must-haves, nice-to-haves, role facts, where to search and the client's
 * feedback, on one page, from the role revision the search and the count read.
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
  } = model;
  if (!summary) return null;
  const mustHaves = criteria.filter((criterion) => criterion.priority === "hard");
  const niceToHaves = criteria.filter((criterion) => criterion.priority !== "hard");
  const facts = brief?.fields.filter((field) => field.value !== null) ?? [];
  const preferences = workspace?.revision.preferences ?? [];
  return (
    <section className="mx-auto w-full max-w-4xl space-y-4" aria-label={t`Job brief`}>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-medium">
            <Trans>Job brief</Trans>
          </h2>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Refresh`}
          disabled={loading}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw size={15} aria-hidden />
        </Button>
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
          <BriefSection title={<Trans>Must-haves</Trans>}>
            {mustHaves.length ? (
              <ol className="list-decimal space-y-2 ps-5">
                {mustHaves.map((criterion) => (
                  <li key={criterion.id}>
                    <CriteriaExpression expression={criterion.expression} />
                    {criterion.confirmationRequired ? (
                      <Badge variant="outline" className="mt-1">
                        <Trans>Counts only once confirmed</Trans>
                      </Badge>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-muted-foreground">
                <Trans>
                  No must-haves saved yet. Tell the role chat what every candidate needs.
                </Trans>
              </p>
            )}
          </BriefSection>
          {niceToHaves.length || preferences.length ? (
            <BriefSection title={<Trans>Nice-to-haves</Trans>}>
              <ul className="list-disc space-y-2 ps-5">
                {niceToHaves.map((criterion) => (
                  <li key={criterion.id}>
                    <CriteriaExpression expression={criterion.expression} />
                  </li>
                ))}
                {preferences.map((preference) => (
                  <li key={preference} className="whitespace-pre-line break-words">
                    {preference}
                  </li>
                ))}
              </ul>
            </BriefSection>
          ) : null}
          <BriefSection title={<Trans>Ideal candidates</Trans>}>
            <RoleIdeals
              threadId={threadId}
              roleId={workspace.role.id}
              revision={workspace.revision}
              onSaved={() => setRefresh((value) => value + 1)}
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
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          <Trans>No role linked yet. Describe the role in this conversation.</Trans>
        </p>
      )}
    </section>
  );
}
