import { createHash } from "node:crypto";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchSafeWebBytes } from "../../web/web-ssrf.js";
import { driveFileReference, readConnectedDriveFile } from "./candidate-drive-access.js";

vi.mock("../../web/web-ssrf.js", () => ({ fetchSafeWebBytes: vi.fn() }));

it.each([
  ["https://drive.google.com/file/d/abc-123/view", { fileId: "abc-123" }],
  ["https://drive.google.com/open?id=sheet_4", { fileId: "sheet_4" }],
  ["https://docs.google.com/document/d/cv/edit", { fileId: "cv" }],
  [
    "https://docs.google.com/spreadsheets/u/2/d/contact/edit?resourcekey=key-1",
    { fileId: "contact", resourceKey: "key-1" },
  ],
  ["https://docs.google.com/document/u/guest/d/cv/edit", undefined],
  ["https://drive.google.com/drive/folders/cv", undefined],
  ["https://files.example.test/document/d/cv/edit", undefined],
] as const)("resolves the provider's document reference for %s", (url, expected) => {
  expect(driveFileReference(url)).toEqual(expected);
});

describe("candidate files from the connected Drive account", () => {
  const bytes = Buffer.from([37, 80, 68, 70, 45, 255, 0, 128]);
  const storage = "https://files.example.test/temporary-original";
  const meta = {
    id: "cv",
    name: "resume.pdf",
    mimeType: "application/pdf",
    size: String(bytes.length),
    md5Checksum: createHash("md5").update(bytes).digest("hex"),
    capabilities: { canDownload: true },
  };
  const binary = { url: storage, contentType: meta.mimeType, size: bytes.length };
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    ["resume.pdf", "application/pdf"],
    ["resume.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ])("preserves the exact bytes and original type of %s", async (name, mimeType) => {
    const session = {
      proxyExecute: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, data: { ...meta, name, mimeType } })
        .mockResolvedValueOnce({ status: 200, binaryData: { ...binary, contentType: mimeType } }),
    };
    vi.mocked(fetchSafeWebBytes).mockResolvedValue({
      url: storage,
      body: bytes,
      contentType: mimeType,
    });
    const result = await readConnectedDriveFile(session, meta.id, "shared-key");
    expect(result.copy).toMatchObject({
      name,
      mimeType,
      format: "original_file",
      base64: bytes.toString("base64"),
    });
    expect(session.proxyExecute.mock.calls[1]![0].parameters).toContainEqual({
      in: "query",
      name: "alt",
      value: "media",
    });
    expect(session.proxyExecute.mock.calls[1]![0].parameters).toContainEqual({
      in: "header",
      name: "X-Goog-Drive-Resource-Keys",
      value: "cv/shared-key",
    });
    expect(fetchSafeWebBytes).toHaveBeenCalledWith(
      storage,
      expect.objectContaining({ maxBytes: bytes.length }),
    );
  });

  it("uses an export for Google Docs and preserves a UTF-8 text original byte for byte", async () => {
    const body = "简历\nContact\n";
    const content = Buffer.from(body);
    for (const [mimeType, format] of [
      ["application/vnd.google-apps.document", "document_export"],
      ["text/plain", "original_file"],
    ] as const) {
      const session = {
        proxyExecute: vi
          .fn()
          .mockResolvedValueOnce({
            status: 200,
            data: {
              ...meta,
              name: "CV",
              mimeType,
              size: String(content.length),
              sha256Checksum: createHash("sha256").update(content).digest("hex"),
            },
          })
          .mockResolvedValueOnce({ status: 200, data: body }),
      };
      const result = await readConnectedDriveFile(session, meta.id);
      expect(result.copy).toMatchObject({
        format,
        mimeType: "text/plain",
        base64: content.toString("base64"),
      });
      expect(session.proxyExecute.mock.calls[1]![0].endpoint.endsWith("/export")).toBe(
        format === "document_export",
      );
    }
    expect(fetchSafeWebBytes).not.toHaveBeenCalled();
  });

  it("keeps the link without a saved copy after permission changes, a truncated download or a checksum mismatch", async () => {
    for (const data of [
      { ...meta, capabilities: { canDownload: false } },
      { ...meta, size: String(ATTACHMENT_MAX_BYTES + 1) },
    ]) {
      const session = { proxyExecute: vi.fn().mockResolvedValueOnce({ status: 200, data }) };
      expect((await readConnectedDriveFile(session, meta.id)).copy).toBeNull();
      expect(session.proxyExecute).toHaveBeenCalledTimes(1);
    }
    const afterMeta = (body: object) => ({
      proxyExecute: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, data: meta })
        .mockResolvedValueOnce(body),
    });
    expect((await readConnectedDriveFile(afterMeta({ status: 403 }), meta.id)).copy).toBeNull();
    for (const body of [bytes.subarray(1), Buffer.alloc(bytes.length)]) {
      vi.mocked(fetchSafeWebBytes).mockResolvedValueOnce({
        url: storage,
        body,
        contentType: meta.mimeType,
      });
      expect(
        (await readConnectedDriveFile(afterMeta({ status: 200, binaryData: binary }), meta.id))
          .copy,
      ).toBeNull();
    }
  });
});
