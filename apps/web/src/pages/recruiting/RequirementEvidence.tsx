import { Trans, useLingui } from "@lingui/react/macro";
import { isVendorUrl } from "@rakazo/core";
import { HighlightText } from "./evidence";
import { type RequirementRow, sourceLabel } from "./profile";

export function RequirementEvidence({
  row,
  keywords = [],
  quoted,
}: {
  row: RequirementRow;
  keywords?: readonly string[];
  /** Whether a passage is word for word in the person's saved profile. */
  quoted?: (passage: string) => boolean;
}) {
  const terms = [...keywords, ...(row.label ? [row.label] : [])];
  return (
    <div className="space-y-0.5 pb-2 ps-6">
      {row.pendingReason ? <p className="text-muted-foreground">{row.pendingReason}</p> : null}
      {row.text && quoted?.(row.text) ? (
        <figure>
          <blockquote className="break-words border-s-2 border-success ps-2 whitespace-pre-wrap">
            {row.text.split(";").map((part, index) => (
              <span key={index} className="block">
                “<HighlightText text={part.trim()} terms={terms} />”
              </span>
            ))}
          </blockquote>
          <figcaption className="text-xs text-muted-foreground">
            <Trans>Their own words, from their profile</Trans>
          </figcaption>
        </figure>
      ) : row.text ? (
        <p className="break-words whitespace-pre-wrap text-muted-foreground">
          <HighlightText text={row.text} terms={terms} />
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
