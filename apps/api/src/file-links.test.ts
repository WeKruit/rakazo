import { createHash } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { fileLinkKey, mintFileLink } from "@rakazo/adapters";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountFileLinks } from "./file-links.js";

const key = fileLinkKey("deployment-key");
const bytes = Buffer.from("%PDF-1.4 role description");
const hash = createHash("sha256").update(bytes).digest("hex");
const row = {
  id: "art_1",
  spaceId: "space_1",
  userId: "user_1",
  botId: null,
  groupId: "group_1",
  name: "Senior Engineer – JD.pdf",
  mimeType: "application/pdf",
  hash,
  storageKey: "space_1/art_1",
};

function served(found: typeof row | null = row) {
  const findFirst = vi.fn(async ({ where }: { where: Record<string, string> }) =>
    found && where.id === found.id && where.spaceId === found.spaceId && where.hash === found.hash
      ? found
      : null,
  );
  const app = new Hono();
  mountFileLinks(
    app,
    { artifact: { findFirst } } as never,
    {
      get: vi.fn(async () => new Uint8Array(bytes)),
    } as unknown as ArtifactStore,
    key,
  );
  return app;
}
const path = (file: { id: string; spaceId: string; hash: string }, now = Date.now()) =>
  new URL(mintFileLink(file, { key, origin: "https://app.example.test" }, now).url).pathname;

describe("file link downloads", () => {
  it("serves the named file version inline, uncached, sandboxed and unindexed", async () => {
    const response = await served().request(path(row));
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="Senior Engineer _ JD.pdf"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
      "referrer-policy": "no-referrer",
    });
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("answers the same 404 for an expired, forged, deleted or replaced file", async () => {
    const app = served();
    const expired = path(row, Date.now() - 31 * 24 * 60 * 60_000);
    const replaced = path({ ...row, hash: "b".repeat(64) });
    for (const url of [expired, replaced, "/api/files/forged.token"]) {
      const response = await app.request(url);
      expect(response.status).toBe(404);
    }
    expect((await served(null).request(path(row))).status).toBe(404);
  });

  it("limits how often one link is opened", async () => {
    const app = served();
    const url = path(row);
    const statuses = [];
    for (let i = 0; i < 31; i++) statuses.push((await app.request(url)).status);
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});
