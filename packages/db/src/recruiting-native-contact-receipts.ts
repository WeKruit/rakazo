import type { Actor } from "@rakazo/contracts";
import {
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  recruitingLinkedinPersonKey,
} from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { Prisma } from "./client.js";
import type { McpServer } from "./generated/prisma/client.js";
export type ContactSource = 1 | 2 | 3;
export type FoundEmail = {
  address: string;
  type: "work" | "personal";
  /** The source's own delivery check, e.g. DELIVERABLE; null when it gives none. */
  status: string | null;
};
/** Receipts read per page: each holds a full provider answer, so most callers stop early. */
const RECEIPT_PAGE = 20;
/** Contact lookup receipts are small (a few KB each) and every one is read. */
const LOOKUP_RECEIPT_PAGE = 500;

/**
 * This person's native creation receipts on one connection, newest first, read one page at a
 * time so a caller that finds what it needs in the newest receipts never loads the whole history.
 *
 * The literal resource paths match the receipt indexes. On an actor-scoped scan, rejecting
 * absent paths early also avoids inspecting the typed route fields of unrelated effects.
 */
export async function* nativeMcpCreationReceipts(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  server: Pick<McpServer, "id" | "revision">,
  toolName: string,
  scope: { threadId?: string; since?: Date; pageSize?: number } = {},
): AsyncGenerator<{ args: Record<string, unknown>; result: unknown }> {
  const pageSize = scope.pageSize ?? RECEIPT_PAGE;
  const routeIs = (path: "direct" | "catalog") => {
    const at = (field: string) =>
      Prisma.raw(`e."request" #> '{${path === "direct" ? "2,route" : "3"},${field}}'`);
    const text = (field: string) =>
      Prisma.raw(`e."request" #>> '{${path === "direct" ? "2,route" : "3"},${field}}'`);
    return Prisma.sql`(${text("resourceId")} IS NOT NULL AND ${text("resourceId")} = ${server.id} AND ${text("toolName")} = ${toolName}
      AND ${at("connectorId")} = '"mcp"'::jsonb AND ${at("resourceId")} = to_jsonb(${server.id}::text)
      AND ${at("toolName")} = to_jsonb(${toolName}::text)
      AND ${at("resourceRevision")} = to_jsonb(${server.revision}::int))`;
  };
  // ponytail: inspect only native creation receipts, never full saved candidate outputs.
  let before: { createdAt: Date; id: string } | undefined;
  for (;;) {
    const page = await prisma.$queryRaw<
      Array<{ id: string; createdAt: Date; request: unknown; result: unknown }>
    >(Prisma.sql`
      SELECT e."id", e."createdAt", e."request", e."result"
      FROM "external_effects" e JOIN "runs" r ON r."id" = e."runId"
      WHERE e."spaceId" = ${actor.spaceId} AND e."status" = 'completed'
        AND r."spaceId" = ${actor.spaceId} AND r."userId" = ${actor.userId}
        ${scope.threadId ? Prisma.sql`AND r."threadId" = ${scope.threadId}` : Prisma.empty}
        ${scope.since ? Prisma.sql`AND e."createdAt" >= ${scope.since}` : Prisma.empty}
        ${before ? Prisma.sql`AND (e."createdAt", e."id") < (${before.createdAt}, ${before.id})` : Prisma.empty}
        ${toolName === "native_find_emails"
          ? Prisma.sql`AND usage_catalog_route(e.request)->>'toolName' = 'native_find_emails'`
          : Prisma.empty}
        AND (${routeIs("direct")} OR ${routeIs("catalog")})
      ORDER BY e."createdAt" DESC, e."id" DESC
      LIMIT ${pageSize}`);
    for (const effect of page) {
      const direct = boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool");
      const catalog = catalogApprovalDetails(effect.request, "__rakazoCatalogTool");
      const route = direct?.route ?? catalog?.route;
      const requestArgs = direct?.args ?? record(catalog?.args.arguments);
      if (
        route?.connectorId !== "mcp" ||
        route.resourceId !== server.id ||
        route.resourceRevision !== server.revision ||
        route.toolName !== toolName ||
        !requestArgs ||
        // The executor appends the resolved route only after the catalog id or display name
        // resolved to this exact tool, so the route, not the model-chosen id, is authoritative.
        (!direct &&
          (!catalog?.route ||
            !["connectors_execute_tool", "mcp_execute_tool"].includes(catalog.toolName)))
      )
        continue;
      yield {
        args: requestArgs,
        result: record(effect.result)?.providerResult ?? effect.result,
      };
    }
    if (page.length < pageSize) return;
    const last = page[page.length - 1]!;
    before = { createdAt: last.createdAt, id: last.id };
  }
}

/** What this account's earlier contact lookups did, by LinkedIn key. */
export type SavedContactLookups = {
  /** Emails already found. */
  emails: Map<string, FoundEmail[]>;
  /** Sources that already searched for a person and found nothing; never charged again. */
  searched: Map<string, Set<ContactSource>>;
  /** Lookups still running when their call ended, read again instead of paid again. */
  jobs: Map<string, string>;
};
const emptyLookups = (): SavedContactLookups => ({
  emails: new Map(),
  searched: new Map(),
  jobs: new Map(),
});
/** Receipts written before results named sources by place named them by supplier. */
const EARLIER_SOURCE_NAMES: Record<string, ContactSource> = {
  fullenrich: 1,
  contactout: 2,
  leadmagic: 3,
};

/** What this account's earlier contact lookups on this connection found, by LinkedIn key. */
export async function savedContactLookups(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  server: Pick<McpServer, "id" | "revision">,
  toolName: string,
  into: SavedContactLookups = emptyLookups(),
): Promise<SavedContactLookups> {
  // People whose newest receipt already said what the first source did; older ones say less.
  const firstSourceRead = new Set<string>();
  // Every receipt is read, so read them in few pages: each page scans the effects table.
  for await (const receipt of nativeMcpCreationReceipts(prisma, actor, server, toolName, {
    pageSize: LOOKUP_RECEIPT_PAGE,
  })) {
    const people = mcpObject(receipt.result)?.people;
    for (const person of Array.isArray(people) ? people : []) {
      const entry = record(person);
      const profile = record(entry?.linkedin_url)?.value ?? entry?.linkedin_url;
      const key =
        typeof profile === "string"
          ? recruitingLinkedinPersonKey(profile.trim().slice(0, 4000))
          : null;
      if (!key) continue;
      const emails = Array.isArray(entry?.emails)
        ? (entry.emails as FoundEmail[]).map(({ address, type, status }) => ({
            address,
            type,
            status,
          }))
        : [];
      if (emails.length && !into.emails.has(key)) into.emails.set(key, emails);
      for (const lookup of Array.isArray(entry?.lookups) ? entry.lookups : []) {
        const attempt = record(lookup);
        const source =
          attempt?.source === 1 || attempt?.source === 2 || attempt?.source === 3
            ? attempt.source
            : EARLIER_SOURCE_NAMES[String(attempt?.provider)];
        if (!source) continue;
        if (attempt?.outcome === "not_found")
          into.searched.set(key, (into.searched.get(key) ?? new Set()).add(source));
        if (source !== 1 || attempt?.detail === "searched before; nothing found") continue;
        if (!firstSourceRead.has(key) && attempt?.outcome === "pending" && nonblank(attempt.job))
          into.jobs.set(key, String(attempt.job));
        firstSourceRead.add(key);
      }
    }
  }
  return into;
}

/** Completed contact-tool receipts, keyed by the stable LinkedIn identity on the native result. */
export async function nativeContactLookupReceipts(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw" | "mcpServer">,
  actor: Pick<Actor, "userId" | "spaceId">,
) {
  const servers = await prisma.mcpServer.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      enabled: true,
      endpoint: "https://mcp.fullenrich.com/mcp",
    },
    select: { id: true, revision: true },
  });
  const saved = emptyLookups();
  for (const server of servers)
    await savedContactLookups(prisma, actor, server, "native_find_emails", saved);
  return saved;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export { nativeDirectoryContactLookups } from "./recruiting-directory-lookups.js";
