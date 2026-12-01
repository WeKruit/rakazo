import type {
  Actor,
  ArchivedMailMaterial,
  ArchiveMailMaterial,
  ListCandidateMaterialsResult,
} from "@rakazo/contracts";
import { ArchivedMailMaterialSchema, RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import { extractLinksFromText } from "@rakazo/core";
import {
  IsolationError,
  type PrismaClient,
  readRoleMailContactAliases,
  roleMaterialCandidateIdentities,
} from "@rakazo/db";
import addressparser from "nodemailer/lib/addressparser";
import { roleMayReadCandidateMail } from "./candidate-mail-arrival.js";
import { readCandidateRecords } from "./candidate-record.js";

export const MATERIAL_EFFECT = "recruiting_mail_material";
const received = RecruitingCorrespondenceSchema.shape.emails.element;
type Original = Pick<ArchiveMailMaterial, "sourceId" | "providerMessageId">;
const owner = (actor: Actor) => ({ userId: actor.userId, spaceId: actor.spaceId });
export async function materialMail(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
  original: Original,
) {
  const rows = await prisma.recruitingInboxMessage.findMany({
    where: {
      ...owner(actor),
      roleId,
      sourceId: original.sourceId,
      direction: "received",
      sourceKind: "observed",
      email: { path: ["providerMessageId"], equals: original.providerMessageId },
    },
    select: { id: true, email: true, observedAt: true },
  });
  if (rows.length !== 1)
    throw new IsolationError(
      "This role has no unique observed original for that message. Resolve its role before filing.",
    );
  const row = rows[0]!;
  const mail = received.parse(row.email);
  if (
    mail.imported ||
    mail.direction !== "received" ||
    !mail.sender ||
    !mail.eaccount ||
    !(await roleMayReadCandidateMail(prisma, actor, roleId, mail))
  )
    throw new IsolationError("The original incoming message does not belong to this role.");
  return { id: row.id, mail, observedAt: row.observedAt };
}

export async function verifyMailMaterial(
  prisma: PrismaClient,
  actor: Actor,
  scope: { roleId: string; threadId: string; groupId: string | null; botId: string },
  input: ArchiveMailMaterial,
): Promise<ArchivedMailMaterial> {
  const { mail, id, observedAt } = await materialMail(prisma, actor, scope.roleId, input);
  if (mail.snippet && (input.source.kind !== "attachment" || input.ownerQuote))
    throw new IsolationError("Read the full original email before filing a body reference.");
  const email = input.ownerEmail.toLowerCase();
  const sender = addressparser(mail.sender ?? "")[0]?.address?.toLowerCase();
  if (sender !== email) {
    const quote = input.ownerQuote;
    const quotedAddresses = quote?.match(/[\w.!#$%&'*+/=?^_`{|}~-]+@[\w.-]+\.[\w-]+/gu) ?? [];
    if (
      !quote ||
      !mail.body.includes(quote) ||
      !quotedAddresses.some((x) => x.toLowerCase() === email)
    )
      throw new IsolationError(
        "The original must identify the referred owner by their saved address. Ask when ownership is unclear.",
      );
  }
  const person = (
    await readCandidateRecords(prisma, actor, {
      roleId: scope.roleId,
      threadId: scope.threadId,
      emails: [email],
    })
  ).get(email);
  const candidateKey = person?.candidateKey
    ? `sourced:${person.candidateKey}`
    : person?.crm?.candidateId
      ? `crm:${person.crm.candidateId}`
      : null;
  if (!candidateKey || person?.identityAmbiguous)
    throw new IsolationError("The owner is not uniquely identified among this role’s candidates.");
  let source: ArchivedMailMaterial["source"];
  if (input.source.kind === "attachment") {
    const file = await prisma.artifact.findFirst({
      where: {
        ...owner(actor),
        id: input.source.artifactId,
        ...(scope.groupId ? { groupId: scope.groupId } : { groupId: null, botId: scope.botId }),
        AND: [
          { receivedMailSource: { path: ["sourceId"], equals: input.sourceId } },
          { receivedMailSource: { path: ["providerMessageId"], equals: input.providerMessageId } },
        ],
      },
      select: {
        id: true,
        name: true,
        mimeType: true,
        size: true,
        hash: true,
        groupId: true,
        botId: true,
        receivedMailSource: true,
      },
    });
    if (
      !file ||
      (file.receivedMailSource as { kind?: string } | null)?.kind === "drive_copy" ||
      !(file.groupId || file.botId)
    )
      throw new IsolationError(
        "The attachment has no verified bytes from this exact role and original message. Read its received files first.",
      );
    source = {
      kind: "attachment",
      artifactId: file.id,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      sha256: file.hash,
      target: file.groupId ? { groupId: file.groupId } : { botId: file.botId! },
    };
  } else if (input.source.kind === "url") {
    if (!extractLinksFromText(mail.body).includes(input.source.url))
      throw new IsolationError("The exact link is absent from the original message body.");
    source = input.source;
  } else {
    if (!input.source.text.trim() || !mail.body.includes(input.source.text))
      throw new IsolationError("The selected text is absent from the original message.");
    source = input.source;
  }
  return ArchivedMailMaterialSchema.parse({
    candidateKey,
    inboxId: id,
    sourceId: input.sourceId,
    providerMessageId: input.providerMessageId,
    subject: mail.subject,
    receivedAt: mail.date ?? observedAt.toISOString(),
    category: input.category,
    preferredContact: input.preferredContact,
    channel: input.channel,
    currentResume: input.currentResume === true,
    source,
  });
}

export function materialReceiptInScope(
  identities: Awaited<ReturnType<typeof roleMaterialCandidateIdentities>>,
  candidateKey: string,
  receipt: { request: unknown; createdAt: Date },
) {
  if (!candidateKey.startsWith("crm:")) return true;
  const contact = identities.crm.get(candidateKey);
  const request = receipt.request as { ownerEmail?: unknown } | null;
  const scopedAtArchive =
    identities.currentScopeAt && identities.currentScopeAt <= receipt.createdAt;
  return Boolean(
    contact &&
      contact.firstSyncedAt <= receipt.createdAt &&
      typeof request?.ownerEmail === "string" &&
      (scopedAtArchive ||
        ((!contact.otherScopeSince || contact.otherScopeSince > receipt.createdAt) &&
          contact.email?.trim().toLowerCase() === request.ownerEmail.trim().toLowerCase())),
  );
}

export async function readCandidateMailMaterials(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string; candidateKeys: string[] },
): Promise<ListCandidateMaterialsResult> {
  const { receipts, identities, currentMember } = await prisma.$transaction(
    async (tx) => {
      const identities = await roleMaterialCandidateIdentities(tx, actor, input.roleId);
      const keys = new Set(
        input.candidateKeys.filter(
          (key) =>
            (key.startsWith("sourced:") && !key.startsWith("sourced:email:")) ||
            identities.crm.has(key),
        ),
      );
      for (const [crm, source] of identities.matches) {
        if (keys.has(crm) || keys.has(source)) {
          keys.add(crm);
          keys.add(source);
        }
      }
      const aliases = await readRoleMailContactAliases(
        tx,
        actor,
        input.roleId,
        [...new Set([...keys, ...input.candidateKeys])],
        identities,
      );
      for (const group of aliases.values()) {
        const canonical =
          group.find((key) => key.startsWith("sourced:") && !key.startsWith("sourced:email:")) ??
          group.find((key) => key.startsWith("crm:")) ??
          group[0]!;
        for (const key of group) {
          keys.add(key);
          identities.matches.set(key, canonical);
        }
      }
      const requestedPeople = new Set(
        input.candidateKeys.map((key) => identities.matches.get(key) ?? key),
      );
      const [person] = requestedPeople;
      if (
        !person ||
        requestedPeople.size !== 1 ||
        input.candidateKeys.some((key) => !keys.has(key))
      ) {
        return { receipts: [], identities, currentMember: false };
      }
      // A historical sourced key can still open its verified original. Only current role
      // membership can establish the person's identity when no original is accessible.
      const currentMember =
        aliases.size > 0 ||
        identities.crm.has(person) ||
        Boolean(
          await tx.recruitingCandidate.findUnique({
            where: {
              roleId_candidateKey: {
                roleId: input.roleId,
                candidateKey: person.slice("sourced:".length),
              },
            },
            select: { candidateKey: true },
          }),
        );
      const receipts = await tx.externalEffect.findMany({
        where: {
          spaceId: actor.spaceId,
          kind: MATERIAL_EFFECT,
          status: "completed",
          run: { ...owner(actor), threadId: identities.threadId },
          OR: [...keys].map((key) => ({ result: { path: ["candidateKey"], equals: key } })),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { result: true, request: true, createdAt: true },
      });
      return { receipts, identities, currentMember };
    },
    { isolationLevel: "RepeatableRead" },
  );
  const visible: ArchivedMailMaterial[] = [];
  const seen = new Map<string, { material: ArchivedMailMaterial; checkedAt: string }>();
  const origins = new Map<string, boolean>();
  for (const receipt of receipts) {
    const material = ArchivedMailMaterialSchema.safeParse(receipt.result).data;
    if (!material) continue;
    if (!materialReceiptInScope(identities, material.candidateKey, receipt)) continue;
    if (!origins.has(material.inboxId)) {
      const current = await materialMail(prisma, actor, input.roleId, material).catch((err) => {
        if (err instanceof IsolationError) return null;
        throw err;
      });
      origins.set(material.inboxId, current?.id === material.inboxId);
    }
    if (!origins.get(material.inboxId)) continue;
    const s = material.source;
    const key = JSON.stringify([
      material.inboxId,
      material.category,
      s.kind,
      s.kind === "attachment" ? s.artifactId : s.kind === "url" ? s.url : s.text,
    ]);
    const saved = seen.get(key);
    const checkedAt =
      (s.kind === "url" && s.driveAccess?.checkedAt) || receipt.createdAt.toISOString();
    if (!saved) {
      visible.push(material);
      seen.set(key, { material, checkedAt });
    } else if (
      s.kind === "url" &&
      s.driveAccess &&
      saved.material.source.kind === "url" &&
      checkedAt > saved.checkedAt
    ) {
      // Permission probes can finish out of order. Keep the classification and the freshest check.
      saved.material.source.driveAccess = s.driveAccess;
      saved.checkedAt = checkedAt;
    }
  }
  // File an older letter after a newer one without silently rolling back the current résumé.
  visible.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const current = new Set<string>();
  for (const material of visible)
    if (material.currentResume) {
      const person = identities.matches.get(material.candidateKey) ?? material.candidateKey;
      material.currentResume = !current.has(person);
      current.add(person);
    }
  return {
    status: visible.length
      ? "available"
      : currentMember
        ? "no_archived_materials"
        : "identity_unresolved",
    items: visible,
  };
}
