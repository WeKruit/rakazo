import { describe, expect, it } from "vitest";
import {
  FILE_LINK_TTL_MS,
  fileLinkKey,
  mintFileLink,
  openFileLink,
  withFileLink,
} from "./file-link.js";

const key = fileLinkKey("deployment-key");
const file = { id: "art_1", spaceId: "space_1", hash: "a".repeat(64) };
const token = (url: string) => new URL(url).pathname.split("/").pop()!;

describe("file links", () => {
  it("opens the file it names until it expires, on the product origin", () => {
    const now = Date.UTC(2026, 11, 11);
    const link = mintFileLink(file, { key, origin: "https://app.example.test" }, now);
    expect(link.url.startsWith("https://app.example.test/api/files/")).toBe(true);
    expect(link.expiresAt).toBe(new Date(now + FILE_LINK_TTL_MS).toISOString());
    expect(openFileLink(token(link.url), key, now + 1000)).toEqual({
      artifactId: "art_1",
      spaceId: "space_1",
      hash: file.hash,
    });
    expect(openFileLink(token(link.url), key, now + FILE_LINK_TTL_MS)).toBeUndefined();
  });

  it("refuses a link signed with another key or changed in any part", () => {
    const now = Date.now();
    const value = token(mintFileLink(file, { key, origin: "https://app.example.test" }, now).url);
    expect(openFileLink(value, fileLinkKey("another-deployment"), now)).toBeUndefined();
    const [body, mac] = value.split(".");
    const other = Buffer.from(
      JSON.stringify({ a: "art_2", s: "space_1", h: file.hash, e: now + 60_000 }),
    ).toString("base64url");
    expect(openFileLink(`${other}.${mac}`, key, now)).toBeUndefined();
    expect(openFileLink(`${body}.${mac}x`, key, now)).toBeUndefined();
    expect(openFileLink(`${body}.${mac}.extra`, key, now)).toBeUndefined();
    expect(openFileLink("not-a-link", key, now)).toBeUndefined();
  });

  it("adds the optional file parameter beside the reply's own", () => {
    const schema = withFileLink({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
    });
    expect(Object.keys(schema.properties as object)).toEqual(["a", "attachmentArtifactId"]);
    expect(schema.required).toEqual(["a"]);
  });
});
