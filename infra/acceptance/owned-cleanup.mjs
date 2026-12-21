/** Ids this run created. Cleanup may touch these and nothing discovered by a list diff. */

export function createOwned(owner) {
  const ids = {
    users: [],
    workspaces: [],
    roles: [],
    threads: [],
    runs: [],
    outbound: [],
    groups: [],
    cards: [],
  };
  return {
    owner,
    ids,
    note(kind, id) {
      if (typeof id !== "string" || !id) return;
      if (!ids[kind].includes(id)) ids[kind].push(id);
    },
  };
}

/** Record ids from a successful create response. Failures before an id exists record nothing. */
export function rememberCreated(owned, route, result) {
  if (!result || typeof result !== "object") return;
  if (result.userId) owned.note("users", result.userId);
  if (result.id && route === "deployment/createAccount") owned.note("users", result.id);
  if (result.groupId || (result.id && (route === "groups/create" || route === "recruiting/newRole")))
    owned.note("groups", result.groupId ?? result.id);
  if (result.threadId) owned.note("threads", result.threadId);
  if (result.roleId) owned.note("roles", result.roleId);
  if (result.runId) owned.note("runs", result.runId);
  if (result.messageId && route?.startsWith("threads/")) owned.note("outbound", result.messageId);
}

/**
 * Stop and delete only this owner's recorded ids. A mismatched holder keeps every row and reports.
 */
export async function cleanupOwned(owned, { holder, stopGroup, denyCard } = {}) {
  if (!owned?.owner || holder !== owned.owner)
    return { preserved: true, reason: "ownership unclear", touched: [] };
  const touched = [];
  for (const id of owned.ids.cards) {
    await denyCard?.(id);
    touched.push(["card", id]);
  }
  for (const id of [...owned.ids.groups, ...owned.ids.threads]) {
    await stopGroup?.(id);
    touched.push(["stop", id]);
  }
  return { preserved: false, touched };
}
