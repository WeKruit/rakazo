import type { ArchivedMailMaterial, ArchiveMailMaterial } from "@rakazo/contracts";
import { IsolationError } from "@rakazo/db"
import { roleMaterialCandidateIdentities } from "@rakazo/domain/candidates";
import type { RecruitingToolDeps, RecruitingTurn } from "@rakazo/agent/tools/recruiting/turn";
import { artifactReadFromTool, roleArtifactAccess } from "../../artifact-read.js";

const normalized = (value: string) => value.normalize("NFKC").replace(/\s+/gu, " ").trim();

/** The role agent identifies the document's owner and selects the evidence. Check every citation
 * against the exact stored version before exposing it in the recruiter's profile. */
export async function verifyResumeProfile(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  roleId: string,
  material: ArchivedMailMaterial,
  input: ArchiveMailMaterial,
) {
  const profile = input.resumeProfile;
  if (!profile) return;
  const source = material.source;
  let text = source.kind === "text" ? source.text : "";
  const file = source.kind === "attachment" ? source : source.kind === "url" ? source.driveAccess?.savedCopy : undefined;
  if (file) {
    if (!deps.artifacts) throw new IsolationError("The original résumé file is unavailable.");
    const read = await artifactReadFromTool(
      { prisma: deps.prisma, artifacts: deps.artifacts }, turn.actor,
      { artifactId: file.artifactId }, roleArtifactAccess(deps.prisma, turn.actor, turn.thread), "complete",
    );
    if (!("text" in read) || !read.text || read.sourceMaterial?.artifact.sha256 !== file.sha256)
      throw new IsolationError("The résumé text could not be verified against its saved version.");
    text = read.text;
  }
  const original = normalized(text);
  if (!original) throw new IsolationError("Read the exact résumé contents before filing profile evidence.");
  const unmatched: string[] = [];
  for (const [index, section] of profile.sections.entries()) {
    const path = `resumeProfile.sections[${index}]`;
    if (section.kind === "other" && !original.includes(normalized(section.heading)))
      unmatched.push(path + ".heading");
    for (const [line, quote] of section.quotes.entries()) {
      if (!original.includes(normalized(quote))) unmatched.push(`${path}.quotes[${line}]`);
    }
  }
  if (unmatched.length)
    throw new IsolationError("Quote the selected original exactly at: " + unmatched.join(", ") + ".");
  if (profile.identity === "matched") {
    const quote = normalized(profile.ownerIdentityQuote ?? "");
    if (!quote || !original.includes(quote))
      throw new IsolationError("Cite the résumé owner's own identifying line exactly as it appears in the document.");
    const normalizedOwner = normalized(input.ownerEmail).toLowerCase();
    const tokens = quote.toLowerCase().split(/[\s<>()\[\],;:]+/u);
    if (!tokens.includes(normalizedOwner)) {
      const key = material.candidateKey;
      const names: Array<string | null | undefined> = [];
      if (key.startsWith("sourced:")) {
        const candidate = await deps.prisma.recruitingCandidate.findFirst({
          where: { roleId, role: { userId: turn.actor.userId, spaceId: turn.actor.spaceId }, candidateKey: key.slice(8) },
          select: { contactName: true, occurrences: {where: {name: {not: null}}, select: {name: true}, take: 1, orderBy: [{pageId: "asc"}, {rowIndex: "asc"}]} },
        });
        names.push(candidate?.contactName, candidate?.occurrences[0]?.name);
      } else {
        const identities = await roleMaterialCandidateIdentities(deps.prisma, turn.actor, roleId);
        names.push(identities.crm.get(key)?.name);
      }
      const document = " " + quote.toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ") + " ";
      if (!names.some(name => {
        const words = name && normalized(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
        return words && document.includes(" " + words + " ");
      })) throw new IsolationError("The résumé does not identify this role candidate. File it as identity unconfirmed.");
    }
  }
  material.resumeProfile = profile;
}
