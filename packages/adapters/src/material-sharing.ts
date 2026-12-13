import { ArchivedMailMaterialSchema, type ArchivedMailMaterial, type ListedMailMaterial } from "@rakazo/contracts";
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
    fileLink?: { artifactId: string; hash: string };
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
  // A calendar invitation's text reaches every guest, like an email body (create_event, update_event).
  const invite = [args.summary, args.description, args.location].filter((v) => typeof v === "string");
  if (invite.length && !shown?.mailReplyApproval && typeof args.body !== "string") {
    const guests = Array.isArray(args.attendees)
      ? (args.attendees as { email?: unknown; organizer?: unknown; self?: unknown }[])
          .filter((guest) => typeof guest?.email === "string" && !guest.organizer && !guest.self)
          .map((guest) => guest.email as string)
      : recipients;
    return guests.length ? [{ recipients: guests, body: invite.join("\n") }] : [];
  }
  const mail = shown?.mailReplyApproval ?? args;
  if (!recipients.length || typeof mail.body !== "string") return [];
  return [
    {
      recipients,
      body: [mail.subject, mail.body].join("\n"),
      attachmentArtifactId:
        typeof args.attachmentArtifactId === "string"
          ? args.attachmentArtifactId
          : shown?.fileLink?.artifactId,
      attachmentHash: shown?.gmailAttachment?.hash ?? shown?.fileLink?.hash,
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

/** The candidate's verified permission excerpt can identify the link even when no
 * separate material receipt has been filed. Never scan the rest of the email. */
function linksInPermission(material: Pick<ListedMailMaterial, "sharing" | "source">) {
  return material.sharing && material.source.kind === "text"
    ? extractLinksFromText(material.source.text)
    : [];
}

function coversOriginal(
  permission: NonNullable<ArchivedMailMaterial["sharing"]>,
  id: string | undefined,
  category: ArchivedMailMaterial["category"],
) {
  return "category" in permission.target
    ? permission.target.category === category
    : permission.target.materialReceiptId === id;
}

/** Report the filed originals covered by each decision, using the outgoing review's matching rule. */
export function sharingEvidence(items: ListedMailMaterial[]) {
  return items.flatMap((statement) => {
    const permission = statement.sharing;
    if (!permission) return [];
    const originals = items.filter((item) => item.category !== "sharing_permission" &&
      item.candidateKey === statement.candidateKey && coversOriginal(permission, item.materialReceiptId, item.category));
    return [{ permissionReceiptId: statement.materialReceiptId, decision: permission.decision,
      receivedAt: statement.receivedAt, target: permission.target, recipients: permission.recipients,
      referencedUrls: linksInPermission(statement),
      matchingOriginalReceiptIds: originals.map((item) => item.materialReceiptId),
    }];
  });
}

function blockedMaterial(draft: Draft, materials: Receipt[], statements: Receipt[]) {
  const referenced = statements.flatMap(({ material, ownerEmail }) => {
    const target = material.sharing?.target;
    if (!target || !("category" in target)) return [];
    return linksInPermission(material).flatMap((url) => {
      if (materials.some((row) =>
        row.material.candidateKey === material.candidateKey && row.material.category === target.category &&
        row.material.source.kind === "url" && row.material.source.url === url)) return [];
      return [{ id: undefined, ownerEmail, material: {
        ...material, category: target.category, source: { kind: "url" as const, url },
      } }];
    });
  });
  for (const { id, material, ownerEmail } of [...materials, ...referenced]) {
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
          return coversOriginal(p, id, material.category);
        })
        .sort((a, b) => Date.parse(b.material.receivedAt) - Date.parse(a.material.receivedAt));
      if (!applicable.length) continue;
      const latest = applicable[0]!.material.receivedAt;
      for (const statement of applicable.filter((r) => r.material.receivedAt === latest)) {
        if (!statement.material.sharing || statement.material.sharing.decision === "withdraw") {
          const withdrawn = statement.material.sharing?.decision === "withdraw";
          return {
            withdrawn, recipient, statement,
            reason: withdrawn
              ? "The candidate withdrew permission to share this material for this role. Nothing was sent."
              : "Review the candidate’s original sharing instructions for this material before sending.",
          };
        }
      }
    }
  }
}

export function sharingRefusal(draft: Draft, materials: Receipt[], statements: Receipt[]) {
  return blockedMaterial(draft, materials, statements)?.reason;
}

/** A contact the candidate gave for one purpose (filed with preferredContact false) stays between
 * them and the recruiter: its exact address in text to anyone else is refused. */
export function limitedContactShare(draft: Draft, contacts: Receipt[]) {
  for (const row of contacts) {
    const { material, ownerEmail } = row;
    if (material.category !== "contact" || material.preferredContact !== false || !material.address) continue;
    if (!draft.body.includes(material.address)) continue;
    const recipient = draft.recipients.find((email) => email.toLowerCase() !== ownerEmail?.toLowerCase());
    if (recipient)
      return {
        withdrawn: false, limited: true, recipient, statement: row,
        reason: `The candidate gave ${material.address} for one purpose only; it is in text going to ${recipient}. Nothing was sent.`,
      };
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
  const contacts = (
    await prisma.externalEffect.findMany({
      where: { ...scope, AND: [
        { result: { path: ["category"], equals: "contact" } },
        { result: { path: ["preferredContact"], equals: false } },
      ] },
      select: { id: true, result: true, request: true },
    })
  ).flatMap(parse);
  for (const draft of drafts) {
    const limited = limitedContactShare(draft, contacts);
    if (limited) return limited;
  }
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
    const refusal = blockedMaterial(draft, materials, statements);
    if (refusal) return refusal;
  }
}
