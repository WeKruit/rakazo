import type { AttachmentMimeType } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { inferAttachmentMimeType } from "@rakazo/core";
import { HttpStatusError } from "./undici-fetch.js";
import type { ResolveHostname } from "./web-ssrf.js";
import { fetchSafeWebBytes } from "./web-ssrf.js";

/** The Drive file a Google Drive or Docs link names, with its resource key when present. */
export function driveFileReference(link: string) {
  const url = URL.parse(link);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !["drive.google.com", "docs.google.com"].includes(url.hostname)
  )
    return;
  const [, resource, action, value, marker, nestedId] = url.pathname.split("/");
  let id: string | null | undefined;
  if (url.hostname === "drive.google.com") {
    if (url.pathname === "/open") id = url.searchParams.get("id");
    else if (resource === "file" && action === "d") id = value;
  } else if (
    resource &&
    ["document", "spreadsheets", "presentation", "drawings"].includes(resource)
  ) {
    if (action === "d") id = value;
    else if (action === "u" && value && /^\d+$/.test(value) && marker === "d") id = nestedId;
  }
  if (!id || !/^[-\w]{1,256}$/.test(id)) return;
  const key = url.searchParams.get("resourcekey");
  return {
    fileId: id,
    ...(key && /^[-\w]{1,256}$/.test(key) ? { resourceKey: key } : {}),
  };
}

/**
 * Where Google serves a link's file to anyone who has the link, without signing in: a Docs editor
 * file as its text or CSV export, any other Drive file as its original download. A drawing has
 * no text export.
 */
export function publicGoogleFileUrl(link: string) {
  const ref = driveFileReference(link);
  if (!ref) return;
  const url = new URL(link);
  const editor = url.hostname === "docs.google.com" ? url.pathname.split("/")[1] : undefined;
  const key = ref.resourceKey ? `&resourcekey=${ref.resourceKey}` : "";
  const docs = `https://docs.google.com/${editor}/d/${ref.fileId}`;
  switch (editor) {
    case undefined:
      return {
        ref,
        url: `https://drive.usercontent.google.com/download?id=${ref.fileId}&export=download${key}`,
        format: "original_file" as const,
      };
    case "document":
      return {
        ref,
        url: `${docs}/export?format=txt${key}`,
        format: "document_export" as const,
        mimeType: "text/plain" as const,
      };
    case "spreadsheets":
      return {
        ref,
        url: `${docs}/export?format=csv${key}`,
        format: "document_export" as const,
        mimeType: "text/csv" as const,
      };
    case "presentation":
      return {
        ref,
        url: `${docs}/export/txt${key ? `?${key.slice(1)}` : ""}`,
        format: "document_export" as const,
        mimeType: "text/plain" as const,
      };
    default:
      return;
  }
}

export type PublicGoogleFile =
  | {
      status: "download_permitted";
      file: {
        bytes: Uint8Array;
        name: string;
        mimeType: AttachmentMimeType;
        format: "document_export" | "original_file";
      };
    }
  | { status: "access_denied" | "not_found_or_private" | "unverified" };

/** The file name a Content-Disposition header gives, RFC 6266 extended form first. */
function dispositionName(header: string | null | undefined): string | undefined {
  if (!header) return;
  const extended = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header)?.[1];
  if (extended) {
    try {
      return decodeURIComponent(extended.trim());
    } catch {
      // A malformed extended name falls back to the plain one.
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/i.exec(header)?.[1]?.trim();
}

/**
 * Reads a Google Drive or Docs link as anyone with the link can, with no Google account: Google
 * answers a file shared only with named people with a sign-in page, 401 or 403, and one that does
 * not exist (or is private to its owner) with 404.
 */
export async function readPublicGoogleFile(
  link: string,
  options: {
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
    resolveHostname?: ResolveHostname;
  } = {},
): Promise<PublicGoogleFile | undefined> {
  const target = publicGoogleFileUrl(link);
  if (!target) return;
  let page: Awaited<ReturnType<typeof fetchSafeWebBytes>>;
  try {
    page = await fetchSafeWebBytes(target.url, {
      signal: options.signal,
      fetch: options.fetch,
      resolveHostname: options.resolveHostname,
      maxBytes: ATTACHMENT_MAX_BYTES,
      allowedPorts: [443],
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof HttpStatusError) {
      if (error.status === 401 || error.status === 403) return { status: "access_denied" };
      if (error.status === 404) return { status: "not_found_or_private" };
    }
    return { status: "unverified" };
  }
  if (new URL(page.url).hostname === "accounts.google.com") return { status: "access_denied" };
  const served = page.contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  // A sign-in, warning or error page is HTML; no shared file is read as one.
  if (!page.body.byteLength || served === "text/html") return { status: "unverified" };
  const given = dispositionName(page.contentDisposition)?.split(/[\\/]/).pop()?.trim();
  const name =
    given ||
    `${target.ref.fileId}.${target.mimeType === "text/csv" ? "csv" : target.mimeType ? "txt" : "bin"}`;
  const mimeType = target.mimeType ?? inferAttachmentMimeType(name, served);
  if (!mimeType) return { status: "unverified" };
  return {
    status: "download_permitted",
    file: { bytes: page.body, name, mimeType, format: target.format },
  };
}
