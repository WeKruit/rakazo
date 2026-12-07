import { createHash } from "node:crypto";
import type { Composio } from "@composio/core";
import type { ArchivedMailMaterial } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import type {
  RecruitingToolDeps,
  RecruitingTurn,
} from "../../agent-session/tools/recruiting/turn.js";
import { safeName } from "../../email-attachments.js";
import { receivedPart, storeReceivedMailFile } from "../../received-mail-file.js";
import { fetchSafeWebBytes } from "../../web/web-ssrf.js";
export const DRIVE_FILE_ACCESS = "native_drive_file_access";
export const driveToolkit = (value: string) =>
  ["googledrive", "google-drive", "google_drive"].includes(value.toLowerCase());
type DriveCheck = NonNullable<
  Extract<ArchivedMailMaterial["source"], { kind: "url" }>["driveAccess"]
>;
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
  return { fileId: id, ...(key && /^[-\w]{1,256}$/.test(key) ? { resourceKey: key } : {}) };
}
export function driveReadResult(status: number, data: unknown, id: string): DriveCheck["status"] {
  const payload = data as {
    id?: unknown;
    trashed?: unknown;
    capabilities?: { canDownload?: unknown };
    error?: { errors?: { reason?: string }[] };
  } | null;
  if (status === 200 && payload?.id === id && payload.trashed !== true)
    return payload.capabilities?.canDownload === true ? "download_permitted" : "metadata_visible";
  if (status === 404) return "not_found_or_private";
  if (
    status === 403 &&
    payload?.error?.errors?.some((x) =>
      [
        "insufficientFilePermissions",
        "appNotAuthorizedToFile",
        "insufficientPermissions",
        "forbidden",
      ].includes(x.reason ?? ""),
    )
  )
    return "access_denied";
  return "unverified";
}
export async function readDriveAccess(
  deps: Pick<RecruitingToolDeps, "prisma" | "artifacts" | "connector">,
  turn: RecruitingTurn,
  material: ArchivedMailMaterial,
  link: string,
): Promise<DriveCheck | undefined> {
  const { connector } = deps,
    context = turn.context;
  const ref = driveFileReference(link);
  if (!ref) return;
  const sources =
    context.connectedConnections?.filter(
      (c) => c.connectorId === "composio" && driveToolkit(c.externalId) && c.providerRef,
    ) ?? [];
  const checkedAt = new Date().toISOString();
  if (!connector || sources.length !== 1) return { status: "unverified", checkedAt };
  const connection = sources[0]!;
  try {
    for await (const event of connector.execute(
      {
        tool: DRIVE_FILE_ACCESS,
        route: {
          connectorId: "composio",
          resourceId: connection.id,
          resourceRevision: connection.providerRef,
          toolName: DRIVE_FILE_ACCESS,
        },
        args: ref,
        executionId: context.operationId,
      },
      context,
    )) {
      if (event.type === "result") {
        const result = event.data as Awaited<ReturnType<typeof readConnectedDriveFile>>;
        const checked: DriveCheck = {
          status: driveReadResult(result.status, result.data, ref.fileId),
          checkedAt,
        };
        if (result.copy && deps.artifacts) {
          const bytes = Buffer.from(result.copy.base64, "base64"),
            hash = createHash("sha256").update(bytes).digest("hex");
          const owner = {
            userId: turn.actor.userId,
            spaceId: turn.actor.spaceId,
            botId: turn.run.botId,
            groupId: turn.thread.groupId,
            runId: turn.run.id,
            sourceId: material.sourceId,
          };
          const original = {
            ...receivedPart(owner, material.providerMessageId, "drive:" + ref.fileId + ":" + hash),
            kind: "drive_copy",
            driveConnectionId: connection.id,
            fileId: ref.fileId,
          };
          const file = await storeReceivedMailFile(
            { prisma: deps.prisma, artifacts: deps.artifacts },
            owner,
            original,
            { name: result.copy.name, mimeType: result.copy.mimeType },
            bytes,
            context.signal,
          );
          if (!file) return { ...checked, copyRemoved: true };
          checked.savedCopy = {
            artifactId: file.id,
            name: file.name,
            mimeType: file.mimeType,
            size: file.size,
            sha256: hash,
            target: turn.thread.groupId
              ? { groupId: turn.thread.groupId }
              : { botId: turn.run.botId },
            format: result.copy.format,
          };
        }
        return checked;
      }
    }
  } catch {
    context.signal.throwIfAborted();
  }
  return { status: "unverified", checkedAt };
}

type DriveSession = Pick<Awaited<ReturnType<Composio["create"]>>, "proxyExecute">;
export async function readConnectedDriveFile(
  session: DriveSession,
  id: string,
  resourceKey?: string,
  signal?: AbortSignal,
) {
  const file = "https://www.googleapis.com/drive/v3/files/" + id;
  const params = resourceKey
    ? [{ in: "header" as const, name: "X-Goog-Drive-Resource-Keys", value: id + "/" + resourceKey }]
    : [];
  const meta = await session.proxyExecute({
    toolkit: "googledrive",
    method: "GET",
    endpoint: file,
    parameters: [
      ...params,
      {
        in: "query",
        name: "fields",
        value: "id,name,mimeType,size,md5Checksum,sha256Checksum,trashed,capabilities(canDownload)",
      },
      { in: "query", name: "supportsAllDrives", value: "true" },
    ],
  });
  const base = { status: meta.status, data: meta.data };
  const metadata = meta.data as {
    name?: string;
    mimeType?: string;
    size?: string;
    md5Checksum?: string;
    sha256Checksum?: string;
  } | null;
  if (driveReadResult(meta.status, meta.data, id) !== "download_permitted" || !metadata?.name)
    return { ...base, copy: null };
  const doc = metadata.mimeType === "application/vnd.google-apps.document";
  const size = Number(metadata.size);
  const digest = metadata.sha256Checksum ?? metadata.md5Checksum;
  const mimeType = doc ? "text/plain" : metadata.mimeType;
  if (
    !mimeType ||
    (!doc && (!Number.isSafeInteger(size) || size < 0 || size > ATTACHMENT_MAX_BYTES || !digest))
  )
    return { ...base, copy: null };
  const name = safeName(metadata.name);
  if (!name) return { ...base, copy: null };
  try {
    const raw = await session.proxyExecute({
      toolkit: "googledrive",
      method: "GET",
      endpoint: doc ? file + "/export" : file,
      parameters: [
        ...params,
        ...(!doc ? [{ in: "query" as const, name: "supportsAllDrives", value: "true" }] : []),
        { in: "query", name: doc ? "mimeType" : "alt", value: doc ? "text/plain" : "media" },
      ],
    });
    if (raw.status !== 200) return { status: raw.status, data: raw.data, copy: null };
    let bytes: Buffer;
    if (raw.binaryData) {
      const { url, size: downloadSize } = raw.binaryData;
      if (
        URL.parse(url)?.protocol !== "https:" ||
        !Number.isSafeInteger(downloadSize) ||
        downloadSize < 0 ||
        downloadSize > ATTACHMENT_MAX_BYTES ||
        (!doc && downloadSize !== size)
      )
        return { ...base, copy: null };
      const file = await fetchSafeWebBytes(url, {
        signal,
        maxBytes: downloadSize,
        allowedPorts: [443],
        maxRedirects: 0,
      });
      if (file.body.byteLength !== downloadSize) return { ...base, copy: null };
      bytes = Buffer.from(file.body);
    } else if (
      typeof raw.data === "string" &&
      Buffer.byteLength(raw.data) <= ATTACHMENT_MAX_BYTES
    ) {
      bytes = Buffer.from(raw.data, "utf8");
    } else {
      return { ...base, copy: null };
    }
    if (
      !doc &&
      (bytes.length !== size ||
        createHash(metadata.sha256Checksum ? "sha256" : "md5")
          .update(bytes)
          .digest("hex") !== digest)
    )
      return { ...base, copy: null };
    return {
      ...base,
      copy: {
        base64: bytes.toString("base64"),
        name: doc ? name + ".txt" : name,
        mimeType,
        format: doc ? ("document_export" as const) : ("original_file" as const),
      },
    };
  } catch {
    signal?.throwIfAborted();
    return { ...base, copy: null };
  }
}
