import type { Actor, EmailNotice, EmailOwner } from "@rakazo/contracts";
import { EMAIL_OWNERS, EmailOwnerSchema } from "@rakazo/contracts";
import {
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  recruitingLinkedinPersonKey,
} from "@rakazo/core";
import { Prisma } from "./client.js";
import type { McpServer } from "./generated/prisma/client.js";
export type ContactSource = 1 | 2 | 3;
export type FoundEmail = {
  address: string;
  type: "work" | "personal";
  /** The source's own delivery check, e.g. DELIVERABLE; null when it gives none. */
  status: string | null;
  /** Set when the person published it on their own saved profile; otherwise a lookup found it. */
  origin?: "profile";
  /** The judge's reading of whose mailbox this is; absent when it was not judged. */
  owner?: EmailOwner;
};
export type { EmailNotice, EmailOwner } from "@rakazo/contracts";

/** Source delivery checks that mean the mailbox exists; any other stated check is a doubt. */
const DELIVERY_SAFE = new Set(["deliverable", "valid", "verified", "safe"]);

/**
 * The one reason, if any, to look twice before sending to an address: the judge read it as
 * someone else's, not clearly tied to the name, or an employer's mailbox, or the source's delivery
 * check did not pass (risky, catch-all). An unchecked address carries no notice of its own.
 */
export function emailNotice(email: Pick<FoundEmail, "owner" | "status">): EmailNotice | null {
  if (email.owner === "someone_else") return "someone_else";
  if (email.owner === "unclear") return "unclear_name";
  if (email.owner === "company") return "company";
  if (email.status && !DELIVERY_SAFE.has(email.status.toLowerCase())) return "risky";
  return null;
}
/** The judge's stored reading of a saved address, and the notice it gives, if any. */
export function savedEmailJudgement(value: Record<string, unknown> | undefined): {
  owner?: EmailOwner;
  notice?: EmailNotice;
} {
  const owner = EmailOwnerSchema.safeParse(value?.owner).data;
  const notice = emailNotice({
    owner,
    status: typeof value?.status === "string" ? value.status : null,
  });
  return { ...(owner ? { owner } : {}), ...(notice ? { notice } : {}) };
}
const NOTICE_RANK: Record<EmailNotice | "none", number> = {
  none: 0,
  risky: 1,
  unclear_name: 2,
  company: 3,
  someone_else: 4,
};
/** Orders a person's addresses: no doubt first, then personal before work, then checked first. */
export function compareFoundEmails(a: FoundEmail, b: FoundEmail) {
  return (
    NOTICE_RANK[emailNotice(a) ?? "none"] - NOTICE_RANK[emailNotice(b) ?? "none"] ||
    Number(b.type === "personal") - Number(a.type === "personal") ||
    Number(Boolean(b.status)) - Number(Boolean(a.status))
  );
}
/** Receipts read per page: each holds a full provider answer, so most callers stop early. */
const RECEIPT_PAGE = 20;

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
  /** Sources that already answered for a person, found or not; never charged again. */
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

/** One person's answer in one lookup, newest first: the projection's row. */
export type ContactLookupRow = { linkedinUrl: string; emails: unknown; lookups: unknown };

/**
 * Folds lookup answers, newest first, into what each person's lookups established: the newest
 * nonempty addresses, every source that searched without finding, and a first-source lookup
 * still running unless a newer answer from that source exists.
 */
export function foldContactLookups(
  rows: Iterable<ContactLookupRow>,
  into: SavedContactLookups = emptyLookups(),
): SavedContactLookups {
  // People whose newest answer already said what the first source did; older ones say less.
  const firstSourceRead = new Set<string>();
  for (const row of rows) {
    const key = recruitingLinkedinPersonKey(row.linkedinUrl.trim().slice(0, 4000));
    if (!key) continue;
    const emails = Array.isArray(row.emails)
      ? (row.emails as FoundEmail[]).map(({ address, type, status, origin, owner }) => ({
          address,
          type,
          status,
          ...(origin === "profile" ? { origin } : {}),
          ...(owner && (EMAIL_OWNERS as readonly string[]).includes(owner) ? { owner } : {}),
        }))
      : [];
    if (emails.length && !into.emails.has(key)) into.emails.set(key, emails);
    for (const lookup of Array.isArray(row.lookups) ? row.lookups : []) {
      const attempt = record(lookup);
      const source =
        attempt?.source === 1 || attempt?.source === 2 || attempt?.source === 3
          ? attempt.source
          : EARLIER_SOURCE_NAMES[String(attempt?.provider)];
      if (!source) continue;
      // A source returns every address it has for a person at once, so one that answered is
      // never asked again for another kind of address.
      if (attempt?.outcome === "not_found" || attempt?.outcome === "found")
        into.searched.set(key, (into.searched.get(key) ?? new Set()).add(source));
      if (source !== 1 || attempt?.detail === "searched before; nothing found") continue;
      if (!firstSourceRead.has(key) && attempt?.outcome === "pending" && nonblank(attempt.job))
        into.jobs.set(key, String(attempt.job));
      firstSourceRead.add(key);
    }
  }
  return into;
}

const PERSON_KEY_PREFIX = "linkedin:/in/";
/** A person key's /in/ handle: decoded and lowercased, as the projection stores person_handle. */
function personHandles(keys: readonly string[]) {
  return [
    ...new Set(
      keys.flatMap((key) =>
        key.startsWith(PERSON_KEY_PREFIX) && key.length > PERSON_KEY_PREFIX.length
          ? [key.slice(PERSON_KEY_PREFIX.length)]
          : [],
      ),
    ),
  ];
}

/**
 * What this account's contact lookups established, read from the lookup projection on enabled
 * contact-lookup connections. `personKeys` reads only those people. `emailsOnly` reads only each
 * person's newest addresses (no sources or running lookups); `addresses` (which implies it)
 * keeps only the people whose newest addresses include one of them. Without a scope, the whole
 * account.
 */
export async function readContactLookups(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  scope: { personKeys?: readonly string[]; addresses?: readonly string[]; emailsOnly?: boolean } = {},
): Promise<SavedContactLookups> {
  const personKeys = scope.personKeys ? [...scope.personKeys] : undefined;
  const handles = personKeys ? personHandles(personKeys) : undefined;
  const addresses = scope.addresses
    ? [...new Set(scope.addresses.map((address) => address.trim().toLowerCase()))]
    : undefined;
  if ((handles && !handles.length) || (addresses && !addresses.length)) return emptyLookups();
  const owned = Prisma.sql`
      FROM recruiting_contact_lookup_facts f JOIN mcp_servers s ON s.id=f.server_id
       AND s.revision=f.server_revision AND s.enabled AND s.endpoint='https://mcp.fullenrich.com/mcp'
       AND s."userId"=f.user_id AND s."spaceId"=f.space_id
     WHERE f.user_id=${actor.userId} AND f.space_id=${actor.spaceId}
       ${handles ? Prisma.sql`AND f.person_handle IN (${Prisma.join(handles)})` : Prisma.empty}`;
  const rows =
    scope.emailsOnly || addresses
      ? // Each person's newest nonempty answer first, then the addresses asked about: an older
        // answer never stands in for a newer one that dropped the address.
        await prisma.$queryRaw<ContactLookupRow[]>`
    SELECT "linkedinUrl", emails, '[]'::jsonb AS lookups FROM (
      SELECT DISTINCT ON (f.person_handle) f.linkedin_url AS "linkedinUrl", f.emails,
             f.created_at, f.effect_id, f.ordinal
      ${owned} AND f.person_handle IS NOT NULL AND f.emails <> '[]'::jsonb
      ORDER BY f.person_handle, f.created_at DESC, f.effect_id DESC, f.ordinal
    ) latest
    ${addresses
      ? Prisma.sql`WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(latest.emails) a
          WHERE lower(trim(a->>'address')) IN (${Prisma.join(addresses)}))`
      : Prisma.empty}
    ORDER BY created_at DESC, effect_id DESC, ordinal`
      : await prisma.$queryRaw<ContactLookupRow[]>`
    SELECT f.linkedin_url AS "linkedinUrl", f.emails, f.lookups ${owned}
     ORDER BY f.created_at DESC, f.effect_id DESC, f.ordinal`;
  const found = foldContactLookups(rows);
  if (!personKeys) return found;
  // A handle can hold more than the key (a longer path); keep only the people asked for.
  const wanted = new Set(personKeys);
  for (const map of [found.emails, found.searched, found.jobs])
    for (const key of map.keys()) if (!wanted.has(key)) map.delete(key);
  return found;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

