import { createHash } from "node:crypto";
import { inboxMessagePath, type MessageBlock } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { unfiledCorrespondence } from "../../../candidate-mail-disposition.js";
import { roleMaterialSharingRefusal } from "../../../material-sharing.js";
import { recruiterScreenLanguage } from "../../../recruiter-language.js";
import { persistMessageInTransaction } from "../../run-projection.js";
import type { ToolCall } from "../contract.js";

/** A denied material share has no approval card. Keep its limited decision in the owning role. */
export async function reviewRoleMaterialShare(
  deps: { prisma: PrismaClient; events?: Pick<ThreadEvents, "notify"> },
  call: ToolCall,
  drafts: Parameters<typeof roleMaterialSharingRefusal>[3],
  phase: "prepare" | "dispatch",
) {
  const { scope } = call;
  if (!scope.roleId || !drafts.length) return;
  // A correspondent's contacts and sharing limits are on record once their latest email is filed;
  // text going to them together with anyone else waits for that filing.
  const shared = [...new Set(drafts.flatMap((draft) => draft.recipients.length > 1 ? draft.recipients : []))];
  const [unfiled] = await unfiledCorrespondence(deps.prisma, scope, scope.roleId, shared);
  if (unfiled)
    return `${unfiled.sender}'s email ${unfiled.providerMessageId}${unfiled.messageAt ? ` of ${unfiled.messageAt.toISOString()}` : ""} ` +
      "has no filing decision (recruiting_notes resolve_mail_materials), so its contacts and sharing limits are not on record. Nothing was sent.";
  const blocked = await roleMaterialSharingRefusal(deps.prisma, scope, scope.threadId, drafts);
  if (!blocked) return;
  const zh = (await recruiterScreenLanguage(deps.prisma, scope)) === "zh";
  const roleId = scope.roleId;
  const material = blocked.statement.material;
  const nonce = "material-sharing-review:" + createHash("sha256")
    .update(JSON.stringify([call.invocationId, phase, blocked.statement.id, blocked.recipient])).digest("hex");
  const seq = await deps.prisma.$transaction(async (tx) => {
    // Serialize retries with other messages in this conversation and recheck current ownership.
    const threads = await tx.$queryRaw<{ id: string }[]>`SELECT t.id FROM threads t JOIN runs r
      ON r."threadId"=t.id AND r."userId"=t."userId" AND r."spaceId"=t."spaceId"
      WHERE t.id=${scope.threadId} AND t."activeRecruitingRoleId"=${roleId} AND t."userId"=${scope.userId}
        AND t."spaceId"=${scope.spaceId} AND r.id=${call.operationId} AND r."botId"=${scope.botId} FOR NO KEY UPDATE OF t`;
    if (!threads.length) throw Error("Cannot record a material review outside its owning role.");
    const existing = await tx.message.findFirst({ where: { threadId: scope.threadId, clientNonce: nonce }, select: { id: true } });
    if (existing) return;
    const original = await tx.recruitingInboxMessage.findFirst({
      where: {
        id: material.inboxId, roleId, spaceId: scope.spaceId, userId: scope.userId,
        sourceId: material.sourceId, direction: "received", sourceKind: "observed",
        email: { path: ["providerMessageId"], equals: material.providerMessageId },
      },
      select: { threadKey: true },
    });
    const reason = "limited" in blocked
      ? (zh ? "候选人只允许把这个联系方式用于指定用途。" : "The candidate gave this contact for one purpose only.")
      : blocked.withdrawn
        ? (zh ? "候选人已撤回本岗位的资料分享许可。" : "The candidate withdrew permission to share this material for this role.")
        : (zh ? "需要核实候选人的资料分享许可。" : "The candidate’s sharing instructions require review.");
    const title = phase === "prepare"
      ? (zh ? "转发草稿已拦截，未创建发送审批" : "Sharing blocked before send approval")
      : (zh ? "发送已拦截" : "Sharing blocked before delivery");
    const blocks: MessageBlock[] = [{
      kind: "view", layout: "table", title, metrics: [],
      columns: [{ key: "recipient", label: zh ? "预期收件人" : "Intended recipient" }, { key: "reason", label: zh ? "原因" : "Reason" }],
      rows: [{ recipient: blocked.recipient, reason }],
    }];
    if (original?.threadKey) {
      const link = inboxMessagePath(roleId, original.threadKey, material.providerMessageId);
      blocks.push({ kind: "text", text: `[${zh ? "查看候选人的原始授权记录" : "Open the candidate’s original sharing instructions"}](${link})` });
    }
    const event = await persistMessageInTransaction(tx, {
      id: call.operationId, spaceId: scope.spaceId, threadId: scope.threadId, botId: scope.botId,
    }, "bot", blocks, true, nonce);
    return event.eventSeq;
  });
  if (seq !== undefined) await deps.events?.notify(scope.threadId, seq).catch(() => undefined);
  return blocked.reason;
}
