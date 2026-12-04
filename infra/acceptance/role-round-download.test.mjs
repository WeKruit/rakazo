import assert from "node:assert/strict";
import { test } from "node:test";
import { publishedRoundFile } from "./role-round-download.mjs";

const file = {
  kind: "file",
  artifactId: "file-3",
  mimeType: "text/csv",
  name: "candidates-round-3.csv",
};
const names = { kind: "text", text: "New candidate" };
const messages = [
  { id: "early-progress", role: "bot", blocks: [names] },
  { id: "formal-round", role: "bot", blocks: [names, file] },
  { id: "final-summary", role: "bot", blocks: [names] },
];
const receipt = {
  roleId: "hiring-role",
  round: 3,
  requestId: "new-request",
  shownToRecruiter: {
    roleId: "hiring-role",
    messageId: "formal-round",
    artifactId: "file-3",
  },
};
const input = {
  messages,
  receipt,
  roleId: "hiring-role",
  round: 3,
  requestId: "new-request",
};
test("selects the registered round amid earlier progress and later summaries mentioning the same person", () => {
  assert.equal(publishedRoundFile(input).message.id, "formal-round");
});
test("another message's attachment or another request cannot prove delivery", () => {
  assert.throws(() => publishedRoundFile({ ...input, requestId: "unrelated" }));
  assert.throws(() => publishedRoundFile({ ...input, messages: [messages[0], messages[2]] }));
  assert.throws(() =>
    publishedRoundFile({
      ...input,
      receipt: {
        ...receipt,
        shownToRecruiter: {
          ...receipt.shownToRecruiter,
          messageId: "early-progress",
        },
      },
    }),
  );
});

test("an unobserved download fails while the authenticated original and its hash are archived", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { verifyPublishedRoundDownload } = await import("./role-round-download.mjs");
  const directory = await mkdtemp(join(tmpdir(), "round-download-"));
  const bytes = Buffer.from("Name\nCandidate\n");
  const fakeLocator = {
    last() {
      return this;
    },
    locator() {
      return this;
    },
    getByText() {
      return this;
    },
    getByRole() {
      return this;
    },
    async waitFor() {},
    async scrollIntoViewIfNeeded() {},
    async click() {},
    async getAttribute() {
      return "Preview candidates-round-3.csv";
    },
  };
  try {
    const args = {
      ...input,
      directory,
      groupId: "role-chat",
      expectedNames: [],
      messages: [{ ...messages[1], blocks: [names, { ...file, size: bytes.length }] }],
      page: {
        locator: () => fakeLocator,
        getByRole: () => fakeLocator,
        screenshot: async () => {},
        keyboard: { press: async () => {} },
        waitForEvent: async () => {
          throw new Error("missing browser download");
        },
      },
      rpc: async () => ({
        id: file.artifactId,
        groupId: "role-chat",
        name: file.name,
        size: bytes.length,
        contentBase64: bytes.toString("base64"),
      }),
    };
    await assert.rejects(verifyPublishedRoundDownload(args), /missing browser download/);
    assert.deepEqual(await readFile(join(directory, "native-artifact.csv")), bytes);
    const record = JSON.parse(await readFile(join(directory, "round-download.json"), "utf8"));
    assert.equal(record.downloadVerified, false);
    assert.equal(record.browserSha256, null);
    assert.match(record.nativeSha256, /^[0-9a-f]{64}$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
