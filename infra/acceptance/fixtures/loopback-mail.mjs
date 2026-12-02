const mailDomain = "branch-mail.example.test";

export function isIsolatedAddress(address) {
  return typeof address === "string" && /^[^\s@,;<>]+@branch-mail\.example\.test$/i.test(address);
}

export function loopbackMailOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
    throw new Error("The mail acceptance fixture requires an IPv4 loopback origin.");
  return url.origin;
}

export function checkMailConsent(value, origin, owner) {
  const url = new URL(value);
  if (url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth" ||
      url.username || url.password || url.searchParams.get("redirect_uri") !== `${loopbackMailOrigin(origin)}/mcp/oauth/callback` ||
      (owner !== undefined && !isIsolatedAddress(owner)))
    throw new Error(`Local mail consent requires its registered callback and a ${mailDomain} identity.`);
}

export function checkMailHarness({ webOrigin, liveHosts, candidateInbox, crm }) {
  loopbackMailOrigin(webOrigin);
  if (liveHosts?.trim() || !candidateInbox || crm)
    throw new Error("The mail acceptance fixture requires an isolated inbox and exclusively emulated connectors.");
}

export function loopbackBrowserRequest(requestUrl, origin) {
  return new URL(requestUrl).origin === loopbackMailOrigin(origin);
}

/** Only the selected recipient and complete addressed draft can advance the synthetic send play. */
export function matchesConnectedDraft(card, drafts, recipient) {
  if (!isIsolatedAddress(recipient) || card.recipients.length !== 1 || card.recipients[0] !== recipient || drafts?.length !== 1) return false;
  const [draft] = drafts;
  if (draft.to?.length !== 1 || draft.to[0] !== recipient || !draft.subject || !draft.body) return false;
  const beforeBody = card.text.slice(0, -draft.body.length).trimEnd();
  return card.text.endsWith(`\n\n${draft.body}`) &&
    (beforeBody.endsWith(`：${draft.subject}`) || beforeBody.endsWith(`: ${draft.subject}`));
}
