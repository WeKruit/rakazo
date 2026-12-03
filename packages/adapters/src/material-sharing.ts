import { ArchivedMailMaterialSchema, type ArchivedMailMaterial } from "@rakazo/contracts";
import { extractLinksFromText } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { InstantlyActivationDisplay } from "./instantly-native-writes.js";
import { MATERIAL_EFFECT } from "./candidate-mail-materials.js";

type Receipt = { id: string; material: ArchivedMailMaterial; ownerEmail?: string };
type Draft = {
  recipients: string[];
  body: string;
  attachmentArtifactId?: string;
  attachmentHash?: string;
};

/** Material content and recipients of the specific outgoing messages on the approved card. */
export function reviewedMaterialDrafts(
  result: unknown,
  recipients: string[],
  args: Record<string, unknown>,
): Draft[] {
  const shown = result as {
    instantlyActivationShown?: InstantlyActivationDisplay;
    mailReplyApproval?: { body: string; subject: string };
    gmailAttachment?: { hash: string };
  } | null;
  const campaign = shown?.instantlyActivationShown;
  if (campaign)
    return campaign.recipients.map((person) => ({
      recipients: [person.email],
      body: [
        person.firstEmail ?? campaign.firstEmail,
        ...(person.followUps ?? campaign.followUps ?? []),
      ]
        .map((email) => (email ? [email.subject, email.body].join("\n") : ""))
        .join("\n"),
    }));
  const mail = shown?.mailReplyApproval ?? args;
  if (!recipients.length || typeof mail.body !== "string") return [];
  return [
    {
      recipients,
      body: [mail.subject, mail.body].join("\n"),
      attachmentArtifactId:
        typeof args.attachmentArtifactId === "string" ? args.attachmentArtifactId : undefined,
      attachmentHash: shown?.gmailAttachment?.hash,
    },
  ];
}

/** Match originals (including Drive copies) against the actual reviewed content. */
function includesOriginal(draft: Draft, item: ArchivedMailMaterial) {
  const source = item.source;
  const file =
    source.kind === "attachment"
      ? source
      : source.kind === "url"
        ? source.driveAccess?.savedCopy
        : undefined;
  if (
    file &&
    (file.artifactId === draft.attachmentArtifactId || file.sha256 === draft.attachmentHash)
  )
    return true;
  return source.kind === "url"
    ? extractLinksFromText(draft.body).includes(source.url)
    : source.kind === "text" && draft.body.includes(source.text);
}

export function sharingRefusal(draft: Draft, materials: Receipt[], statements: Receipt[]) {
  for (const { id, material, ownerEmail } of materials) {
    if (!includesOriginal(draft, material)) continue;
    for (const recipient of draft.recipients) {
      if (recipient.toLowerCase() === ownerEmail?.toLowerCase()) continue;
      const applicable = statements
        .filter(({ material: s }) => {
          if (s.candidateKey !== material.candidateKey) return false;
          const p = s.sharing;
          if (!p) return true;
          if (
            p.recipients &&
            !p.recipients.some((e) => e.toLowerCase() === recipient.toLowerCase())
          )
            return false;
          return "category" in p.target
            ? p.target.category === material.category
            : p.target.materialReceiptId === id;
        })
        .sort((a, b) => Date.parse(b.material.receivedAt) - Date.parse(a.material.receivedAt));
      if (!applicable.length) continue;
      const latest = applicable[0]!.material.receivedAt;
      for (const { material: s } of applicable.filter((r) => r.material.receivedAt === latest)) {
        if (!s.sharing)
          return "Review the candidate’s original sharing instructions for this material before sending.";
        if (s.sharing.decision === "withdraw")
          return "The candidate withdrew permission to share this material for this role. Nothing was sent.";
      }
    }
  }
}

export async function roleMaterialSharingRefusal(
  prisma: PrismaClient,
  actor: { spaceId: string; userId: string },
  threadId: string,
  drafts: Draft[],
) {
  if (!drafts.length) return;
  const scope = {
    spaceId: actor.spaceId,
    kind: MATERIAL_EFFECT,
    status: "completed" as const,
    run: { userId: actor.userId, threadId },
  };
  const parse = (row: { id: string; result: unknown; request: unknown }): Receipt[] => {
    const material = ArchivedMailMaterialSchema.safeParse(row.result).data;
    const ownerEmail = (row.request as { ownerEmail?: string } | null)?.ownerEmail;
    return material ? [{ id: row.id, material, ownerEmail }] : [];
  };
  const rows = (
    await prisma.externalEffect.findMany({
      where: { ...scope, result: { path: ["category"], equals: "sharing_permission" } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, result: true, request: true },
    })
  ).flatMap(parse);
  const seen = new Set<string>();
  const statements = rows.filter(({ material }) => {
    const key = JSON.stringify([material.inboxId, material.candidateKey, material.source]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!statements.length) return;
  const keys = [...new Set(statements.map((s) => s.material.candidateKey))];
  const materials = (
    await prisma.externalEffect.findMany({
      where: {
        ...scope,
        OR: keys.map((key) => ({ result: { path: ["candidateKey"], equals: key } })),
      },
      select: { id: true, result: true, request: true },
    })
  )
    .flatMap(parse)
    .filter((r) => r.material.category !== "sharing_permission");
  for (const draft of drafts) {
    const refusal = sharingRefusal(draft, materials, statements);
    if (refusal) return refusal;
  }
}
