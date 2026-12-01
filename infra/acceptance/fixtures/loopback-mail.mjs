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
