import { Trans, useLingui } from "@lingui/react/macro";
import { hasReadableResumeSource, needsResumeReview, resumeProfileSections, type ListedMailMaterial } from "@rakazo/contracts";
import { useRef, useState, type ReactNode } from "react";
import { Button } from "@rakazo/ui-web";
import type { RecruitingTabProps } from "./shared";
import {
  ArtifactFileBody,
  ArtifactFileCard,
  isPreviewableFile,
  useArtifactFile,
} from "../../components/ArtifactFileCard";
import { rpc } from "../../lib/rpc";
import { useKeyedRead } from "./shared";

function ReadResume({ item, candidateName, conversation, roleId, materialReceiptId }: {
  roleId: string;
  materialReceiptId: string;
  item: ListedMailMaterial;
  candidateName: string;
  conversation: NonNullable<RecruitingTabProps["conversation"]>;
}) {
  const { t } = useLingui();
  const nonce = useRef<string | null>(null);
  const inFlight = useRef(false);
  const [state, setState] = useState<"idle" | "sending" | "requested" | "failed">("idle");
  async function requestRead() {
    if (inFlight.current || state === "requested") return;
    inFlight.current = true;
    setState("sending");
    nonce.current ??= crypto.randomUUID();
    try {
      const text = t`Read this résumé for ${candidateName}. Record all profile details supported by the original and check who the résumé belongs to.`;
      const original = `${item.inboxUrl}#material=${encodeURIComponent(materialReceiptId)}`;
      const source = item.source;
      const ref = source.kind === "url" ? source.url : undefined;
      const attachment = source.kind === "attachment" ? source : source.kind === "url" ? source.driveAccess?.savedCopy : undefined;
      const sameTarget = attachment && ("groupId" in conversation
        ? "groupId" in attachment.target && conversation.groupId === attachment.target.groupId
        : "botId" in attachment.target && conversation.botId === attachment.target.botId);
      const receipt = await rpc.threads.followUp({
        ...conversation, clientNonce: nonce.current,
        text: [text, `[${t`Open original email`}](${original})`, ref].filter(Boolean).join("\n"),
        artifactIds: sameTarget ? [attachment.artifactId] : undefined,
        recruitingContext: {
          contact: { name: candidateName, reference: item.candidateKey },
          materialReview: { action: "review_resume", roleId, candidateKey: item.candidateKey, materialReceiptId },
        },
      });
      setState(receipt.ok ? "requested" : "failed");
    } catch {
      setState("failed");
    } finally {
      inFlight.current = false;
    }
  }
  return <div>
    {state === "requested" ? <p role="status"><Trans>Requested in role chat</Trans></p> : (
      <Button size="sm" variant="outline" disabled={state === "sending"} onClick={() => void requestRead()}>
        <Trans>Read résumé</Trans>
      </Button>
    )}
    {state === "failed" && <p role="alert"><Trans>Could not request the résumé review. Try again.</Trans></p>}
  </div>;
}
function Material({ item, candidateName, conversation, roleId }: { item: ListedMailMaterial } & OriginalContext) {
  const { t } = useLingui();
  const label = {
    resume: t`Résumé`,
    portfolio: t`Portfolio`,
    sharing_permission: t`Permission to share materials`,
    profile: t`Profile link`,
    contact: t`Contact`,
    other: t`Other material`,
  }[item.category];
  const headings = {
    education: t`Education`, experience: t`Experience`, skills: t`Skills`,
    projects: t`Projects`, certifications: t`Certifications`, languages: t`Languages`,
  };
  const sections = item.resumeProfile ? resumeProfileSections(item.resumeProfile) : [];
  const source = item.source;
  const drive = source.kind === "url" ? source.driveAccess : undefined;
  return (
    <div className="space-y-1">
      <div className="text-sm font-medium">
        {item.currentResume
          ? t`Current résumé`
          : item.preferredContact
            ? t`Preferred contact`
            : item.category === "contact" && item.preferredContact === false
              ? t`Reported contact`
              : label}
        {item.channel ? ` · ${item.channel}` : ""}
        {item.sharing?.decision === "withdraw" && <> · <Trans>Sharing withdrawn</Trans></>}
        {item.sharing?.decision === "allow" && <> · <Trans>Sharing permitted</Trans></>}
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
          {drive && (
            <p className="text-xs text-muted-foreground">
              {drive.copyRemoved
                ? t`Removed from Files`
                : drive.status === "download_permitted"
                  ? drive.savedCopy
                    ? t`Connected Drive permitted this saved copy.`
                    : t`Connected Drive permits download. No copy was saved.`
                  : drive.status === "metadata_visible"
                    ? t`Connected Drive can see the file’s details.`
                    : drive.status === "access_denied"
                      ? t`Connected Drive was denied access.`
                      : drive.status === "not_found_or_private"
                        ? t`Connected Drive could not find or access this file.`
                        : t`Link access has not been verified.`}
            </p>
          )}
          {drive?.savedCopy ? (
            <>
              {drive.savedCopy.format === "document_export" && (
                <p>
                  <Trans>Google Docs text export</Trans>
                </p>
              )}
              <ArtifactFileCard {...drive.savedCopy} />
            </>
          ) : null}
        </>
      )}
      {hasReadableResumeSource(item) && needsResumeReview(item.resumeProfile) && conversation && candidateName &&
        roleId && item.materialReceiptId && item.inboxUrl && (
        <ReadResume item={item} candidateName={candidateName} conversation={conversation} roleId={roleId} materialReceiptId={item.materialReceiptId} />
      )}
      {item.category === "resume" && item.resumeProfile && (
        <div className="space-y-2 text-sm">
          {item.resumeProfile.identity === "unconfirmed" && (
            <p className="font-medium"><Trans>Résumé owner unconfirmed</Trans></p>
          )}
          {!needsResumeReview(item.resumeProfile) && sections.length === 0 && (
            <p><Trans>No profile details were recorded from this résumé.</Trans></p>
          )}
          {sections.map((section, index) => (
            <div key={index}>
              <h4 className="font-medium">{section.kind === "other" ? section.heading : headings[section.kind]}</h4>
              <ul className="list-disc space-y-1 ps-5">
                {section.quotes.map((quote, index) => <li key={index}>{quote}</li>)}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
export function useCandidateMailMaterials(
  roleId: string | undefined,
  candidateKeys: string[],
  refreshSignal?: number,
) {
  return useKeyedRead(
    roleId && candidateKeys.length
      ? JSON.stringify(["mail-materials", roleId, candidateKeys])
      : null,
    () => rpc.recruiting.notes.materials({ roleId: roleId!, candidateKeys }),
    {},
    refreshSignal,
  );
}

/** The saved file behind a résumé, when the product holds a copy it can show. */
function resumeFile(item: ListedMailMaterial) {
  const source = item.source;
  const file =
    source.kind === "attachment"
      ? source
      : source.kind === "url" && !source.driveAccess?.copyRemoved
        ? source.driveAccess?.savedCopy
        : undefined;
  return file && isPreviewableFile(file.mimeType) ? file : undefined;
}

function ResumeViewer({ file }: { file: NonNullable<ReturnType<typeof resumeFile>> }) {
  const state = useArtifactFile(file);
  return (
    <div className="h-[70vh] min-h-96 overflow-hidden rounded-lg border bg-card">
      <div className="h-full overflow-y-auto">
        <ArtifactFileBody state={state} name={file.name} mimeType={file.mimeType} />
      </div>
    </div>
  );
}

type OriginalContext = { roleId?: string; candidateName?: string | null; roleTitle?: string | null; conversation?: RecruitingTabProps["conversation"] };

function MaterialList({ items, candidateName, roleTitle, conversation, roleId }: { items: readonly ListedMailMaterial[] } & OriginalContext) {
  const { t } = useLingui();
  const originals = new Map<string, ListedMailMaterial[]>();
  for (const item of items) {
    const key = JSON.stringify([item.sourceId, item.providerMessageId]);
    const group = originals.get(key);
    if (group) group.push(item);
    else originals.set(key, [item]);
  }
  return (
    <ul className="space-y-3">
      {[...originals].map(([key, materials]) => {
        const first = materials[0]!;
        const href = materials.find(item => item.inboxUrl)?.inboxUrl;
        const label = [first.subject || t`Open original email`, candidateName, roleTitle,
          new Date(first.receivedAt).toLocaleString()].filter(Boolean).join(" · ");
        return <li key={key} className="space-y-2">
          {materials.map((item, index) => <Material key={item.materialReceiptId ?? index} item={item} conversation={conversation} candidateName={candidateName} roleId={roleId} />)}
          <p className="break-words text-xs text-muted-foreground">
            {href ? <a className="underline" href={href}>{label}</a> : label}
          </p>
        </li>;
      })}
    </ul>
  );
}

export function CandidateMailContacts({ items, ...context }: { items: readonly ListedMailMaterial[] } & OriginalContext) {
  if (!items.length) return null;
  return (
    <div className="mt-3 space-y-2">
      <h4 className="text-sm font-medium">
        <Trans>From this role’s emails</Trans>
      </h4>
      <MaterialList items={items} {...context} />
    </div>
  );
}

export function CandidateMailMaterials({
  read,
  existingResume,
  contactsShown = false,
  ...context
}: {
  read: ReturnType<typeof useCandidateMailMaterials>;
  existingResume?: ReactNode;
  contactsShown?: boolean;
} & OriginalContext) {
  const { t } = useLingui();
  const items =
    read.data?.items.filter((item) => !contactsShown || item.category !== "contact") ?? [];
  const current = items.find((item) => item.currentResume);
  const file = current && resumeFile(current);
  return (
    <>
      {file ? (
        <ResumeViewer key={JSON.stringify([file.target, file.artifactId])} file={file} />
      ) : null}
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
          <MaterialList items={items} {...context} />
        </section>
      ) : null}
    </>
  );
}
