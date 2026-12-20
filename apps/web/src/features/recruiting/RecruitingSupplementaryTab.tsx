import { lazyPanel } from "../../shared/components/ErrorBoundary";
import { withFeatureMessages } from "../../shared/i18n";

import { CandidateCounts } from "./CandidatePresentation";

const ArtifactReference = lazyPanel(() =>
  withFeatureMessages(() => import("./SourceDocuments")).then((m) => m.ArtifactReference),
);
const MemoryDocumentView = lazyPanel(() =>
  withFeatureMessages(() => import("./SourceDocuments")).then((m) => m.MemoryDocumentView),
);
const Sources = lazyPanel(() =>
  withFeatureMessages(() => import("./SourceDocuments")).then((m) => m.Sources),
);

import { Trans, useLingui } from "@lingui/react/macro";
import { TabsContent } from "@rakazo/ui-web";
import type { useRecruitingWorkspace } from "./useRecruitingWorkspace";

const FeedbackHistory = lazyPanel(() =>
  withFeatureMessages(() => import("./CandidateFeedback")).then((m) => m.FeedbackHistory),
);

export function RecruitingSupplementaryTab({
  model,
}: {
  model: ReturnType<typeof useRecruitingWorkspace>;
}) {
  const { t } = useLingui();
  const {
    threadId,
    botId,
    readCache,
    readCacheScope,
    refreshSignal,
    showDiagnostics,
    snapshot,
    feedbackRefresh,
    activeTab,
    candidatePage,
    candidateLoading,
    candidateFailed,
    denyAccess,
    workspace,
    unphrasedBriefFields,
    roleQuestions,
    roleSources,
  } = model;

  return (
    <>
      {activeTab === "dashboard" ? (
        <TabsContent value="dashboard" className="space-y-4">
          {workspace ? <h3 className="font-medium">{workspace.role.title}</h3> : null}
          {candidateFailed ? (
            <p role="alert">
              <Trans>Could not load candidates</Trans>
            </p>
          ) : candidatePage ? (
            <CandidateCounts counts={candidatePage.counts} />
          ) : candidateLoading ? (
            <p role="status">
              <Trans>Loading…</Trans>
            </p>
          ) : null}
          <h3 className="font-medium">
            <Trans>Research history</Trans>
          </h3>
          {snapshot && !snapshot.research.observations.length ? (
            <p className="text-muted-foreground">
              <Trans>No saved research</Trans>
            </p>
          ) : null}
          {snapshot?.research.observations.length ? (
            <ul aria-label={t`Saved research results`} className="space-y-3">
              {snapshot?.research.observations.map((observation) => (
                <li key={observation.effectId} className="space-y-1 border-s border-border ps-3">
                  <p>
                    {observation.rowCount === null ? (
                      <Trans>Saved results</Trans>
                    ) : (
                      <Trans>{observation.rowCount} saved source rows</Trans>
                    )}
                    {" · "}
                    <time dateTime={observation.observedAt}>
                      {new Date(observation.observedAt).toLocaleString(undefined, {
                        timeZone: "America/Los_Angeles",
                        timeZoneName: "short",
                      })}
                    </time>
                  </p>
                  {showDiagnostics ? (
                    <ArtifactReference
                      reference={observation.artifactRef}
                      label={t`Source Artifact`}
                      showDiagnostics
                    />
                  ) : null}
                  {showDiagnostics ? (
                    <details>
                      <summary className="cursor-pointer text-muted-foreground">
                        <Trans>Details</Trans>
                      </summary>
                      <dl className="break-all text-xs">
                        <dt>
                          <Trans>Search task</Trans>
                        </dt>
                        <dd>{observation.providerTaskId}</dd>
                        <dt>
                          <Trans>Run</Trans>
                        </dt>
                        <dd>{observation.runId}</dd>
                        <dt>
                          <Trans>Role revision</Trans>
                        </dt>
                        <dd>{observation.roleRevisionId}</dd>
                      </dl>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </TabsContent>
      ) : null}
      {activeTab === "missing" ? (
        <TabsContent value="missing" className="space-y-5">
          <div className="space-y-2">
            <h3 className="font-medium">
              <Trans>Role definition</Trans>
            </h3>
            {roleQuestions.map((question, index) => (
              <p key={`${index}:${question}`}>{question}</p>
            ))}
            {unphrasedBriefFields.length && workspace ? (
              <>
                <p role="status">
                  <Trans>Role details needing clarification: {unphrasedBriefFields.length}</Trans>
                </p>
                <ul className="space-y-3">
                  {unphrasedBriefFields.map((field) => (
                    <li key={field.key} className="space-y-1">
                      <p>
                        {field.state === "conflict" ? (
                          <Trans>Conflicting information</Trans>
                        ) : field.state === "missing" ? (
                          <Trans>Missing info</Trans>
                        ) : (
                          <Trans>Assumption</Trans>
                        )}
                      </p>
                      {field.value !== null ? (
                        <p className="whitespace-pre-wrap">{field.value}</p>
                      ) : null}
                      {field.sourceRefIds.length ? (
                        <details>
                          <summary className="cursor-pointer text-xs text-muted-foreground">
                            <Trans>Sources</Trans>
                          </summary>
                          <div className="mt-2">
                            <Sources
                              sourceTarget={{
                                kind: "role",
                                threadId,
                                roleRevisionId: workspace.revision.id,
                              }}
                              showDiagnostics={showDiagnostics}
                              sources={roleSources.filter((source) =>
                                field.sourceRefIds.includes(source.id),
                              )}
                            />
                          </div>
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <p className="text-muted-foreground">
                  <Trans>Ask an agent to clarify in chat.</Trans>
                </p>
              </>
            ) : null}
            {snapshot && !roleQuestions.length && !unphrasedBriefFields.length ? (
              <p className="text-muted-foreground">
                <Trans>No saved questions</Trans>
              </p>
            ) : null}
          </div>
        </TabsContent>
      ) : null}
      {activeTab === "memory" ? (
        <TabsContent value="memory" className="space-y-3">
          <div className="text-xs text-muted-foreground">
            <p>{botId ? <Trans>User and bot memory</Trans> : <Trans>User memory</Trans>}</p>
            {!botId ? (
              <p>
                <Trans>Group bot memory is not included</Trans>
              </p>
            ) : null}
          </div>
          {snapshot?.documents.length === 0 ? (
            <p className="text-muted-foreground">
              <Trans>No saved memory in these scopes</Trans>
            </p>
          ) : (
            snapshot?.documents.map((document) => (
              <MemoryDocumentView
                key={`${document.id}:${document.revision}`}
                document={document}
                showDiagnostics={showDiagnostics}
              />
            ))
          )}
        </TabsContent>
      ) : null}
      {activeTab === "activity" ? (
        <TabsContent value="activity" className="space-y-5">
          {workspace ? (
            <FeedbackHistory
              key={workspace.role.id}
              roleId={workspace.role.id}
              refreshSignal={(refreshSignal ?? 0) + feedbackRefresh}
              readCache={readCache}
              readCacheScope={readCacheScope}
              onAccessError={denyAccess}
            />
          ) : null}
          {snapshot ? (
            <p className="text-muted-foreground">
              {snapshot.research.observations.length ? (
                <Trans>Results saved</Trans>
              ) : (
                <Trans>No research activity</Trans>
              )}
            </p>
          ) : null}
        </TabsContent>
      ) : null}
    </>
  );
}
