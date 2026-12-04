import type { Actor } from "@rakazo/contracts";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { createThreadMessage, type PrismaClient } from "@rakazo/db";
import { z } from "zod";
import type { RoleMailbox } from "./role-mailbox.ts";

const draftSchema = z.object({ recipients: z.array(z.object({ email: z.string(), name: z.string() })), subject: z.string(), body: z.string() });
const evidenceSchema = z.object({ approved: z.boolean(), draft: draftSchema, messageIds: z.array(z.string()) });
const answered = z.object({ kind: z.literal("ask"), status: z.literal("answered"), text: z.string(), toolCallId: z.string(),
  detail: z.string(), answer: z.string() });
const sentSchema = z.object({ campaignId: z.string(), sent: z.array(z.object({ id: z.string() })) });
const prefix = "sdk-send-card:";
const key = (sessionId: string, callId: string) => prefix + sessionId + ":" + callId;

/** The permission callback is the only writer of an original human decision. The per-call SDK
 * completion supplies only provider IDs. Read the actual role-owned mailbox rows before reporting delivery. */
export function sendCardReceipts(prisma: PrismaClient, owner: Pick<Actor, "userId" | "spaceId">, mailbox: RoleMailbox) {
  const mine = { spaceId: owner.spaceId, userId: owner.userId, archivedAt: null };
  const roleThread = async (roleId: string) => (await prisma.recruitingRole.findFirstOrThrow({
    where: { ...mine, id: roleId, sourceThread: { activeRecruitingRoleId: roleId, userId: owner.userId, spaceId: owner.spaceId } },
    select: { sourceThreadId: true },
  })).sourceThreadId;
  return {
    belongsTo(scope: Pick<Actor, "userId" | "spaceId">) {
      return scope.spaceId === owner.spaceId && scope.userId === owner.userId;
    },
    async decision(roleId: string, sessionId: string, callId: string, input: unknown, answer: string, approved: boolean) {
      const draft = draftSchema.parse(input);
      await createThreadMessage(prisma, { threadId: await roleThread(roleId), clientNonce: key(sessionId, callId), role: "system",
        blocks: [{ kind: "ask", text: "Send outreach email", status: "answered", toolCallId: callId, answer,
          detail: JSON.stringify({ approved, draft, messageIds: [] }) }], markUnread: false });
    },
    async completed(roleId: string, sessionId: string, callId: string, response: unknown) {
      const threadId = await roleThread(roleId);
      const row = await prisma.message.findUnique({ where: { threadId_clientNonce: { threadId, clientNonce: key(sessionId, callId) } } });
      if (!row || row.role !== "system") return;
      const card = answered.parse((row.blocks as unknown[])[0]);
      const prior = evidenceSchema.parse(JSON.parse(card.detail));
      if (!prior.approved || card.toolCallId !== callId) return;
      const result = sentSchema.safeParse(mcpObject(Array.isArray(response) ? {content: response} : response) ?? response);
      if (!result.success) return;
      const detail = JSON.stringify({ ...prior, messageIds: result.data.sent.map(s => s.id) });
      await prisma.message.update({ where: {id: row.id}, data: { blocks: [{...card, detail}] } });
    },
    async read(roleId?: string, recipient?: string) {
      const roles = await prisma.recruitingRole.findMany({ where: { ...mine, ...(roleId ? {id: roleId} : {}) },
        select: {id: true, title: true, sourceThreadId: true} });
      const byThread = new Map(roles.map(role => [role.sourceThreadId, role]));
      const rows = await prisma.message.findMany({ where: { threadId: {in: [...byThread.keys()]}, role: "system", clientNonce: {startsWith: prefix} },
        orderBy: {createdAt: "desc"} });
      const receipts = [];
      for (const row of rows) {
        const role = byThread.get(row.threadId)!;
        const card = answered.parse((row.blocks as unknown[])[0]);
        const {draft, approved, messageIds} = evidenceSchema.parse(JSON.parse(card.detail));
        if (recipient && !draft.recipients.some(r => r.email.toLowerCase() === recipient.toLowerCase())) continue;
        const deliveries = [];
        for (const id of messageIds) {
          const mail = await mailbox.get(role.id, id);
          if (mail.ue_type === 1 && mail.subject === draft.subject && (mail.body as {text?:string})?.text === draft.body &&
              draft.recipients.some(r => r.email === mail.to_address_email_list))
            deliveries.push({ messageId: mail.id, recipient: mail.to_address_email_list, subject: mail.subject, from: mail.eaccount });
        }
        receipts.push({ cardId: row.id, toolCallId: card.toolCallId, role: role.title, originalHumanAnswer: card.answer,
          decision: approved ? "approved" : "denied", draft, verifiedMailboxDeliveries: deliveries });
      }
      return receipts;
    },
  };
}

export type SendCardReceipts = ReturnType<typeof sendCardReceipts>;
