/** The Inbox resolves an exact provider message within this role and mailbox thread. */
export function inboxMessagePath(
  role: string,
  mailThread: string,
  mailMessage: string,
) {
  return `/app?${new URLSearchParams({ view: "inbox", role, mailThread, mailMessage })}`;
}
