import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { RecruitingResearchToolInput } from "@rakazo/contracts";
import { parseCsv } from "@rakazo/core";
import { extractArchive, isZipMimeType } from "@rakazo/core/node/document-text";
import {
  humanMessageInclude,
  IsolationError,
  isNativeHumanMessage,
  type PrismaClient,
} from "@rakazo/db";
import type { RecruitingTurn } from "../../agent-session/tools/recruiting/turn.js";
import { readActorArtifact, roleArtifactAccess } from "../../artifact-read.js";
import { linkedinPersonKey } from "../candidates/profiles.js";

type Input = Extract<RecruitingResearchToolInput, { operation: "set_exclusion_sources" }>;

export async function exclusionColumn(
  bytes: Uint8Array,
  mime: string,
  source: Input["sources"][number],
) {
  let text: string;
  if (isZipMimeType(mime)) {
    const archive = await extractArchive(bytes);
    const found = archive.members.filter((row) => row.name === source.member);
    const member = found[0];
    if (found.length !== 1 || !member?.readable)
      throw new Error("Choose one readable CSV member by its exact path.");
    const section = Array.from(archive.text).slice(member.offset, member.endOffset).join("");
    text = section.slice(section.indexOf("\n") + 1);
  } else {
    if (source.member) throw new Error("A member path is only valid for a ZIP archive.");
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  const csv = parseCsv(text);
  if (csv.truncated)
    throw new Error("The complete exclusion source exceeds the supported CSV size.");
  const index = csv.header.indexOf(source.linkedinColumn);
  if (index < 0 || csv.header.lastIndexOf(source.linkedinColumn) !== index)
    throw new Error("Choose one unambiguous LinkedIn column from the original CSV.");
  const keys = new Set<string>();
  let missingProfiles = 0;
  for (const row of csv.rows) {
    const key = linkedinPersonKey(row[index]);
    if (key) keys.add(key);
    else missingProfiles++;
  }
  if (!keys.size) throw new Error("The selected column contains no personal LinkedIn profiles.");
  return { candidateKeys: [...keys], rows: csv.rowCount, missingProfiles };
}

export async function registerSearchExclusions(
  prisma: PrismaClient,
  artifacts: ArtifactStore,
  turn: RecruitingTurn,
  input: Input,
) {
  const roleId = turn.thread.activeRecruitingRoleId;
  if (!roleId) throw new IsolationError("Use the role conversation to set its search exclusions.");
  const instruction = await prisma.message.findFirst({
    where: {
      id: input.sourceMessageId,
      threadId: turn.thread.id,
      thread: {
        spaceId: turn.actor.spaceId,
        userId: turn.actor.userId,
        activeRecruitingRoleId: roleId,
      },
    },
    include: humanMessageInclude,
  });
  if (!instruction || !isNativeHumanMessage(instruction))
    throw new IsolationError("Select the original recruiter instruction for this role.");
  const keys = new Set<string>();
  const sources = [];
  const canRead = roleArtifactAccess(prisma, turn.actor, turn.thread);
  for (const source of input.sources) {
    const { row, bytes } = await readActorArtifact({ prisma, artifacts }, turn.actor, {
      artifactId: source.artifactId,
      authorize: (file) => canRead(file, source.artifactId),
    });
    const parsed = await exclusionColumn(bytes, row.mimeType, source);
    for (const key of parsed.candidateKeys) keys.add(key);
    sources.push({
      ...source,
      sha256: row.hash,
      rows: parsed.rows,
      missingProfiles: parsed.missingProfiles,
    });
  }
  return { roleId, sourceMessageId: instruction.id, candidateKeys: [...keys].sort(), sources };
}

export async function roleExclusionSource(
  prisma: PrismaClient,
  owner: { userId: string; spaceId: string },
  roleId: string,
  id?: string,
) {
  const receipts = await prisma.externalEffect.findMany({
    where: {
      ...(id ? { id } : {}),
      spaceId: owner.spaceId,
      kind: "recruiting_research",
      status: "completed",
      request: { path: ["operation"], equals: "set_exclusion_sources" },
      result: { path: ["roleId"], equals: roleId },
      run: {
        userId: owner.userId,
        spaceId: owner.spaceId,
        thread: { activeRecruitingRoleId: roleId },
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 1,
    select: { id: true, result: true },
  });
  const receipt = receipts[0];
  if (!receipt) {
    if (id)
      throw new IsolationError("Missing the exclusion source originally bound to this search.");
    return undefined;
  }
  const result = receipt.result;
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !Array.isArray(result.candidateKeys) ||
    !result.candidateKeys.every((key) => typeof key === "string" && key.startsWith("linkedin:/in/"))
  )
    throw new IsolationError("Invalid stored exclusion identities.");
  return { id: receipt.id, keys: result.candidateKeys as string[] };
}
