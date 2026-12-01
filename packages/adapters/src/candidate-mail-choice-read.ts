import { INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import {
  IsolationError,
  projectRecruitingInboxInTransaction,
  recruitingGlobalGroupId,
  type PrismaClient,
} from "@rakazo/db";
import { z } from "zod";
import { readInstantlyEmail, receivedInstantlyAnchor } from "./instantly-reply.js";
import { instantlyInboxRow } from "./recruiting-live-correspondence.js";
import { receivingMailboxes } from "./receiving-mailboxes.js";
import type { OperationRun } from "./agent-session/tools/builtin/services.js";

const mailboxRead = z.object({
  structuredContent: z.object({
    source: z.literal("local_native_instantly_rest"),
    coverage: z.object({ scope: z.literal("mailbox"), account: z.string() }),
    page: z.object({ items: z.array(z.unknown()) }),
  }),
});
const route = z.object({
  route: z.object({
    connectorId: z.literal("mcp"),
    toolName: z.literal("native_instantly_list_mailbox_emails"),
    resourceId: z.string(),
    resourceRevision: z.number(),
  }),
});

/** Select one original from the assigned recruiting mailbox that Kruit read for this human turn. */
export async function resolveCandidateMailInboxId(
  db: PrismaClient,
  run: OperationRun,
  reference: string,
) {
  const { threadId, spaceId, userId, botId } = run;
  const owner = { spaceId, userId };
  const incoming = { ...owner, threadId, roleId: null, direction: "received" };
  const existing = await db.recruitingInboxMessage.findFirst({
    where: { ...incoming, id: reference },
    select: { id: true, receiptId: true },
  });
  if (existing && !existing.receiptId) return existing.id;
  if (run.trigger !== "user" || !run.sourceMessageId)
    throw new IsolationError("The candidate email is unavailable in this conversation");
  if (existing) return existing.id;
  const evidence = await db.externalEffect.findFirst({
    where: {
      spaceId,
      runId: run.id,
      status: "completed",
      kind: { endsWith: "__list_mailbox_emails" },
      run: {
        ...owner,
        threadId,
        botId,
        trigger: "user",
        sourceMessageId: run.sourceMessageId,
        thread: { groupId: recruitingGlobalGroupId(owner) },
      },
      result: { path: ["structuredContent", "page", "items"], array_contains: [{ id: reference }] },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, request: true, result: true, updatedAt: true },
  });
  const receipt = mailboxRead.safeParse(evidence?.result);
  const origin = route.safeParse(Array.isArray(evidence?.request) ? evidence.request[2] : null);
  if (!evidence || !receipt.success || !origin.success)
    throw new IsolationError(
      "Read the original email in this recruiting mailbox before asking which role it belongs to",
    );
  const { resourceId, resourceRevision } = origin.data.route;
  const source = await db.mcpServer.findFirst({
    where: {
      ...owner,
      id: resourceId,
      revision: resourceRevision,
      endpoint: INSTANTLY_MCP_ENDPOINT,
    },
    select: { id: true, name: true, slug: true, endpoint: true, secretId: true },
  });
  const { coverage, page } = receipt.data.structuredContent;
  const ordinal = page.items.findIndex((row) => readInstantlyEmail(row)?.id === reference);
  const item = readInstantlyEmail(page.items[ordinal]);
  if (
    !source ||
    !item ||
    item.ue_type !== 2 ||
    !receivedInstantlyAnchor(item) ||
    !item.thread_id ||
    !item.eaccount ||
    coverage.account.toLowerCase() !== item.eaccount.toLowerCase() ||
    !(await receivingMailboxes(db, owner, source)).includes(item.eaccount.toLowerCase())
  )
    throw new IsolationError("The original is unavailable in this recruiting mailbox");
  const email = instantlyInboxRow(source, item, item.campaign_id ?? "", true);
  if (email.snippet)
    throw new IsolationError("Read the full original email before choosing a role");
  return db.$transaction(async (tx) => {
    await projectRecruitingInboxInTransaction(
      tx,
      { ...owner, email: "", isDeploymentOwner: false },
      { conversationId: threadId, emails: [email], observedAt: evidence.updatedAt },
    );
    const saved = await tx.recruitingInboxMessage.findFirstOrThrow({
      where: {
        ...incoming,
        sourceId: source.id,
        sourceKind: "observed",
        email: { path: ["providerMessageId"], equals: reference },
      },
      select: { id: true },
    });
    await tx.recruitingInboxMessage.updateMany({
      where: { ...incoming, id: saved.id, receiptId: null },
      data: { receiptId: evidence.id, receiptOrdinal: ordinal },
    });
    return saved.id;
  });
}
