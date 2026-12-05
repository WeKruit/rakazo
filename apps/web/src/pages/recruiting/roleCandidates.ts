import { matchRoleCandidateIdentities } from "@rakazo/core";

/**
 * One candidate list per role: search results and the role's CRM contacts, merged so a
 * person who is both appears once. Pure and display-only; never re-ranks or qualifies anyone.
 */

/** The search's own fit fields as it returned them; null when it returned none. */
export type RoleCandidateFit = {
  score: { label: string; value: string } | null;
  rank: { label: string; value: string } | null;
  tier: { label: string; value: string } | null;
};

export type RoleCandidateEntry<T> = {
  key: string;
  /** Candidate identifier verified by the CRM in this role's active binding. */
  crmCandidateId?: string | null;
  crmCandidateIds?: readonly string[];
  name: string | null;
  title: string | null;
  location: string | null;
  email: string | null;
  linkedinUrl: string | null;
  value: T;
};

export type RoleCandidateRow<A, C> = Omit<RoleCandidateEntry<null>, "value"> & {
  sourced: A | null;
  crm: C | null;
};

/** Same profile identity for any LinkedIn host, scheme, case, trailing slash or query. */
export function linkedinIdentity(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url.trim()}`);
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^(?:[a-z]{2,3}\.|www\.)?linkedin\.com$/, "linkedin.com");
    const path = decodeURIComponent(parsed.pathname).replace(/\/+$/, "").toLowerCase();
    return path ? `${host}${path}` : null;
  } catch {
    return null;
  }
}

const SCORE_LABELS = ["Match score", "Score"];
const RANK_LABELS = ["Updated rank", "Overall rank", "Rank"];
const TIER_LABELS = ["Match tier", "Grade"];

/** Picks the search's score, rank and tier from its report fields, preferring the newest labels. */
export function roleCandidateFit(
  fields: readonly { label: string; value: string | null }[] | undefined,
): RoleCandidateFit | null {
  const pick = (labels: string[]) => {
    for (const label of labels) {
      const field = fields?.find((item) => item.label === label && item.value?.trim());
      if (field) return { label: field.label, value: field.value!.trim() };
    }
    return null;
  };
  const fit = { score: pick(SCORE_LABELS), rank: pick(RANK_LABELS), tier: pick(TIER_LABELS) };
  return fit.score || fit.rank || fit.tier ? fit : null;
}

/** Search rows retain their server order. Attach each CRM record to its verified identity. */
export function mergeRoleCandidates<A, C>({
  sourced,
  crm,
  complete = true,
}: {
  sourced: readonly RoleCandidateEntry<A>[];
  crm: readonly RoleCandidateEntry<C>[];
  complete?: boolean;
}): RoleCandidateRow<A, C>[] {
  const matches = matchRoleCandidateIdentities(sourced, crm, { complete });
  const rows: RoleCandidateRow<A, C>[] = sourced.map(({ value, ...fields }) => ({
    ...fields,
    sourced: value,
    crm: null,
  }));
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const crmOnly: RoleCandidateRow<A, C>[] = [];
  for (const { value, ...fields } of crm) {
    const sourceKey = matches.get(fields.key);
    const match = sourceKey ? byKey.get(sourceKey) : undefined;
    if (match && match.crm === null) {
      match.crm = value;
      match.name ??= fields.name;
      match.title ??= fields.title;
      match.location ??= fields.location;
      match.email ??= fields.email;
      match.linkedinUrl ??= fields.linkedinUrl;
      continue;
    }
    // A second CRM record for the same person stays visible rather than being dropped.
    crmOnly.push({ ...fields, sourced: null, crm: value });
  }
  return [...rows, ...crmOnly];
}

/** A bare UUID, which no person or company is named. */
export function isRecordId(value: string | null | undefined) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value?.trim() ?? "",
  );
}

export function roleCandidateProfilePath(
  groupId: string,
  candidateKey: string,
) {
  return `/app/g/${encodeURIComponent(groupId)}?${new URLSearchParams({ view: "contacts", detail: `contact.sourced:${candidateKey}` })}`;
}
