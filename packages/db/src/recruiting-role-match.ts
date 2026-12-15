import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * Which of a recruiter's open roles a search finds: one condition shared by the search box
 * (Cmd-K) and Kruit's role read, so a role is found the same way everywhere.
 *
 * A job link finds the role whose sources hold it: a page the role read (its source reference
 * url) or the recruiter's original message that carried the link. Anything else finds roles
 * whose title or source links contain every searched term, in any order.
 */
export type RecruitingRoleSearch = { kind: "link" | "terms"; patterns: string[] };

const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** A pasted link, with or without its scheme; tracking parameters and the fragment are dropped. */
function jobLink(needle: string): URL | undefined {
  if (needle.includes(" ") || !needle.includes(".") || !needle.includes("/")) return undefined;
  for (const text of [needle, `https://${needle}`]) {
    try {
      const url = new URL(text);
      if ((url.protocol === "https:" || url.protocol === "http:") && url.hostname.includes("."))
        return url;
    } catch {}
  }
  return undefined;
}

export function recruitingRoleSearch(q: string): RecruitingRoleSearch | undefined {
  const needle = q.trim();
  if (!needle) return undefined;
  const link = jobLink(needle);
  if (link) {
    const host = link.hostname.startsWith("www.") ? link.hostname.slice(4) : link.hostname;
    let path = link.pathname;
    while (path.endsWith("/")) path = path.slice(0, -1);
    const params = link.search
      .slice(1)
      .split("&")
      .filter((pair) => pair && !pair.toLowerCase().startsWith("utm_"));
    return {
      kind: "link",
      patterns: [`%${literal(host + path)}%`, ...params.map((pair) => `%${literal(pair)}%`)],
    };
  }
  return {
    kind: "terms",
    patterns: needle
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8)
      .map((term) => `%${literal(term)}%`),
  };
}

/** True for the role `r` (a recruiting_roles alias of the caller's own, already fenced rows). */
export function recruitingRoleMatches(search: RecruitingRoleSearch, actor: Actor): Prisma.Sql {
  const patterns = Prisma.sql`ARRAY[${Prisma.join(search.patterns)}]::text[]`;
  const sourceLinks = Prisma.sql`EXISTS (
    SELECT 1 FROM recruiting_role_revisions rv
    CROSS JOIN LATERAL jsonb_array_elements(rv."sourceRefs") ref
    WHERE rv."roleId"=r.id AND ref->>'url' ILIKE ALL (${patterns}))`;
  if (search.kind === "terms")
    return Prisma.sql`(r.title ILIKE ALL (${patterns}) OR ${sourceLinks})`;
  return Prisma.sql`(${sourceLinks} OR EXISTS (
    SELECT 1 FROM recruiting_role_revisions rv
    CROSS JOIN LATERAL jsonb_array_elements(rv."sourceRefs") ref
    JOIN messages m ON m.id=ref->'anchor'->>'messageId'
    JOIN threads mt ON mt.id=m."threadId"
      AND mt."userId"=${actor.userId} AND mt."spaceId"=${actor.spaceId}
    WHERE rv."roleId"=r.id AND ref->'anchor'->>'kind'='message'
      AND m.blocks::text ILIKE ALL (${patterns})))`;
}

/** The recruiter's open roles a search finds, ordered by title; for Kruit's role read. */
export async function findRecruitingRoleIds(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Actor,
  q: string,
  limit = 20,
): Promise<string[]> {
  const search = recruitingRoleSearch(q);
  if (!search) return [];
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT r.id FROM recruiting_roles r
    WHERE r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL
      AND ${recruitingRoleMatches(search, actor)}
    ORDER BY r.title, r.id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}
