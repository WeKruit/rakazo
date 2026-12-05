import { recruitingLinkedinPersonKey } from "@rakazo/core";
import type { Actor } from "@rakazo/contracts";
import type { Prisma } from "./client.js";
import type { FoundEmail, SavedContactLookups } from "./recruiting-native-contact-receipts.js";

/** Directory addresses come from the latest nonempty receipt, including a later nondeliverable decision. */
export async function nativeDirectoryContactLookups(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
): Promise<SavedContactLookups> {
  const rows = await tx.$queryRaw<{ url: string; emails: FoundEmail[] }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (f.server_id, f.linkedin_url) f.*
        FROM recruiting_found_email_facts f JOIN mcp_servers s ON s.id=f.server_id
         AND s.revision=f.server_revision AND s.enabled AND s.endpoint='https://mcp.fullenrich.com/mcp'
         AND s."userId"=f.user_id AND s."spaceId"=f.space_id
       WHERE f.user_id=${actor.userId} AND f.space_id=${actor.spaceId}
       ORDER BY f.server_id, f.linkedin_url, f.created_at DESC, f.effect_id DESC, f.ordinal
    )
    SELECT linkedin_url AS url, emails FROM latest
     ORDER BY server_id, created_at DESC, effect_id DESC, ordinal`;
  const emails = new Map<string, FoundEmail[]>();
  for (const row of rows) {
    const key = recruitingLinkedinPersonKey(row.url);
    if (key && !emails.has(key)) emails.set(key, row.emails);
  }
  return { emails, searched: new Map(), jobs: new Map() };
}
