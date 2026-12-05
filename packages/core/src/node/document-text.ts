import { crc32, inflateRawSync } from "node:zlib";
import { ATTACHMENT_MAX_BYTES, DOCX_MIME_TYPE } from "@rakazo/contracts";
import { extractPdfText } from "./pdf-text.js";

/** Office documents and PDFs whose text is extracted on the server before an agent reads it. */
export function isExtractedDocumentMimeType(mimeType: string): boolean {
  return (
    mimeType === "application/pdf" ||
    mimeType === DOCX_MIME_TYPE ||
    isZipMimeType(mimeType)
  );
}

export function isZipMimeType(type: string): boolean {
  return type === "application/zip" || type === "application/x-zip-compressed";
}

export async function extractDocumentText(
  bytes: Uint8Array,
  mimeType: string,
): Promise<string> {
  if (isZipMimeType(mimeType)) return (await extractArchive(bytes)).text;
  if (mimeType === DOCX_MIME_TYPE) return extractDocxText(bytes);
  return extractPdfText(bytes);
}

const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;

function zipDirectory(bytes: Uint8Array) {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = () => new Error("Invalid ZIP directory.");
  if (zip.length > ATTACHMENT_MAX_BYTES)
    throw new Error("Archive exceeds the attachment limit.");
  let end = zip.length - 22;
  for (; end >= Math.max(0, zip.length - 22 - 0xffff); end--) {
    if (
      zip.readUInt32LE(end) === 0x06054b50 &&
      end + 22 + zip.readUInt16LE(end + 20) === zip.length
    )
      break;
  }
  if (
    end < 0 ||
    zip.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + zip.readUInt16LE(end + 20) !== zip.length
  )
    throw fail();
  const count = zip.readUInt16LE(end + 10);
  if (
    zip.readUInt32LE(end + 4) ||
    zip.readUInt16LE(end + 8) !== count ||
    count > 1024
  )
    throw fail();
  const directory = zip.readUInt32LE(end + 16);
  if (directory + zip.readUInt32LE(end + 12) !== end) throw fail();
  let at = directory;
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || zip.readUInt32LE(at) !== 0x02014b50) throw fail();
    const header = at;
    const nameLength = zip.readUInt16LE(at + 28);
    at +=
      46 +
      nameLength +
      zip.readUInt16LE(header + 30) +
      zip.readUInt16LE(header + 32);
    if (at > end) throw fail();
    const nameBytes = zip.subarray(header + 46, header + 46 + nameLength);
    const size = zip.readUInt32LE(header + 24);
    entries.push({
      name: nameBytes.toString("utf8"),
      read(budget: { remaining: number }) {
        if (size > budget.remaining)
          throw new Error("Expanded size limit exceeded.");
        budget.remaining -= size;
        const local = zip.readUInt32LE(header + 42);
        const flags = zip.readUInt16LE(header + 8);
        const method = zip.readUInt16LE(header + 10);
        const compressed = zip.readUInt32LE(header + 20);
        if (flags & 1) throw new Error("Encrypted member.");
        if (
          local + 30 > directory ||
          zip.readUInt32LE(local) !== 0x04034b50 ||
          zip.readUInt16LE(local + 6) !== flags ||
          zip.readUInt16LE(local + 8) !== method
        )
          throw fail();
        const nameEnd = local + 30 + zip.readUInt16LE(local + 26);
        const start = nameEnd + zip.readUInt16LE(local + 28);
        if (
          start + compressed > directory ||
          !nameBytes.equals(zip.subarray(local + 30, nameEnd))
        )
          throw fail();
        const data = zip.subarray(start, start + compressed);
        if (method !== 0 && method !== 8)
          throw new Error("Unsupported ZIP compression.");
        const raw =
          method === 0
            ? data
            : inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
        if (raw.length !== size || crc32(raw) !== zip.readUInt32LE(header + 16))
          throw new Error("Member integrity check failed.");
        return raw;
      },
    });
  }
  if (at !== end) throw fail();
  return entries;
}

export function extractDocxText(bytes: Uint8Array): string {
  return readDocx(bytes, { remaining: MAX_EXPANDED_BYTES });
}

function readDocx(bytes: Uint8Array, budget: { remaining: number }): string {
  const entry = zipDirectory(bytes).find(
    (entry) => entry.name === "word/document.xml",
  );
  if (!entry) throw new Error("Missing Word document text.");
  const text = docxXmlText(entry.read(budget).toString("utf8"));
  if (!text.trim())
    throw new Error("Unable to extract readable text from this document.");
  return text;
}

export async function extractArchive(bytes: Uint8Array) {
  const budget = { remaining: MAX_EXPANDED_BYTES };
  const sections: string[] = [];
  const members: { name: string; offset: number; endOffset: number; readable: boolean }[] = [];
  let offset = 0;
  let readable = 0;
  let textBytes = 0;
  for (const entry of zipDirectory(bytes)) {
    if (entry.name.endsWith("/")) continue;
    const label = JSON.stringify(entry.name);
    const ext = entry.name.toLowerCase().split(".").pop();
    let section: string;
    let memberReadable = false;
    try {
      if (!ext || !["txt", "md", "csv", "tsv", "pdf", "docx"].includes(ext))
        throw new Error("Unsupported file type.");
      const raw = entry.read(budget);
      const text =
        ext === "pdf"
          ? await extractPdfText(raw)
          : ext === "docx"
            ? readDocx(raw, budget)
            : new TextDecoder("utf-8", { fatal: true }).decode(raw);
      if (!text.trim() || text.includes("\0"))
        throw new Error("No readable text.");
      textBytes += Buffer.byteLength(text);
      if (textBytes > MAX_EXPANDED_BYTES)
        throw new Error("Extracted text exceeds the size limit.");
      section = label + "\n" + text;
      memberReadable = true;
      readable++;
    } catch (error) {
      section = label + " (unread): " + (error instanceof Error ? error.message : "Extraction failed.");
    }
    const endOffset = offset + Array.from(section).length;
    members.push({ name: entry.name, offset, endOffset, readable: memberReadable });
    sections.push(section);
    offset = endOffset + 2;
  }
  const result = sections.join("\n\n");
  if (!readable) throw new Error("No readable files in ZIP. " + result);
  return { text: result, members };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function docxXmlText(xml: string): string {
  const out: string[] = [];
  const token = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<\/w:(p|tc|tr)>/g;
  for (const match of xml.matchAll(token)) {
    if (match[1] !== undefined) out.push(decodeXml(match[1]));
    else if (match[2] === "tab" || match[3] === "tc") out.push("\t");
    else out.push("\n");
  }
  return out
    .join("")
    .replace(/\t+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, code: string) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
    const point =
      code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });
}
