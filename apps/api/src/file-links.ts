import { createHash } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { FILE_LINK_PATH, openFileLink } from "@rakazo/adapters";
import { RateWindow } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";

/** Opens per link and per address each minute: a person reading a file, not a crawler. */
const OPENS_PER_MINUTE = 30;

/**
 * A role file sent to a person as a link (adapters file-link.ts): the signed link names one saved
 * file version until it expires, and this serves exactly those bytes with no sign-in. Anything
 * else (bad signature, expired, deleted or replaced file) is the same 404, so a link reveals
 * nothing about files it does not name. Headers follow OWASP's file-download guidance: shown
 * inline, never sniffed, sandboxed, not cached, not indexed, no referrer.
 */
export function mountFileLinks(
  app: Hono,
  prisma: Pick<PrismaClient, "artifact">,
  artifacts: ArtifactStore,
  key: Buffer,
) {
  const window = new RateWindow(OPENS_PER_MINUTE, 60_000);
  app.get(`${FILE_LINK_PATH}:token`, async (c) => {
    const missing = () => c.body("Not found", 404, { "cache-control": "no-store" });
    const token = c.req.param("token");
    const address = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
    if (!window.take(`t:${token}`) || (address && !window.take(`a:${address}`)))
      return c.body("Too many requests", 429, { "cache-control": "no-store", "retry-after": "60" });
    const link = openFileLink(token, key);
    if (!link) return missing();
    const row = await prisma.artifact.findFirst({
      where: { id: link.artifactId, spaceId: link.spaceId, hash: link.hash },
    });
    if (!row) return missing();
    let bytes: Uint8Array;
    try {
      bytes = await artifacts.get(row.storageKey, {
        operationId: `file-link:${row.id}`,
        traceId: `file-link:${row.id}`,
        spaceId: row.spaceId,
        userId: row.userId,
        botId: row.botId ?? row.groupId ?? row.id,
        signal: c.req.raw.signal,
      });
    } catch {
      return missing();
    }
    if (createHash("sha256").update(bytes).digest("hex") !== row.hash) return missing();
    const ascii = row.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return c.body(Buffer.from(bytes), 200, {
      "content-type": row.mimeType,
      "content-length": String(bytes.byteLength),
      "content-disposition": `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
      "referrer-policy": "no-referrer",
    });
  });
}
