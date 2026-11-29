/** Operations of the recruiting tools that read or show and change nothing. */
const READ_OPERATIONS = new Set([
  "read",
  "status",
  "rows",
  "list",
  "sources",
  "resolve",
  "round",
  "replies",
  "roles",
  "presence",
  "memberships",
  "candidates",
  "important",
  "candidateDetails",
  "roleCampaigns",
  "mail",
  "roleMail",
  "sequenceStats",
  "unassignedSequences",
  "campaigns",
  "campaignLeads",
]);

/** Tool operations that only read, by their leading verb. */
const READ_ACTION =
  /^(?:native_[a-z]+_)?(?:(?:get|list|search|read|fetch|lookup|query|count|describe|retrieve|preview)(?:_|$)|whoami$|me$)/;

/** A call's operation, read from a catalog call's nested arguments too. */
export function toolOperation(args: Record<string, unknown>): string | undefined {
  const nested = args.arguments;
  const operation =
    args.operation ??
    (nested && typeof nested === "object"
      ? (nested as Record<string, unknown>).operation
      : undefined);
  return typeof operation === "string" ? operation : undefined;
}

/** A call that only reads: a recruiting read operation or a get/list/search tool by name. */
export function readsOnly(name: string, args: Record<string, unknown>): boolean {
  const operation = toolOperation(args);
  if (name.startsWith("recruiting_"))
    return operation !== undefined && READ_OPERATIONS.has(operation);
  return READ_ACTION.test((name.split("__").at(-1) ?? name).toLowerCase());
}
