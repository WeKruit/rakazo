import { recruitingLinkedinPersonKey } from "./recruiting-playbook.js";

export type RoleCandidateIdentity = {
  key: string;
  crmCandidateId?: string | null;
  crmCandidateIds?: readonly string[];
  linkedinUrl?: string | null;
  email?: string | null;
};

function uniqueIdentities(
  rows: readonly RoleCandidateIdentity[],
  identify: (row: RoleCandidateIdentity) => string | null | undefined,
) {
  const index = new Map<string, RoleCandidateIdentity | null>();
  for (const row of rows) {
    const id = identify(row);
    if (id) index.set(id, index.has(id) ? null : row);
  }
  return index;
}

/** Both sides belong to the same authorized CRM role. Keys in the result are CRM row keys. */
export function matchRoleCandidateIdentities(
  sourced: readonly RoleCandidateIdentity[],
  crm: readonly RoleCandidateIdentity[],
  { complete = true }: { complete?: boolean } = {},
): ReadonlyMap<string, string> {
  const matches = new Map<string, string>();
  const used = new Set<string>();
  const id = (row: RoleCandidateIdentity) => row.crmCandidateId;
  const profile = (row: RoleCandidateIdentity) =>
    recruitingLinkedinPersonKey(row.linkedinUrl ?? "");
  const email = (row: RoleCandidateIdentity) => row.email?.trim().toLowerCase();
  const claims = new Map<string, RoleCandidateIdentity | null>();
  const claimedSources = new Set<string>();
  for (const source of sourced) {
    const ids = new Set(source.crmCandidateIds ?? []);
    if (source.crmCandidateId) ids.add(source.crmCandidateId);
    if (ids.size) claimedSources.add(source.key);
    for (const candidateId of ids) {
      claims.set(candidateId, ids.size === 1 && !claims.has(candidateId) ? source : null);
    }
  }
  const crmIds = uniqueIdentities(crm, id);
  const join = (source: RoleCandidateIdentity, contact: RoleCandidateIdentity) => {
    matches.set(contact.key, source.key);
    used.add(source.key);
  };
  for (const [candidateId, contact] of crmIds) {
    const source = claims.get(candidateId);
    if (source && contact) join(source, contact);
  }
  if (!complete) return matches;
  const sourceProfiles = uniqueIdentities(sourced, profile);
  const sourceEmails = uniqueIdentities(sourced, email);
  for (const identify of [profile, email]) {
    const bySource = identify === profile ? sourceProfiles : sourceEmails;
    for (const [value, contact] of uniqueIdentities(crm, identify)) {
      const source = bySource.get(value);
      if (!contact || !source || matches.has(contact.key) || used.has(source.key)) continue;
      if (
        claimedSources.has(source.key) ||
        (contact.crmCandidateId && claims.has(contact.crmCandidateId))
      )
        continue;
      if (contact.crmCandidateId && !crmIds.get(contact.crmCandidateId)) continue;
      const byProfile = sourceProfiles.get(profile(contact) ?? "");
      const byEmail = sourceEmails.get(email(contact) ?? "");
      if (byProfile === null || (byProfile && byEmail && byProfile.key !== byEmail.key)) continue;
      if (
        identify === email &&
        profile(source) &&
        profile(contact) &&
        profile(source) !== profile(contact)
      )
        continue;
      join(source, contact);
    }
  }
  return matches;
}
