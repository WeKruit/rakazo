import type {
  Actor,
  ArchivedMailMaterial,
  ArchiveMailMaterial,
  ListCandidateMaterialsResult,
  ListedMailMaterial,
  RecruitingChatContext,
  RecruitingCorrespondence,
} from "@rakazo/contracts";
import { ArchivedMailMaterialSchema, hasReadableResumeSource, inboxMessagePath, RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import { extractLinksFromText } from "@rakazo/core";
import { IsolationError, type Prisma, type PrismaClient } from "@rakazo/db"
import { readRoleMailContactAliases } from "@rakazo/domain/mail"
import { roleMaterialCandidateIdentities } from "@rakazo/domain/candidates";
import addressparser from "nodemailer/lib/addressparser";
import { readableCandidateMail } from "./candidate-mail-role-matches.js";
import { readCandidateRecords } from "./recruiting/candidates/candidate-record.js";

export const MATERIAL_EFFECT = "recruiting_mail_material";
const received = RecruitingCorrespondenceSchema.shape.emails.element;
type Original = Pick<ArchiveMailMaterial, "sourceId" | "providerMessageId">;
const owner = (actor: Actor) => ({ userId: actor.userId, spaceId: actor.spaceId });
const originalKey = (m: Original) => JSON.stringify([m.sourceId, m.providerMessageId]);

async function readMaterialOriginals(
  db: Prisma.TransactionClient,
  actor: Actor,
  roleId: string,
  requested: Original[],
) {
  type OriginalRow = {
    id: string;
    mail: RecruitingCorrespondence["emails"][number];
    observedAt: Date;
    threadKey: string | null;
  };
  const originals = new Map<string, OriginalRow>();
  if (!requested.length) return originals;
  const wanted = [
    ...new Map(
      requested.map((m) => [
        originalKey(m),
        {
          source: m.sourceId,
          message: m.providerMessageId,
        },
      ]),
    ).values(),
  ];
  const rows = await db.$queryRaw<
    { id: string; email: unknown; observedAt: Date; threadKey: string | null; sourceId: string; messageId: string }[]
  >`
    SELECT i.id, i.email, i.thread_key AS "threadKey", i.observed_at AS "observedAt", q.source AS "sourceId", q.message AS "messageId"
    FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) AS q(source text,message text)
    JOIN recruiting_inbox_messages i ON i.source_id=q.source AND i.email->>'providerMessageId'=q.message
    WHERE i.user_id=${actor.userId} AND i.space_id=${actor.spaceId} AND i.role_id=${roleId}
      AND i.direction='received' AND i.source_kind='observed'
  `;
  const seen = new Set<string>();
  for (const row of rows) {
    const key = originalKey({ sourceId: row.sourceId, providerMessageId: row.messageId });
    if (seen.has(key)) {
      originals.delete(key);
      continue;
    }
    seen.add(key);
    const mail = received.parse(row.email);
    if (
      mail.sourceId === row.sourceId &&
      !mail.imported &&
      mail.direction === "received" &&
      mail.sender &&
      mail.eaccount
    )
      originals.set(key, { id: row.id, mail, observedAt: row.observedAt, threadKey: row.threadKey });
  }
  const readable = await readableCandidateMail(
    db,
    actor,
    roleId,
    [...originals.values()].map((o) => o.mail),
  );
  for (const [key, original] of originals) if (!readable.has(original.mail)) originals.delete(key);
  return originals;
}

function mailOriginalLink(roleId: string, key: string | null | undefined, messageId: string) {
  return key ? {inboxUrl:inboxMessagePath(roleId, key, messageId)} : {};
}

export async function materialMail(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
  original: Original,
) {
  const originals = await readMaterialOriginals(prisma, actor, roleId, [original]);
  const row = originals.get(originalKey(original));
  if (!row)
    throw new IsolationError(
      "This role has no unique readable observed original for that message. Resolve its role before filing.",
    );
  return row;
}

export async function verifyMailMaterial(
  prisma: PrismaClient,
  actor: Actor,
  scope: { roleId: string; threadId: string; groupId: string | null; botId: string },
  input: ArchiveMailMaterial,
) {
  const { mail, id, observedAt, threadKey } = await materialMail(prisma, actor, scope.roleId, input);
  if (mail.snippet && (input.source.kind !== "attachment" || input.ownerQuote))
    throw new IsolationError("Read the full original email before filing a body reference.");
  const email = input.ownerEmail.toLowerCase();
  const sender = addressparser(mail.sender ?? "")[0]?.address?.toLowerCase();
  if (input.sharing && sender !== email) throw new IsolationError("The sharing decision must come from the material owner.");
  if (sender !== email) {
    const quote = input.ownerQuote;
    const quotedAddresses = quote?.match(/[\w.!#$%&'*+/=?^_`{|}~-]+@[\w.-]+\.[\w-]+/gu) ?? [];
    if (
      !quote ||
      !mail.body.includes(quote) ||
      !quotedAddresses.some((x) => x.toLowerCase() === email)
    )
      throw new IsolationError(
        "The original must identify the referred owner by their saved address; this one does not.",
      );
  }
  const person = (
    await readCandidateRecords(prisma, actor, {
      roleId: scope.roleId,
      threadId: scope.threadId,
      emails: [email],
      original: mail,
      excludeReviewedAddress: sender !== email,
    })
  ).get(email);
  const candidateKey = person?.candidateKey && !person.candidateKey.startsWith("crm-contact:")
    ? `sourced:${person.candidateKey}`
    : person?.crm?.candidateId
      ? `crm:${person.crm.candidateId}`
      : null;
  if (person?.identityAmbiguous)
    throw new IsolationError("Multiple identities match this address within the role. Clarify which person owns the material.");
  if (!candidateKey)
    throw new IsolationError("This address has no saved candidate in this role. For a recruiter-supplied candidate, reopen the original recruiter message identifying this person for this role and use recruiting_research save_contact with its sourceMessageId and exact address. Then retry filing the original. If a different address was designated for an existing candidate, use confirm_contact_address with its reviewed delivery instead.");
  const sharingTarget = input.sharing?.target;
  if (sharingTarget && "materialReceiptId" in sharingTarget) {
    const original = await prisma.externalEffect.findFirst({
      where: { id:sharingTarget.materialReceiptId, spaceId:actor.spaceId, kind:MATERIAL_EFFECT, status:"completed",
        run:{userId:actor.userId,threadId:scope.threadId}, result:{path:["candidateKey"],equals:candidateKey} },
      select:{result:true},
    });
    const filed=ArchivedMailMaterialSchema.safeParse(original?.result).data;
    if (!filed || filed.category === "sharing_permission")
      throw new IsolationError("Select this person's original material in the same role.");
  }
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
  } else if (input.source.kind === "text_range") {
    const { startText, endText } = input.source;
    const start = mail.body.indexOf(startText);
    const end = mail.body.indexOf(endText);
    if (
      !startText.trim() ||
      !endText.trim() ||
      start < 0 ||
      end < start ||
      start !== mail.body.lastIndexOf(startText) ||
      end !== mail.body.lastIndexOf(endText) ||
      end + endText.length < start + startText.length
    )
      throw new IsolationError(
        "Choose unique opening and closing text in order from the original message.",
      );
    source = { kind: "text", text: mail.body.slice(start, end + endText.length) };
  } else {
    if (!input.source.text.trim() || !mail.body.includes(input.source.text))
      throw new IsolationError("The selected text is absent from the original message.");
    source = input.source;
  }
  if (input.address && !mail.body.includes(input.address))
    throw new IsolationError("The contact address is absent from the original message.");
  const material = ArchivedMailMaterialSchema.parse({
    candidateKey,
    inboxId: id,
    sourceId: input.sourceId,
    providerMessageId: input.providerMessageId,
    subject: mail.subject,
    receivedAt: mail.date ?? observedAt.toISOString(),
    category: input.category,
    ...(input.sharing ? { sharing: input.sharing } : {}),
    preferredContact: input.preferredContact,
    channel: input.channel,
    ...(input.address ? { address: input.address } : {}),
    currentResume: input.currentResume === true,
    source,
  });
  return {material, originalLink:mailOriginalLink(scope.roleId, threadKey, input.providerMessageId)};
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

/** Mail receipts retain the original submission. A download needs the exact surviving file. */
export async function projectMailMaterialFiles(
  prisma: Pick<PrismaClient, "artifact">,
  actor: Actor,
  materials: ArchivedMailMaterial[],
): Promise<ListedMailMaterial[]> {
  const fileFor = (source: ArchivedMailMaterial["source"]) =>
    source.kind === "attachment"
      ? source
      : source.kind === "url"
        ? source.driveAccess?.savedCopy
        : undefined;
  const ids = new Set(
    materials.flatMap(({ source }) => {
      const file = fileFor(source);
      return file ? [file.artifactId] : [];
    }),
  );
  if (!ids.size) return materials;
  const rows = await prisma.artifact.findMany({
    where: { ...owner(actor), id: { in: [...ids] } },
    select: { id: true, groupId: true, botId: true, hash: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return materials.map((material) => {
    const source = material.source;
    const file = fileFor(source);
    if (!file) return material;
    const row = byId.get(file.artifactId);
    if (
      row &&
      row.hash === file.sha256 &&
      ("groupId" in file.target
        ? row.groupId === file.target.groupId
        : row.groupId === null && row.botId === file.target.botId)
    )
      return material;
    const { resumeProfile: _unavailable, ...remaining } = material;
    if (source.kind === "url" && source.driveAccess) {
      const { savedCopy: _, ...check } = source.driveAccess;
      return { ...remaining, source: { ...source, driveAccess: { ...check, copyRemoved: true } } };
    }
    return {
      ...remaining,
      currentResume: false,
      source: {
        kind: "removed_attachment",
        name: file.name,
        size: file.size,
        mimeType: file.mimeType,
        sha256: file.sha256,
      },
    };
  });
}

export async function readCandidateMailMaterials(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string; candidateKeys: string[] },
): Promise<ListCandidateMaterialsResult> {
  return prisma.$transaction((tx) => readCandidateMailMaterialsInTransaction(tx, actor, input), {
    isolationLevel: "RepeatableRead",
  });
}

/**
 * Which people in the role have a current résumé on file, for the role's candidate list. Applies the
 * same scope, original and surviving-file checks as the person's own materials read.
 */
export async function readRoleResumeHolders(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string },
): Promise<{ candidateKeys: string[] }> {
  return prisma.$transaction(
    async (tx) => {
      const identities = await roleMaterialCandidateIdentities(tx, actor, input.roleId);
      const receipts = await tx.externalEffect.findMany({
        where: {
          spaceId: actor.spaceId,
          kind: MATERIAL_EFFECT,
          status: "completed",
          run: { ...owner(actor), threadId: identities.threadId },
          AND: [
            { result: { path: ["category"], equals: "resume" } },
            { result: { path: ["currentResume"], equals: true } },
          ],
        },
        select: { id: true, result: true, request: true, createdAt: true },
      });
      const scoped = receipts.flatMap((receipt) => {
        const material = ArchivedMailMaterialSchema.safeParse(receipt.result).data;
        return material && materialReceiptInScope(identities, material.candidateKey, receipt)
          ? [material]
          : [];
      });
      const origins = await readMaterialOriginals(tx, actor, input.roleId, scoped);
      const files = await projectMailMaterialFiles(
        tx,
        actor,
        scoped.filter((material) => origins.get(originalKey(material))?.id === material.inboxId),
      );
      const keys = new Set<string>();
      for (const material of files) {
        if (material.source.kind === "removed_attachment") continue;
        if (material.source.kind === "url" && material.source.driveAccess?.copyRemoved) continue;
        keys.add(material.candidateKey);
        const person = identities.matches.get(material.candidateKey);
        if (person) keys.add(person);
      }
      for (const [alias, person] of identities.matches) if (keys.has(person)) keys.add(alias);
      return { candidateKeys: [...keys].sort() };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function authorizeResumeReview(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threadId: string,
  review: NonNullable<RecruitingChatContext["materialReview"]>,
) {
  const roleThread = await tx.thread.findFirst({
    where: { id: threadId, userId: actor.userId, spaceId: actor.spaceId, activeRecruitingRoleId: review.roleId },
    select: { id: true },
  });
  if (!roleThread) throw new IsolationError();
  const materials = await readCandidateMailMaterialsInTransaction(tx, actor, {
    roleId: review.roleId, candidateKeys: [review.candidateKey],
  });
  const selected = materials.items.find(item => item.materialReceiptId === review.materialReceiptId);
  if (
    !selected || selected.candidateKey !== review.candidateKey || !hasReadableResumeSource(selected)
  ) throw new IsolationError();
}

export async function readCandidateMailMaterialsInTransaction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { roleId: string; candidateKeys: string[] },
): Promise<ListCandidateMaterialsResult> {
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
  if (!person || requestedPeople.size !== 1 || input.candidateKeys.some((key) => !keys.has(key))) {
    return { items: [], status: "identity_unresolved" };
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
    select: { id: true, result: true, request: true, createdAt: true },
  });

  const visible: (ArchivedMailMaterial & { materialReceiptId: string })[] = [];
  const seen = new Map<string, { material: ArchivedMailMaterial; checkedAt: string }>();
  const scoped = receipts.flatMap((receipt) => {
    const material = ArchivedMailMaterialSchema.safeParse(receipt.result).data;
    return material && materialReceiptInScope(identities, material.candidateKey, receipt)
      ? [{ material: { ...material, materialReceiptId: receipt.id }, createdAt: receipt.createdAt }]
      : [];
  });
  const origins = await readMaterialOriginals(
    tx,
    actor,
    input.roleId,
    scoped.map((r) => r.material),
  );
  for (const { material, createdAt } of scoped) {
    if (origins.get(originalKey(material))?.id !== material.inboxId) continue;
    const s = material.source;
    const key = JSON.stringify([
      material.inboxId,
      material.category,
      s.kind,
      s.kind === "attachment" ? s.artifactId : s.kind === "url" ? s.url : s.text,
    ]);
    const saved = seen.get(key);
    const checkedAt = (s.kind === "url" && s.driveAccess?.checkedAt) || createdAt.toISOString();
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
  visible.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  const current = new Set<string>();
  for (const material of visible)
    if (material.currentResume) {
      const person = identities.matches.get(material.candidateKey) ?? material.candidateKey;
      material.currentResume = !current.has(person);
      current.add(person);
    }
  // A newer explicit preference replaces an older one. Keep co-preferred contacts
  // stated in the same original and preserve every historical source for inspection.
  const preferenceDates = new Map<string, number>();
  for (const {material} of scoped) {
    if (!material.preferredContact || origins.get(originalKey(material))?.id !== material.inboxId) continue;
    const person = identities.matches.get(material.candidateKey) ?? material.candidateKey;
    const latest = preferenceDates.get(person);
    const received = Date.parse(material.receivedAt);
    if (latest === undefined || received > latest) preferenceDates.set(person, received);
  }
  for (const material of visible) {
    const person = identities.matches.get(material.candidateKey) ?? material.candidateKey;
    if (material.preferredContact && preferenceDates.get(person) !== Date.parse(material.receivedAt))
      material.preferredContact = false;
  }
  const items = (await projectMailMaterialFiles(tx, actor, visible)).map(item => {
    const key = origins.get(originalKey(item))?.threadKey;
    return {...item, ...mailOriginalLink(input.roleId,key,item.providerMessageId)};
  });
  return {
    status: items.some((item) => item.source.kind !== "removed_attachment")
      ? "available"
      : items.length
        ? "files_removed"
        : currentMember
          ? "no_archived_materials"
          : "identity_unresolved",
    items,
  };
}
