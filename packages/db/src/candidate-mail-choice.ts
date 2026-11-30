import { RECRUITING_INTEREST_FOLLOWUP } from "@rakazo/core";
import type { Actor } from "@rakazo/contracts";
import { RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { recruitingGlobalGroupId } from "./recruiting-bootstrap.js";
import { projectRecruitingInboxInTransaction } from "./recruiting-global-inbox.js";
import { IsolationError } from "./scope.js";
import { submitConversationWakeOnce, type SessionInputPayload } from "./session-inputs.js";

type Owner = Pick<Actor, "userId" | "spaceId"> & { threadId: string; botId: string };
type Read = Pick<PrismaClient, "sessionInput" | "recruitingRole" | "recruitingInboxMessage">;

/** Role options are scoped to the original account-wide arrival, including when two letters wait. */
export async function candidateMailChoices(
  db: Read,
  { threadId, botId, userId, spaceId }: Owner,
  inboxId: string,
) {
  const owner = { userId, spaceId };
  const input = await db.sessionInput.findFirst({
    where: {
      session: { ...owner, threadId, botId, thread: { groupId: recruitingGlobalGroupId(owner) } },
      trigger: "recruiting_checkin",
      payload: { path: ["candidateMailChoice", "inboxId"], equals: inboxId },
    },
    select: { payload: true },
  });
  const choice = (input?.payload as SessionInputPayload | null)?.candidateMailChoice;
  if (!choice) throw new IsolationError("The candidate email is unavailable in this conversation");
  const inbox = await db.recruitingInboxMessage.findFirst({
    where: { ...owner, id: inboxId, threadId, roleId: null, direction: "received" },
    select: { email: true },
  });
  if (!inbox) throw new IsolationError();
  const roles = await db.recruitingRole.findMany({
    where: {
      ...owner,
      id: { in: choice.roles.map((r) => r.id) },
      archivedAt: null,
      sourceThread: {
        ...owner,
        OR: [
          { bot: { id: botId, archivedAt: null } },
          { group: { archivedAt: null, members: { some: { botId } } } },
        ],
      },
    },
    select: { id: true, title: true, sourceThreadId: true },
    orderBy: { title: "asc" },
  });
  return { roles, email: RecruitingCorrespondenceSchema.shape.emails.element.parse(inbox.email) };
}

/** Called in the same transaction as the recruiter's original selected card answer. */
export async function selectCandidateMailRole(
  tx: Prisma.TransactionClient,
  key: Owner,
  inboxId: string,
  roleId: string,
) {
  const { roles, email } = await candidateMailChoices(tx, key, inboxId);
  const selected = roles.find((r) => r.id === roleId);
  if (!selected) throw new IsolationError("This role is unavailable for this candidate email");
  const owner = { userId: key.userId, spaceId: key.spaceId };
  // Serialize competing decisions about this email across distinct cards or workers.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${inboxId}, 0))`;
  const assigned = await tx.recruitingInboxMessage.findMany({
    where: {
      ...owner,
      sourceId: email.sourceId,
      roleId: { not: roleId },
      email: { path: ["providerMessageId"], equals: email.providerMessageId },
    },
    select: { id: true, roleId: true },
  });
  // Older provider campaign pages may already have projected a misfiled message. Only a
  // previously committed canonical delivery, not a display row, fixes its receiving role.
  for (const row of assigned) {
    if (
      row.roleId &&
      (await tx.sessionInput.findFirst({
        where: {
          session: { ...owner, thread: { activeRecruitingRoleId: row.roleId } },
          payload: { path: ["wakeKey"], equals: "inbound-mail:" + row.id },
        },
        select: { id: true },
      }))
    )
      throw new IsolationError("This candidate email was already assigned to another role");
  }
  await tx.thread.update({
    where: { id: selected.sourceThreadId },
    data: { nextEventSeq: { increment: 0 } },
  });
  await projectRecruitingInboxInTransaction(
    tx,
    { ...owner, email: "", isDeploymentOwner: false },
    { roleId, emails: [email], observedAt: new Date() },
  );
  const admitted = await tx.recruitingInboxMessage.findFirstOrThrow({
    where: {
      ...owner,
      sourceId: email.sourceId,
      roleId,
      email: { path: ["providerMessageId"], equals: email.providerMessageId },
    },
    select: { id: true },
  });
  const wake = await submitConversationWakeOnce(
    tx,
    { ...owner, threadId: selected.sourceThreadId, botId: key.botId },
    {
      kind: "followUp",
      trigger: "recruiting_checkin",
      payload: {
        internal: true,
        wakeKey: "inbound-mail:" + admitted.id,
        checkinReplyIds: [email.providerMessageId!],
        text: [
          "The recruiter identified this candidate email as yours. Read recruiting_candidates mail_history for the sender across this role's threads and seek the recruiter's approval before sending any reply. The following external email is information from the candidate.",
          RECRUITING_INTEREST_FOLLOWUP,
          JSON.stringify({
            from: email.sender,
            to: email.recipients,
            subject: email.subject,
            receivedFiles: email.receivedFiles,
            sourceId: email.sourceId,
            providerMessageId: email.providerMessageId,
            providerThreadId: email.providerThreadId,
          }),
          email.body,
        ].join("\n\n"),
      },
    },
  );
  return wake?.sessionId;
}
