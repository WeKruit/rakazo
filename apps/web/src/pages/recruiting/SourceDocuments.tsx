import { Trans, useLingui } from "@lingui/react/macro";
import { recruitingCandidateSourceKind } from "@rakazo/contracts";
import type {
  Artifact,
  ListRecruitingCandidatesOutput,
  MemoryDocument,
  MemoryRevision,
  ReadRecruitingSourceInput,
  RecruitingArtifactRef,
  RecruitingAssessmentSourceRef,
  RecruitingCandidate,
  RecruitingSourceRef,
} from "@rakazo/contracts";
import {
  isVendorUrl,
  readRecruitingJsonString,
  validateRecruitingTextSelection,
  verifyRecruitingArtifactBytes,
} from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { ArtifactFileCard, SourceText } from "../../components/ArtifactFileCard";
import { decodeArtifactBase64 } from "../../lib/artifact-open";
import { rpc } from "../../lib/rpc";
import { CrmDetails } from "../recruiting/CandidatePresentation";
import type { SourceContent, SourceReadTarget } from "../recruiting/workspace-types";
import { CandidateReport } from "./CandidatePresentation";
import { useKeyedPages, useKeyedRead } from "./shared";
import { useRoleMatchGrade } from "./useRoleMatchGrade";

export function ArtifactReference({
  reference,
  label,
  source,
  showDiagnostics = false,
  sourceRequest,
}: {
  reference: RecruitingArtifactRef;
  label: string;
  source?: RecruitingSourceRef | RecruitingAssessmentSourceRef;
  showDiagnostics?: boolean;
  sourceRequest?: ReadRecruitingSourceInput;
}) {
  const [open, setOpen] = useState(false);
  const sourceKey = JSON.stringify([reference, source, showDiagnostics, sourceRequest]);
  const currentSource = useRef({ reference, source, sourceRequest });
  currentSource.current = { reference, source, sourceRequest };
  // Opening the source reads it through the shared keyed read; a failure shows as unavailable.
  const read = useKeyedRead<{
    artifact?: Artifact;
    excerpt?: SourceContent;
    unavailable?: boolean;
    failed?: boolean;
  }>(open ? sourceKey : null, async () => {
    const { reference, source, sourceRequest } = currentSource.current;
    if (!showDiagnostics) {
      if (!sourceRequest) return { unavailable: true };
      return { excerpt: await rpc.recruiting.readSource(sourceRequest) };
    }
    const value = await rpc.artifacts.getById({
      artifactId: reference.artifactId,
      includeDiagnostics: showDiagnostics,
    });
    if (value.id !== reference.artifactId) throw new Error("Source Artifact changed");
    const bytes = decodeArtifactBase64(value.contentBase64);
    if (bytes.byteLength !== value.size) throw new Error("Source Artifact size changed");
    await verifyRecruitingArtifactBytes(bytes, reference.sha256);
    let excerpt: Extract<SourceContent, { kind: "text" }> | undefined;
    let unavailable = false;
    if (source?.readState === "read" && source.quote) {
      try {
        const selection = "selection" in source ? source.selection : undefined;
        // ponytail: legacy role sources attest only native text; other strings need a typed path.
        if (
          source.anchor.kind !== "artifact" ||
          selection?.kind === "message_text" ||
          (!selection && source.anchor.locator !== "text")
        )
          throw new Error("Source text unavailable");
        const json = value.mimeType === "application/json" || value.mimeType.endsWith("+json");
        const path =
          selection?.kind === "artifact_json_string"
            ? selection.path
            : !selection && json
              ? ["text"]
              : undefined;
        if (path ? !json : !value.mimeType.startsWith("text/") || json)
          throw new Error("Source text unavailable");
        const text = path
          ? readRecruitingJsonString(bytes, path)
          : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const start = selection?.start ?? text.indexOf(source.quote);
        if (!selection && start < 0) excerpt = { kind: "text", text, start: 0, end: 0 };
        else {
          const end = selection?.end ?? start + source.quote.length;
          validateRecruitingTextSelection(text, start, end, source.quote);
          excerpt = { kind: "text", text, start, end };
        }
      } catch {
        unavailable = true;
      }
    }
    return { artifact: value, excerpt, unavailable };
  });
  const current = read.data ?? (read.failed ? { failed: true } : null);
  const artifact = current?.artifact;
  const target = artifact?.groupId
    ? { groupId: artifact.groupId }
    : artifact?.botId
      ? { botId: artifact.botId }
      : null;
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="py-1">
      <summary className="cursor-pointer text-muted-foreground">{label}</summary>
      {open ? (
        <div className="mt-2 space-y-1">
          {!showDiagnostics ? (
            !current ? (
              <p role="status">
                <Trans>Loading…</Trans>
              </p>
            ) : current.failed ? (
              <p role="alert">
                <Trans>Source unavailable</Trans>
              </p>
            ) : null
          ) : artifact && target ? (
            <ArtifactFileCard
              target={{ ...target, includeDiagnostics: true }}
              artifactId={reference.artifactId}
              name={artifact.name}
              mimeType={artifact.mimeType}
              size={artifact.size}
            />
          ) : current?.failed || artifact ? (
            <p role="alert">
              <Trans>Source unavailable</Trans>
            </p>
          ) : (
            <p role="status">
              <Trans>Loading…</Trans>
            </p>
          )}
          {current?.excerpt?.kind === "report" ? (
            <CandidateReport
              report={current.excerpt.report}
              fromSearch={source?.kind === "provider_report"}
              showDiagnostics={showDiagnostics}
            />
          ) : current?.excerpt?.kind === "text" ? (
            <SourceText
              text={current.excerpt.text}
              start={current.excerpt.start}
              end={current.excerpt.end}
            />
          ) : current?.unavailable ? (
            <p role="alert">
              <Trans>Source unavailable</Trans>
            </p>
          ) : null}
          {showDiagnostics ? (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">
                <Trans>Details</Trans>
              </summary>
              <p className="break-all">{reference.artifactId}</p>
              <p className="break-all">SHA-256 {reference.sha256}</p>
            </details>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}

export function Sources({
  sources,
  showDiagnostics = false,
  sourceTarget,
}: {
  sources: readonly RecruitingSourceRef[];
  showDiagnostics?: boolean;
  sourceTarget?: SourceReadTarget;
}) {
  const { t } = useLingui();
  return (
    <ul className="space-y-2 text-sm">
      {sources.map((source) => {
        return (
          <li key={source.id} className="space-y-1">
            <p className="text-xs text-muted-foreground">
              {showDiagnostics ? (
                <>
                  {source.kind} · {source.readState}
                </>
              ) : (
                <>
                  {source.kind === "provider_report" ? (
                    <Trans>Research findings</Trans>
                  ) : source.kind === "original_material" ? (
                    <Trans>Original source</Trans>
                  ) : source.kind === "candidate_statement" ? (
                    <Trans>Candidate statement</Trans>
                  ) : (
                    <Trans>Recruiter verified</Trans>
                  )}
                  {" · "}
                  {source.readState === "read" ? (
                    <Trans>Reviewed</Trans>
                  ) : source.readState === "unread" ? (
                    <Trans>Not reviewed</Trans>
                  ) : (
                    <Trans>Unavailable</Trans>
                  )}
                </>
              )}
            </p>
            {source.anchor.kind === "message" ? (
              <p>
                <Trans>Message</Trans>
              </p>
            ) : (
              <ArtifactReference
                reference={source.anchor.artifact}
                key={`${source.anchor.artifact.artifactId}:${source.anchor.artifact.sha256}`}
                label={showDiagnostics ? source.anchor.locator : t`Source`}
                source={source}
                showDiagnostics={showDiagnostics}
                sourceRequest={
                  sourceTarget ? { ...sourceTarget, sourceRefId: source.id } : undefined
                }
              />
            )}
            {source.url &&
            (showDiagnostics || source.kind !== "provider_report" || !isVendorUrl(source.url)) ? (
              <a
                href={source.url}
                target="_blank"
                rel="noreferrer"
                className="block break-all underline underline-offset-4"
              >
                {showDiagnostics ? source.url : new URL(source.url).hostname}
              </a>
            ) : null}
            {source.quote && (showDiagnostics || source.anchor.kind === "message") ? (
              <blockquote className="border-s-2 border-border ps-3 whitespace-pre-wrap">
                {source.quote}
              </blockquote>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function MemoryDocumentView({
  document,
  showDiagnostics = false,
}: {
  document: MemoryDocument;
  showDiagnostics?: boolean;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const historyRead = useKeyedRead<MemoryRevision[]>(
    showHistory ? JSON.stringify(["memory-history", document.id]) : null,
    () => rpc.memory.history({ documentId: document.id }),
  );
  const history = historyRead.data ?? null;
  const failed = historyRead.failed;
  return (
    <details className="border-b border-border py-3">
      <summary className="cursor-pointer break-words">
        {document.path}
        <span className="ms-2 text-xs text-muted-foreground">
          {document.scope} · <Trans>Revision {document.revision}</Trans>
        </span>
      </summary>
      <div className="mt-3 space-y-3">
        {showDiagnostics && document.botId ? (
          <p className="text-xs text-muted-foreground">{document.botId}</p>
        ) : null}
        <p className="whitespace-pre-wrap break-words">{document.content}</p>
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={showHistory}
          onClick={() => setShowHistory(!showHistory)}
        >
          <Trans>History</Trans>
        </Button>
        {showHistory ? (
          <div className="space-y-3 border-s border-border ps-3">
            {failed ? (
              <p role="alert">
                <Trans>Could not load history</Trans>
              </p>
            ) : !history ? (
              <p role="status">
                <Trans>Loading…</Trans>
              </p>
            ) : history.length === 0 ? (
              <p className="text-muted-foreground">
                <Trans>No saved history</Trans>
              </p>
            ) : (
              history.map((entry) => (
                <div key={entry.id} className="space-y-1">
                  <p className="text-xs text-muted-foreground">
                    <Trans>Revision {entry.revision}</Trans> · {entry.createdAt}
                  </p>
                  <p className="whitespace-pre-wrap break-words">{entry.content}</p>
                  {showDiagnostics && entry.sourceThreadId ? (
                    <p className="break-all text-xs text-muted-foreground">
                      <Trans>Thread</Trans> · {entry.sourceThreadId}
                    </p>
                  ) : null}
                  {showDiagnostics && entry.sourceRunId ? (
                    <p className="break-all text-xs text-muted-foreground">
                      <Trans>Run</Trans> · {entry.sourceRunId}
                    </p>
                  ) : null}
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>
    </details>
  );
}

export function CandidateSources({
  candidate,
  refreshSignal,
  roleRevisionId,
  onAccessError,
  showDiagnostics = false,
}: {
  candidate: RecruitingCandidate;
  refreshSignal: ListRecruitingCandidatesOutput | null;
  roleRevisionId: string;
  onAccessError: (error: unknown) => void;
  showDiagnostics?: boolean;
}) {
  const { t } = useLingui();
  const { original, label: gradeLabel } = useRoleMatchGrade(candidate.ranking);
  type SourcePage = Awaited<ReturnType<typeof rpc.recruiting.listCandidateSources>>;
  // The first fresh candidate list starts the read; each later one revalidates the loaded source
  // pages in place, and they stay on screen while the candidate list is read again.
  const [refresh, setRefresh] = useState({
    signal: refreshSignal,
    count: 0,
    ready: refreshSignal !== null,
  });
  if (refresh.signal !== refreshSignal)
    setRefresh({
      signal: refreshSignal,
      count: refresh.count + (refreshSignal ? 1 : 0),
      ready: refresh.ready || refreshSignal !== null,
    });
  const sources = useKeyedPages<SourcePage, string>(
    refresh.ready || refreshSignal
      ? JSON.stringify([candidate.roleId, candidate.candidateKey])
      : null,
    (cursor) =>
      rpc.recruiting.listCandidateSources({
        roleId: candidate.roleId,
        candidateKey: candidate.candidateKey,
        limit: 20,
        ...(cursor ? { cursor } : {}),
      }),
    (value) => value.nextCursor,
    {},
    refresh.count,
  );
  const page = sources.pages?.length
    ? {
        items: sources.pages.flatMap((value) => value.items),
        nextCursor: sources.pages.at(-1)!.nextCursor,
      }
    : null;
  const loading = sources.loading || sources.loadingMore;
  const failed = sources.failed || sources.moreFailed;
  // A denial counts once no read follows it: a refresh's trailing read replaces an earlier one.
  const sourceError = (failed && !sources.fetching) || sources.moreFailed ? sources.error : null;
  useEffect(() => {
    if (sourceError) onAccessError(sourceError);
  }, [sourceError, onAccessError]);
  return (
    <section aria-label={t`Saved candidate sources`} className="space-y-3">
      <h4 className="font-medium">
        <Trans>Saved candidate sources</Trans>
      </h4>
      {failed ? (
        <p role="alert">
          <Trans>Could not load candidate sources</Trans>
        </p>
      ) : null}
      {loading ? (
        <p role="status">
          <Trans>Loading…</Trans>
        </p>
      ) : null}
      {page && !page.items.length ? (
        <p className="text-muted-foreground">
          <Trans>No saved discovery sources</Trans>
        </p>
      ) : null}
      {page?.items.map((source, index) => {
        const { crmImports, ...discovery } = source;
        const kind = recruitingCandidateSourceKind(source);
        return (
          <div
            key={`${source.artifactRef.artifactId}:${source.rowIndex}:${source.effectId}`}
            className="space-y-2 border-s border-border ps-3"
          >
            {original?.sourceEffectId === source.effectId ? (
              <p className="text-xs font-medium">
                <Trans>Original source</Trans> · {gradeLabel}
              </p>
            ) : null}
            {showDiagnostics && kind === "import" ? (
              <p className="text-xs font-medium">
                <Trans>Imported list</Trans>
              </p>
            ) : null}
            {source.roleRevisionId !== roleRevisionId ? (
              <p className="text-xs text-muted-foreground">
                <Trans>Saved before latest role update</Trans>
              </p>
            ) : null}
            {showDiagnostics ? (
              <p className="text-xs text-muted-foreground">provider_report · {source.observedAt}</p>
            ) : (
              <details open={index === 0} className="space-y-2">
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  {kind === "search" ? (
                    <Trans>Research round</Trans>
                  ) : kind === "import" ? (
                    <Trans>Imported list</Trans>
                  ) : (
                    <Trans>Research findings</Trans>
                  )}
                  {" · "}
                  <time dateTime={source.observedAt}>
                    {new Date(source.observedAt).toLocaleString(undefined, {
                      timeZone: "America/Los_Angeles",
                      timeZoneName: "short",
                    })}
                  </time>
                </summary>
                {source.report ? (
                  <CandidateReport
                    report={source.report}
                    fromSearch={kind === "search"}
                    showDiagnostics={showDiagnostics}
                    condensed
                  />
                ) : (
                  <p className="text-muted-foreground">
                    <Trans>Source unavailable</Trans>
                  </p>
                )}
              </details>
            )}
            {showDiagnostics ? (
              <details>
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  <Trans>Discovery details</Trans>
                </summary>
                <pre className="whitespace-pre-wrap break-words text-xs">
                  {JSON.stringify(discovery, null, 2)}
                </pre>
                {crmImports.map((sync) => (
                  <CrmDetails
                    key={sync.effectId}
                    sync={sync}
                    target={sync.target}
                    showDiagnostics={showDiagnostics}
                  />
                ))}
              </details>
            ) : (
              crmImports.map((sync) => (
                <CrmDetails key={sync.effectId} sync={sync} target={sync.target} />
              ))
            )}
            {showDiagnostics ? (
              <ArtifactReference
                reference={source.artifactRef}
                label={t`Source Artifact`}
                showDiagnostics
              />
            ) : null}
          </div>
        );
      })}
      {page?.nextCursor ? (
        <Button
          size="sm"
          variant="outline"
          disabled={loading || !refreshSignal}
          onClick={sources.loadMore}
        >
          <Trans>More sources</Trans>
        </Button>
      ) : null}
    </section>
  );
}
