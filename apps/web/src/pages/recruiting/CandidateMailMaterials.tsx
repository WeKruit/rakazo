import { Trans, useLingui } from "@lingui/react/macro";
import type { ListedMailMaterial } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { ArtifactFileCard } from "../../components/ArtifactFileCard";
import { rpc } from "../../lib/rpc";
import { useKeyedRead } from "./shared";

function Material({ item }: { item: ListedMailMaterial }) {
  const { t } = useLingui();
  const label = {
    resume: t`Résumé`,
    portfolio: t`Portfolio`,
    profile: t`Profile link`,
    contact: t`Contact`,
    other: t`Other material`,
  }[item.category];
  const source = item.source;
  return (
    <li className="space-y-1">
      <div className="text-sm font-medium">
        {item.currentResume
          ? t`Current résumé`
          : item.preferredContact
            ? t`Preferred contact`
            : label}
        {item.channel ? ` · ${item.channel}` : ""}
      </div>
      {source.kind === "attachment" ? (
        <ArtifactFileCard
          target={source.target}
          artifactId={source.artifactId}
          name={source.name}
          mimeType={source.mimeType}
          size={source.size}
        />
      ) : source.kind === "removed_attachment" ? (
        <p className="text-sm">
          {source.name} · <Trans>Removed from Files</Trans>
        </p>
      ) : source.kind === "text" ? (
        <p className="whitespace-pre-wrap">{source.text}</p>
      ) : (
        <>
          <a href={source.url} target="_blank" rel="noreferrer" className="break-all underline">
            {source.url}
          </a>
          <p className="text-xs text-muted-foreground">
            {source.driveAccess?.copyRemoved
              ? t`Removed from Files`
              : source.driveAccess?.status === "download_permitted"
                ? source.driveAccess.savedCopy
                  ? t`Connected Drive permitted this saved copy.`
                  : t`Connected Drive permits download. No copy was saved.`
                : source.driveAccess?.status === "metadata_visible"
                  ? t`Connected Drive can see the file’s details.`
                  : source.driveAccess?.status === "access_denied"
                    ? t`Connected Drive was denied access.`
                    : source.driveAccess?.status === "not_found_or_private"
                      ? t`Connected Drive could not find or access this file.`
                      : t`Link access has not been verified.`}
          </p>
          {source.driveAccess?.savedCopy ? (
            <>
              {source.driveAccess.savedCopy.format === "document_export" && (
                <p>
                  <Trans>Google Docs text export</Trans>
                </p>
              )}
              <ArtifactFileCard {...source.driveAccess.savedCopy} />
            </>
          ) : null}
        </>
      )}
      <p className="text-xs text-muted-foreground">
        {item.subject} · {new Date(item.receivedAt).toLocaleDateString()}
      </p>
    </li>
  );
}
export function CandidateMailMaterials({
  roleId,
  candidateKeys,
  existingResume,
  refreshSignal,
}: {
  roleId: string;
  candidateKeys: string[];
  existingResume?: ReactNode;
  refreshSignal?: number;
}) {
  const { t } = useLingui();
  const read = useKeyedRead(
    JSON.stringify(["mail-materials", roleId, candidateKeys, refreshSignal]),
    () => rpc.recruiting.notes.materials({ roleId, candidateKeys }),
  );
  const items = read.data?.items ?? [];
  return (
    <>
      {!items.some((m) => m.currentResume) ? existingResume : null}
      {read.failed ? (
        <p className="text-xs text-muted-foreground">
          <Trans>Could not read the candidate’s submitted materials.</Trans>
        </p>
      ) : null}
      {read.data?.status === "identity_unresolved" && (
        <p className="text-xs text-muted-foreground">
          <Trans>We couldn’t match this profile to one candidate in this role.</Trans>
        </p>
      )}
      {read.data?.status === "no_archived_materials" && (
        <p className="text-xs text-muted-foreground">
          <Trans>No email materials are filed for this candidate in this role.</Trans>
        </p>
      )}
      {items.length ? (
        <section aria-label={t`Candidate-submitted materials`} className="space-y-2">
          <h3 className="font-medium">
            <Trans>Candidate-submitted materials</Trans>
          </h3>
          <ul className="space-y-3">
            {items.map((item, index) => (
              <Material
                key={JSON.stringify([
                  item.inboxId,
                  item.source.kind,
                  item.source.kind === "attachment"
                    ? item.source.artifactId
                    : item.source.kind === "url"
                      ? item.source.url
                      : item.source.kind === "text"
                        ? item.source.text
                        : index,
                  item.category,
                ])}
                item={item}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
