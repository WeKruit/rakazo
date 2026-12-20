import { createHash } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { messageAttachmentContent } from "./message-attachments.js";

// Noah 12-15: two attached screenshots reached the role agent as text only ("I can't see a screenshot").
describe("messageAttachmentContent", () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const txt = new TextEncoder().encode("Senior engineer, Austin");
  const rows = [
    { id: "a1", name: "shot.png", mimeType: "image/png", bytes: png },
    { id: "a2", name: "jd.txt", mimeType: "text/plain", bytes: txt },
    { id: "a3", name: "x.bin", mimeType: "application/octet-stream", bytes: txt },
  ].map((r) => ({
    ...r,
    storageKey: r.id,
    size: r.bytes.byteLength,
    hash: createHash("sha256").update(r.bytes).digest("hex"),
    botId: null,
    groupId: null,
    runId: null,
  }));
  const prisma = {
    message: {
      findFirst: async () => ({
        blocks: [
          { kind: "text", text: "see these" },
          ...rows.map((r) => ({ kind: r.mimeType.startsWith("image/") ? "image" : "file", artifactId: r.id, name: r.name })),
        ],
      }),
    },
    artifact: { findFirst: async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null },
  };
  const artifacts = { get: async (key: string) => rows.find((r) => r.id === key)!.bytes } as unknown as ArtifactStore;

  it("passes images and readable files as content blocks and states what it cannot pass", async () => {
    const out = await messageAttachmentContent(
      { prisma: prisma as never, artifacts },
      { spaceId: "s", userId: "u" },
      { threadId: "t", messageId: "m" },
    );
    expect(out[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: Buffer.from(png).toString("base64") },
    });
    expect(out[1]).toEqual({
      type: "document",
      title: "jd.txt",
      source: { type: "text", media_type: "text/plain", data: "Senior engineer, Austin" },
    });
    expect(out[2]?.type).toBe("text");
  });

  it("reads nothing for an input without a message", async () => {
    expect(await messageAttachmentContent({ prisma: prisma as never, artifacts }, { spaceId: "s", userId: "u" }, { threadId: "t", messageId: null })).toEqual([]);
  });
});
