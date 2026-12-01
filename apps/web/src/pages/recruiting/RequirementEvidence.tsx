import { Trans, useLingui } from "@lingui/react/macro";
import { isVendorUrl } from "@rakazo/core";
import { HighlightText } from "./evidence";
import { type RequirementRow, sourceLabel } from "./profile";

export function RequirementEvidence({
  row,
  keywords = [],
}: {
  row: RequirementRow;
  keywords?: readonly string[];
}) {
  return (
    <div className="space-y-0.5 pb-2 ps-6">
      {row.pendingReason ? <p className="text-muted-foreground">{row.pendingReason}</p> : null}
      {row.text ? (
        <p className="break-words whitespace-pre-wrap text-muted-foreground">
          <HighlightText text={row.text} terms={[...keywords, ...(row.label ? [row.label] : [])]} />
        </p>
      ) : null}
      {row.languageEvidence ? (
        <div>
          <span className="text-xs text-muted-foreground">
            <Trans>Language evidence</Trans>
          </span>
          <blockquote className="border-s-2 ps-2 whitespace-pre-wrap">
            {row.languageEvidence}
          </blockquote>
        </div>
      ) : null}
      <SourceLinks urls={row.sourceUrls} sources={row.sources} />
    </div>
  );
}

export function SourceLinks({
  urls: allUrls,
  sources,
}: {
  urls: readonly string[];
  sources?: readonly { url: string; scope: "person" | "finding" }[];
}) {
  const { t } = useLingui();
  // A provider's own link (its app or file storage) is not a source a recruiter can read.
  const urls = allUrls.filter((url) => !isVendorUrl(url));
  if (!urls.length) return null;
  return (
    <span className="flex flex-wrap gap-x-2 text-xs">
      {urls.map((url) => {
        const scope = sources?.find((s) => s.url === url)?.scope;
        return (
          <a key={url} href={url} target="_blank" rel="noreferrer" className="underline">
            {scope
              ? (scope === "person" ? t`Candidate-level source` : t`Requirement-level source`) +
                " · "
              : null}
            {sourceLabel(url)}
          </a>
        );
      })}
    </span>
  );
}
